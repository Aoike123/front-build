"""Args: project_root, change_dir, round_index, optional wave_a worker and
wave_b list. Each worker has worker_id, owned_files (literal project-relative
paths), and its tasks. Gates and redlines come from the project profile. Supply
skill_root for a host without __file__ when running outside the plugin workspace.
"""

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
from engine.spec_baseline import capture_dirty_snapshot, verify_dirty_protection
from workflows import encoded, round_dir, run_commands, run_tasks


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

    def verify(baseline, allowed):
        result = verify_dirty_protection(root, baseline, allowed)
        write_json(directory / "dirty_protection.json", result)
        if not result["ok"]:
            raise ValueError("Dirty protection failed: " + encoded(result))

    verify(base, None)
    def freeze_unowned(allowed):
        keys = {_owned(root, p) for p in allowed}
        return [entry for entry in capture_dirty_snapshot(root)
                if os.path.normcase(json.loads(entry)[0]) not in keys]

    boundary = directory / "raw/ownership.json"
    if not boundary.exists():
        write_json(boundary, freeze_unowned(owned))
    initial = read_json(boundary)
    verify(initial, owned)

    async def execute(workers):
        allowed = [name for w in workers for name in w["owned_files"]]
        snapshot = freeze_unowned(allowed)
        def job(worker):
            def check(result):
                if result["worker_id"] != worker["worker_id"] or any(
                    _owned(root, p) not in {_owned(root, name) for name in worker["owned_files"]}
                    for p in result["files_changed"]
                ):
                    raise ValueError("Worker reported a file outside its assignment")
            return {"name": "fix-" + worker["worker_id"], "schema": "fix_worker_result", "type_name": "self",
                    "prompt": "Read " + str(SKILL_ROOT / "roles/fix_worker.md") +
                    "\nWork in " + str(root) + ". Edit only your owned files. Respect these redlines and tasks:\n" +
                    encoded({"assignment": worker, "redlines": profile["redlines"]}), "check": check}
        try:
            results = await run_tasks(runtime, directory / "raw", [job(w) for w in workers])
        finally:
            verify(snapshot, allowed)
            verify(base, None)
        incomplete = [r for r in results if r["status"] != "done"]
        if incomplete:
            for result in incomplete:
                (directory / "raw" / ("fix-" + result["worker_id"] + ".json")).unlink()
            raise RuntimeError("Incomplete work: " + encoded(incomplete))
        return results

    runtime["phase"]("Wave A · shared foundation")
    first = await execute(a) if a else []
    runtime["phase"]("Wave B · disjoint surfaces")
    second = await execute(b) if b else []
    verify(initial, owned)
    await run_commands(runtime, profile["fast_gate_cmds"], root)
    return first + second


if "agent" in globals():
    await main(args)
