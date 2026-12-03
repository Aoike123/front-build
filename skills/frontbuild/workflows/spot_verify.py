"""Args: project_root, change_dir, round_index, screen_ids, capture_cmd,
before_manifest, after_manifest and artifact_dir. The fixture accepts
--only followed by comma-separated screen IDs. Supply skill_root for a host
without __file__ when running outside the plugin workspace.
"""

import hashlib
import shutil
import sys
from pathlib import Path

if "__file__" not in globals():
    __file__ = str(Path(args.get("skill_root", "skills/frontbuild")) / "workflows/spot_verify.py")
SKILL_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(SKILL_ROOT))

from engine import SCREEN_ID, child_path, load_manifest, read_json, write_json, write_text
from engine.pixel_diff import check_png_sanity, diff_png_pair
from engine.report_gen import generate_spot_verify_report
from workflows import round_dir, run_commands


async def main(config, runtime=None):
    runtime = globals() if runtime is None else runtime
    selected = list(dict.fromkeys(config["screen_ids"]))
    if not selected or not all(isinstance(s, str) and SCREEN_ID.fullmatch(s) for s in selected):
        raise ValueError("Expected literal screen IDs for --only")

    def images(manifest, label):
        paths = {s["screen_id"]: Path(s["path"]) for s in manifest["screens"]}
        missing = set(selected) - paths.keys()
        if missing:
            raise ValueError("%s manifest missing selected screens: %s" % (label, ", ".join(sorted(missing))))
        return paths

    def sanity(pairs, key):
        result = check_png_sanity([pair[key] for pair in pairs])
        if not result["ok"]:
            raise ValueError("Invalid %s PNG evidence: %s" % (key, result))

    before = images(load_manifest(config["before_manifest"]), "before")
    dest = round_dir(config) / "spot-verify"
    dest.mkdir(parents=True, exist_ok=True)
    pairs = []
    for index, sid in enumerate(selected):
        saved = child_path(dest, "before-%d.png" % index)
        shutil.copyfile(before[sid], saved)
        pairs.append({"screen_id": sid, "before": str(saved)})
    sanity(pairs, "before")
    after_path = Path(config["after_manifest"])
    prior_mtime = after_path.stat().st_mtime_ns if after_path.exists() else None
    prior = read_json(after_path) if prior_mtime is not None else {}
    prior_after_files = {}
    if prior_mtime is not None:
        for sid, p in images(load_manifest(after_path), "prior after").items():
            if sid in selected and p.is_file():
                prior_after_files[sid] = (p.resolve(), p.stat().st_mtime_ns, hashlib.sha256(p.read_bytes()).hexdigest())
    probe = dest / ".capture-ts"
    probe.write_bytes(b"")
    capture_floor_ns = probe.stat().st_mtime_ns
    probe.unlink()
    await run_commands(runtime, [config["capture_cmd"] + " --only " + ",".join(selected)], config["project_root"])
    if not after_path.is_file():
        raise ValueError("Capture did not produce the after manifest")
    manifest = load_manifest(after_path)
    if (prior_mtime is not None and after_path.stat().st_mtime_ns <= prior_mtime
            and not any(manifest.get(k) and manifest[k] != prior.get(k) for k in ("run_id", "generated_at"))):
        raise ValueError("Capture did not update the after manifest")
    after = images(manifest, "after")
    for sid in selected:
        p = after[sid].resolve()
        if not p.is_file():
            raise ValueError("Missing captured after PNG for " + sid)
        cur_mtime = p.stat().st_mtime_ns
        cur_sha = hashlib.sha256(p.read_bytes()).hexdigest()
        old = prior_after_files.get(sid)
        if old is not None and old[0] == p and cur_mtime <= old[1] and cur_sha == old[2]:
            raise ValueError("Capture did not refresh after PNG for " + sid)
        if old is None and cur_mtime < capture_floor_ns:
            raise ValueError("After PNG predates spot-verify capture for " + sid)
    for index, pair in enumerate(pairs):
        saved = child_path(dest, "after-%d.png" % index)
        shutil.copyfile(after[pair["screen_id"]], saved)
        pair["after"] = str(saved)
    sanity(pairs, "after")
    for pair in pairs:
        pair["diff"] = diff_png_pair(pair["before"], pair["after"])
    artifact = Path(config.get("artifact_dir", dest))
    report = generate_spot_verify_report(pairs, artifact)
    write_text(artifact / "spot-verify.md", report)
    write_json(dest / "pairs.json", pairs)
    return pairs


if "agent" in globals():
    await main(args)
