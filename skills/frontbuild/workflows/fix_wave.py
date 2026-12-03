"""Args: project_root, change_dir, round_index, optional wave_a worker and
wave_b list. Each worker has worker_id, owned_files (literal project-relative
paths), and its tasks. Gates and redlines come from the project profile. Supply
skill_root for a host without __file__ when running outside the plugin workspace.
"""

import hashlib
import json
import os
import sys
from pathlib import Path

if "__file__" not in globals():
    __file__ = str(Path(args.get("skill_root", "skills/frontbuild")) / "workflows/fix_wave.py")
SKILL_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(SKILL_ROOT))

from engine import read_json, write_json
from engine.scoring import SHARED_GLOBS, shared_file
from engine.spec_baseline import capture_dirty_snapshot, capture_workspace_snapshot, verify_dirty_protection
from workflows import encoded, round_dir, run_commands, run_tasks, save_checkpoint


def _owned(root, name):
    path = Path(name.replace("\\", "/"))
    if path.is_absolute() or ".." in path.parts or not path.parts or any(c in name for c in "*?[]:"):
        raise ValueError("Expected a literal project-relative file: " + name)
    target = (root / path).resolve()
    relative = target.relative_to(root)
    if target.is_dir() or relative.parts[0] in (".git", ".frontbuild"):
        raise ValueError("Invalid worker file: " + name)
    return os.path.normcase(relative.as_posix())


def validate_disjoint_waves(wave_a, wave_b, project_root=".", shared_globs=None):
    root = Path(project_root).resolve()
    foundation = [wave_a] if isinstance(wave_a, dict) else list(wave_a or [])
    if len(foundation) > 1:
        raise ValueError("Wave A requires one foundation owner")
    owners, ids = {}, set()
    for worker in foundation + list(wave_b):
        wid = worker["worker_id"]
        if wid in ids or not worker["owned_files"]:
            raise ValueError("Each worker needs a unique ID and a file list")
        ids.add(wid)
        for name in worker["owned_files"]:
            key = _owned(root, name)
            if key in owners:
                raise ValueError("Overlapping ownership for " + name)
            if worker in wave_b and shared_file(name, SHARED_GLOBS if shared_globs is None else shared_globs):
                raise ValueError("Shared file assigned to Wave B: " + name)
            owners[key] = wid
    return True


