"""Command-line interface. JSON arguments accept a filename or inline JSON."""

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from engine import load_manifest, merge_pruned_manifest, read_json, write_text
from engine.anchor_lint import lint_style_anchor, sanitize_facts_for_blind_p1
from engine.pixel_diff import compare_rounds, diff_png_pair
from engine.report_gen import generate_round_report, generate_spot_verify_report
from engine.scoring import build_semantic_slices, compute_round_score
from engine.spec_baseline import (archive_change_to_baseline, detect_project_tier,
                                  import_legacy_baseline, init_project_profile,
                                  verify_dirty_protection)


def data(value):
    if value.lstrip().startswith(("{", "[")):
        return json.loads(value)
    return read_json(value)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    subs = parser.add_subparsers(dest="command", required=True)
    def command(name, description):
        return subs.add_parser(name, help=description, description=description)
    def options(cmd, names):
        for name in names.split():
            cmd.add_argument("--" + name, type=data, help="JSON file or inline JSON")

    cmd = command("detect-tier", "Scan target project complexity and test runner capabilities")
    cmd.add_argument("project_root")
    cmd = command("init-profile", "Capture the dirty baseline and configure project gates")
    cmd.add_argument("project_root")
    cmd.add_argument("--fixture-tier", default="tier2", choices=("tier0", "tier1", "tier2"))
    options(cmd, "fast-gate-cmds final-gate-cmds redlines shared-globs fixture-lanes")
    cmd = command("merge-manifest", "Merge partial incremental capture with carried-forward baseline")
    cmd.add_argument("previous", type=load_manifest)
    cmd.add_argument("partial", type=load_manifest)
    options(cmd, "pruned-screens pruned-panels")
    cmd = command("anchor-lint", "Check an aesthetic charter for implementation and scoring leaks")
    cmd.add_argument("path", type=Path)
    cmd = command("sanitize-facts", "Produce objective facts for blind visual reviewers")
    cmd.add_argument("defects", type=data)
    options(cmd, "probe-summaries")
    cmd = command("pixel-diff", "Compare two PNGs or two evidence manifests")
    cmd.add_argument("previous")
    cmd.add_argument("current")
    cmd.add_argument("--channel-tolerance", type=int, default=4)
    options(cmd, "expected-changed")
    cmd = command("slice-screens", "Build semantic review slices")
    cmd.add_argument("manifest", type=load_manifest)
    cmd.add_argument("--max-per-slice", type=int, default=10)
    cmd = command("score", "Calculate a scorecard from both beats of panel evidence")
    cmd.add_argument("manifest", type=load_manifest)
    cmd.add_argument("--enabled-panels", nargs="+", required=True)
    options(cmd, "p1-slices p2-traced p3 p4 p5 calibration prev-scorecard history-avgs stop-gate diff-report")
    cmd = command("report", "Render the bilingual round report")
    cmd.add_argument("scorecard", type=data)
    cmd.add_argument("manifest", type=load_manifest)
    cmd.add_argument("contract", type=data)
    cmd.add_argument("--skill-root", default=Path(__file__).resolve().parents[1])
    cmd.add_argument("--artifact-dir")
    options(cmd, "diff-report pruning-plan history")
    cmd = command("spot-report", "Render before/after verification cards")
    cmd.add_argument("pairs", type=data)
    cmd.add_argument("--artifact-dir")
    cmd = command("import-legacy", "Import an existing style charter and evidence baseline")
    cmd.add_argument("project_root")
    cmd.add_argument("style_anchor_path")
    for flag in ("baseline-doc-path", "roadmap-doc-path", "shots-dir"):
        cmd.add_argument("--" + flag)
    options(cmd, "redlines fast-gate-cmds final-gate-cmds")
    cmd = command("archive", "Publish the final baseline and clean intermediate rounds")
    for name in ("project_root", "change_id", "final_round_dir"):
        cmd.add_argument(name)
    cmd.add_argument("--artifact-dir")
    cmd.add_argument("--remaining-roadmap", type=Path)
    cmd = command("verify-dirty", "Check protected worktree files and ownership")
    cmd.add_argument("project_root")
    options(cmd, "baseline-dirty owned-files")
    for cmd in subs.choices.values():
        cmd.add_argument("-o", "--output", type=Path, help="Write the result to this file")
    name = "frontbuild"
    try:
        args = vars(parser.parse_args(argv))
        name, output = args.pop("command"), args.pop("output")
        if name == "anchor-lint":
            path = args["path"]
            result = lint_style_anchor(path.read_text(encoding="utf-8-sig"), str(path))
        elif name == "detect-tier":
            result = detect_project_tier(args["project_root"])
        elif name == "merge-manifest":
            result = merge_pruned_manifest(
                args["previous"], args["partial"], args["pruned_screens"], args["pruned_panels"]
            )
        elif name == "init-profile":
            for key in ("fast_gate_cmds", "final_gate_cmds", "redlines"):
                args[key] = args[key] or []
            result = init_project_profile(**args)
        elif name == "verify-dirty":
            if args["baseline_dirty"] is None:
                profile = read_json(Path(args["project_root"]) / ".frontbuild/project_profile.json")
                args["baseline_dirty"] = profile["dirty_baseline_snapshot"]
            result = verify_dirty_protection(**args)
        elif name == "archive":
            roadmap = args.pop("remaining_roadmap")
            result = archive_change_to_baseline(**args, remaining_roadmap_md=roadmap.read_text(encoding="utf-8") if roadmap else "")
        elif name == "pixel-diff":
            prev, curr = args["previous"], args["current"]
            if Path(prev).suffix.lower() == ".png":
                result = diff_png_pair(prev, curr, args["channel_tolerance"])
            else:
                def shots(path):
                    return {r["screen_id"]: r["path"] for r in load_manifest(path)["screens"]}
                result = compare_rounds(shots(prev), shots(curr), args["expected_changed"])
        elif name == "slice-screens":
            result = build_semantic_slices(args["manifest"]["screens"], args["max_per_slice"])
        else:
            handler = {"report": generate_round_report, "score": compute_round_score,
                       "import-legacy": import_legacy_baseline, "spot-report": generate_spot_verify_report,
                       "sanitize-facts": sanitize_facts_for_blind_p1}[name]
            result = handler(**args)
        message = result if isinstance(result, str) else json.dumps(result, ensure_ascii=False, indent=2) + "\n"
        if output:
            write_text(output, message)
        else:
            print(message, end="")
        return int(isinstance(result, dict) and result.get("ok") is False)
    except (OSError, KeyError, ValueError) as exc:
        parser.exit(2, "%s: %s\n" % (name, exc))


if __name__ == "__main__":
    sys.exit(main())
