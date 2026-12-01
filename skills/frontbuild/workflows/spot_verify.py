"""Args: project_root, change_dir, round_index, screen_ids, capture_cmd,
before_manifest, after_manifest and artifact_dir. The fixture accepts
--only followed by comma-separated screen IDs. Supply skill_root for a host
without __file__ when running outside the plugin workspace.
"""

import re
import shutil
import sys
from pathlib import Path

if "__file__" not in globals():
    __file__ = str(Path(args.get("skill_root", "skills/frontbuild")) / "workflows/spot_verify.py")
SKILL_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(SKILL_ROOT))

from engine import load_manifest, write_json, write_text
from engine.pixel_diff import diff_png_pair
from engine.report_gen import generate_spot_verify_report
from workflows import round_dir, run_commands


async def main(config, runtime=None):
    runtime = globals() if runtime is None else runtime
    selected = list(dict.fromkeys(config["screen_ids"]))
    if not selected or not all(re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]*", s) for s in selected):
        raise ValueError("Expected literal screen IDs for --only")
    def images(key):
        return {s["screen_id"]: Path(s["path"]) for s in load_manifest(config[key])["screens"]}
    before = images("before_manifest")
    dest = round_dir(config) / "spot-verify"
    dest.mkdir(parents=True, exist_ok=True)
    pairs = []
    for index, sid in enumerate(selected):
        saved = dest / ("before-%d.png" % index)
        shutil.copyfile(before[sid], saved)
        pairs.append({"screen_id": sid, "before": str(saved)})
    await run_commands(runtime, [config["capture_cmd"] + " --only " + ",".join(selected)], config["project_root"])
    after = images("after_manifest")
    for index, pair in enumerate(pairs):
        saved = dest / ("after-%d.png" % index)
        shutil.copyfile(after[pair["screen_id"]], saved)
        pair["after"] = str(saved)
        pair["diff"] = diff_png_pair(pair["before"], saved)
    artifact = Path(config.get("artifact_dir", dest))
    report = generate_spot_verify_report(pairs, artifact)
    write_text(artifact / "spot-verify.md", report)
    write_json(dest / "pairs.json", pairs)
    return pairs


if "agent" in globals():
    await main(args)