async def main(config, runtime=None):
    runtime = globals() if runtime is None else runtime
    root = Path(config["project_root"]).resolve()
    directory = round_dir(config)
    profile = read_json(root / ".frontbuild/project_profile.json")
    a = config.get("wave_a") or []
    a = [a] if isinstance(a, dict) else a
    b = config.get("wave_b", [])
    validate_disjoint_waves(a, b, root, profile.get("shared_globs"))
    base = profile["dirty_baseline_snapshot"]
    protected = {os.path.normcase(json.loads(entry)[0]) for entry in base}
    owned = [p for w in a + b for p in w["owned_files"]]
    if any(_owned(root, p) in protected for p in owned):
        raise ValueError("A worker was assigned a pre-existing dirty file")

    def verify(baseline, allowed, current_snapshot=None):
        result = verify_dirty_protection(root, baseline, allowed, current_snapshot=current_snapshot)
        write_json(directory / "dirty_protection.json", result)
        if not result["ok"]:
            raise ValueError("Dirty protection failed: " + encoded(result))

    verify(base, None)
    def freeze_unowned(snapshot, allowed):
        keys = {_owned(root, p) for p in allowed}
        return [entry for entry in snapshot
                if os.path.normcase(json.loads(entry)[0]) not in keys]

    def owned_state(names, snapshot):
        entries = {os.path.normcase(row[0]): row[1:] for row in map(json.loads, snapshot)}
        state = {}
        for name in names:
            key = _owned(root, name)
            path = root / key
            digest = hashlib.sha256(path.read_bytes()).hexdigest() if path.exists() else None
            state[key] = [digest, entries.get(key)]
        return state

    start = capture_workspace_snapshot(root)
    starting_state = owned_state(owned, start)
    boundary = directory / "raw/ownership.json"
    saved = read_json(boundary) if boundary.exists() else freeze_unowned(start, owned)
    if isinstance(saved, list):
        # Older boundaries recorded only unowned files.
        saved = {"unowned": saved, "owned": starting_state.copy()}
        write_json(boundary, saved)
    elif starting_state.keys() - saved["owned"].keys():
        for key, state in starting_state.items():
            saved["owned"].setdefault(key, state)
        write_json(boundary, saved)
    initial = saved["unowned"]
    verify(initial, owned, current_snapshot=start)
    pending = {}

    async def execute(workers):
        allowed = [name for w in workers for name in w["owned_files"]]
        snapshot = freeze_unowned(capture_workspace_snapshot(root), allowed)
        def job(worker):
            keys = {_owned(root, name) for name in worker["owned_files"]}
            def check(result):
                if result["worker_id"] != worker["worker_id"] or any(
                    _owned(root, p) not in keys
                    for p in result["files_changed"]
                ):
                    raise ValueError("Worker reported a file outside its assignment")
            def check_checkpoint(cached):
                result = cached.get("result") or {}
                changed = {key for key in keys if starting_state[key] != saved["owned"][key]}
                return (cached.get("owned_file_hashes") == {key: starting_state[key][0] for key in keys}
                        and result.get("status") == "done"
                        and changed == {_owned(root, p) for p in result.get("files_changed", [])})
            return {"name": "fix-" + worker["worker_id"], "schema": "fix_worker_result", "type_name": "self",
                    "prompt": "Read " + str(SKILL_ROOT / "roles/fix_worker.md") +
                    "\nWork in " + str(root) + ". Edit only your owned files. Include prior edits from this "
                    "wave in files_changed on retry. Respect these redlines and tasks:\n" +
                    encoded({"assignment": worker, "redlines": profile["redlines"]}), "check": check,
                    "check_checkpoint": check_checkpoint}
        try:
            results = await run_tasks(runtime, directory / "raw", [job(w) for w in workers],
                                      save_checkpoints=False, pending_checkpoints=pending)
        finally:
            now = capture_workspace_snapshot(root)
            verify(snapshot, allowed, current_snapshot=now)
            verify(base, None)
        incomplete = [r for r in results if r["status"] != "done"]
        if incomplete:
            raise RuntimeError("Incomplete work: " + encoded(incomplete))
        verify_reported(workers, results)
        return results

    def verify_reported(workers, results):
        final = owned_state([p for w in workers for p in w["owned_files"]], capture_workspace_snapshot(root))
        for worker, result in zip(workers, results):
            name = "fix-" + worker["worker_id"]
            keys = {_owned(root, p) for p in worker["owned_files"]}
            changed = {key for key in keys if final[key] != saved["owned"][key]}
            reported = {_owned(root, p) for p in result["files_changed"]}
            if changed != reported:
                raise ValueError("Workspace diff disagrees with files_changed for %s: actual=%s reported=%s" %
                                 (name, sorted(changed), sorted(reported)))
            if name in pending:
                pending[name]["owned_file_hashes"] = {key: final[key][0] for key in sorted(keys)}
            elif any(starting_state[key] != final[key] for key in keys):
                raise ValueError("Checkpointed files changed during this wave: " + name)

    runtime["phase"]("Wave A · shared foundation")
    first = await execute(a) if a else []
    runtime["phase"]("Wave B · disjoint surfaces")
    second = await execute(b) if b else []
    verify(initial, owned, current_snapshot=capture_workspace_snapshot(root))
    try:
        await run_commands(runtime, profile["fast_gate_cmds"], root)
    finally:
        verify(base, None)
        verify(initial, owned, current_snapshot=capture_workspace_snapshot(root))
    verify_reported(a + b, first + second)
    for name, checkpoint in pending.items():
        save_checkpoint(directory / "raw", name, checkpoint)
    return first + second


if "agent" in globals():
    await main(args)
