"""ScriptPath Args: project_root, change_dir, round_index, enabled_panels,
style_anchor_path, artifact_dir, and manifest_path or fixture_lanes. Optional
contract, previous_manifest, expected_changed, changed_files, calibrate,
enable_pruning. Pass skill_root (absolute skill directory) when the host omits
__file__ and its working directory does not contain skills/frontbuild/.
"""

from collections import Counter
import hashlib
import posixpath
import re
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

if "__file__" not in globals():
    __file__ = str(Path(args.get("skill_root", "skills/frontbuild")) / "workflows/audit_round.py")
SKILL_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(SKILL_ROOT))

from engine import SCREEN_ID, copy_probe_reports, load_manifest, merge_pruned_manifest, read_json, write_json, write_text
from engine.anchor_lint import lint_style_anchor, sanitize_facts_for_blind_p1, scrub_visual_text
from engine.pixel_diff import check_png_sanity, compare_rounds
from engine.report_gen import RUBRICS, copy_images, generate_round_report
from engine.scoring import PROBES, build_semantic_slices, compute_pruning_plan, compute_round_score
from engine.spec_baseline import capture_workspace_snapshot
from workflows import encoded, round_dir, run_command_lanes, run_tasks


ROLES = {"P1": "p1_visual", "P2": "p2_micro", "P3": "p3_lifecycle", "P4": "p4_motion", "P5": "p5_usability"}
SCHEMAS = {"P3": "p3_lifecycle", "P4": "p4_motion", "P5": "p5_usability"}
REPORTS = {"P3": "lifecycle_report", "P4": "motion_report", "P5": "flows_report"}
EXCLUDED_BLIND_ORIGINS = {"fixture", "false_positive"}


def _instructions(panel):
    files = [SKILL_ROOT / "roles" / (ROLES[panel] + ".md")]
    files.extend(SKILL_ROOT / "rubrics" / name for name in RUBRICS[panel])
    return "Read these review instructions and rubrics:\n" + "\n".join(p.as_posix() for p in files)


def _visual_payload(batch, evidence_dir, telemetry=False):
    screens = []
    for index, screen in enumerate(batch["screens"], 1):
        row = {k: scrub_visual_text(str(screen[k])) for k in ("screen_id", "shell", "domain", "theme", "viewport")}
        row["image"] = "image-%d.png" % index
        if evidence_dir:
            row["image"] = (Path(evidence_dir) / row["image"]).as_posix()
        if telemetry:
            sanity = screen.get("sanity", {})
            row["sanity"] = {k: v for k, v in sanity.items() if isinstance(v, (int, bool))}
        screens.append(row)
    return {"slice_id": scrub_visual_text(batch["slice_id"]), "screens": screens}


def build_p1_prompt(slice_info, style_anchor, facts=None, evidence_dir=None):
    lint = lint_style_anchor(style_anchor)
    if not lint["ok"]:
        raise ValueError("Impure style anchor: " + ", ".join(lint["errors"]))
    clean_anchor = "\n".join(scrub_visual_text(line) if line.strip() else "" for line in style_anchor.splitlines())
    return "\n\n".join([_instructions("P1"), "Inspect only the listed images and supplied facts. "
                        "Use the charter and cite the rubric files in your finish result.",
                        clean_anchor, encoded(_visual_payload(slice_info, evidence_dir)),
                        encoded(sanitize_facts_for_blind_p1(
                            [fact for fact in facts or [] if fact.get("origin") not in EXCLUDED_BLIND_ORIGINS]))])


def build_p2_phase1_prompt(slice_info, evidence_dir=None):
    return "\n\n".join([_instructions("P2"), "Perform only blind visual inspection, using the "
                        "listed images and readiness measurements. Return every defect via finish.",
                        encoded(_visual_payload(slice_info, evidence_dir, telemetry=True))])


def _coverage(batch, field):
    def check(result):
        actual = sorted(r["screen_id"] for r in result[field])
        if result["slice_id"] != batch["slice_id"] or actual != sorted(batch["screen_ids"]):
            raise ValueError("Output does not cover the assigned slice exactly")
        if any(set(d["screen_ids"]) - set(actual) for d in result.get("defects", [])):
            raise ValueError("Defect references a screen outside the slice")
    return check


FROZEN_FIELDS = ("defect_id", "severity", "screen_ids", "zone", "summary", "rule_tag")


def _defect_key(item):
    return encoded([item[k] for k in FROZEN_FIELDS])


def _frozen(phase1):
    def check(result):
        def facts(items):
            return sorted(_defect_key(r) for r in items)
        if result["slice_id"] != phase1["slice_id"] or facts(result["traced_defects"]) != facts(phase1["defects"]):
            raise ValueError("Source tracing changed a frozen defect")
        for defect in result["traced_defects"]:
            if defect["origin"] == "false_positive":
                cite = defect["file_line"].strip()
                if not cite or cite.lower() in ("unknown", "none", "n/a", "-") or not defect["fix_hint"].strip():
                    raise ValueError("false_positive requires source file_line evidence and rationale in fix_hint")
    return check


def _freeze(manifest, directory):
    """Keep round-local copies even when a fixture overwrites its output next time."""
    paths = [s["path"] for s in manifest["screens"]]
    for key in ("filmstrips", "flow_shots"):
        paths.extend(manifest.get(key, []))
    mapped = copy_images(paths, directory / "shots")
    for s in manifest["screens"]:
        s["path"] = mapped[s["path"]]
    for key in ("filmstrips", "flow_shots"):
        if key in manifest:
            manifest[key] = [mapped[p] for p in manifest[key]]
    copy_probe_reports(manifest, directory, mapped)
    write_json(directory / "evidence_manifest.json", manifest)


def _norm_path(value):
    return posixpath.normpath(str(value).replace("\\", "/"))


def _trace_evidence(root):
    dirty = capture_workspace_snapshot(root)
    # The dirty snapshot omits clean tracked files. Include the Git revision so
    # a commit or checkout also invalidates a trace with identical visual input.
    try:
        revision = subprocess.run(["git", "-C", str(root), "rev-parse", "--verify", "HEAD"],
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE).stdout.decode("ascii").strip()
    except FileNotFoundError:
        revision = ""
    rubrics = {name: hashlib.sha256((SKILL_ROOT / "rubrics" / name).read_bytes()).hexdigest()
               for name in RUBRICS["P2"]}
    return [revision, hashlib.sha256(encoded(dirty).encode()).hexdigest(), rubrics]


def _resolve_pruning_context(n, directory, prior_manifest_path, anchor_sha, changed_files,
                             expected_changed, shared_globs, enabled_panels, enable_pruning,
                             declared_screens=None, allowed_roots=None, threshold=None):
    empty = (False, set(), set(), set(), {})
    if not enable_pruning or n <= 1 or not prior_manifest_path.exists():
        return empty
    prior_dir = directory.parent / ("r%d" % (n - 1))
    score_path = prior_dir / "scorecard.json"
    cache_path = prior_dir / "verdict_cache.json"
    if not score_path.exists() or not cache_path.exists():
        return empty

    changes = {_norm_path(p) for p in (changed_files or [])}

    prior_cache = read_json(cache_path)
    if prior_cache.get("style_anchor_sha256") != anchor_sha:
        return empty

    manifest = load_manifest(prior_manifest_path, allowed_roots=allowed_roots)
    screens = {s["screen_id"]: s for s in manifest["screens"]}
    expected = set(expected_changed or [])
    declared = (set(screens) | expected if declared_screens is None else
                {s["screen_id"] if isinstance(s, dict) else s for s in declared_screens})
    if "P2" in enabled_panels:
        expected.update(sid for sid, v in prior_cache.get("p2_verdicts", {}).items() if v.get("status") == "blocked")
    card = read_json(score_path)
    card["screens"] = [dict(row, source_paths=screens[row["screen_id"]].get("source_paths", []))
                       for row in card["screens"] if row["screen_id"] in screens]
    if threshold is None:
        threshold = card.get("stop_gate", {}).get("threshold", 9.50)
    plan = compute_pruning_plan(card, changes, {"expected_changed": sorted(expected)}, shared_globs, threshold)
    if plan["shared_layer_touched"]:
        return False, set(), declared, set(), {}

    pruned_screens = declared.intersection(plan["pruned_screens"])
    retained_screens = declared - pruned_screens
    pruned_panels = set()
    source_paths = {_norm_path(p) for s in screens.values() for p in s.get("source_paths", [])}
    fixture_or_source_changed = bool(changes & source_paths) or any(
        re.search(r"(?:^|/)(?:src|sources?|fixtures?|probes?)(?:/|[._-]|$)", p, re.I)
        or re.search(r"(?:^|/)(?:static_capture|run_fixtures|\w+_probe)(?:[._-]|$)", p, re.I)
        for p in changes)
    for panel in set(plan["pruned_panels"]).intersection(REPORTS, enabled_panels, prior_cache.get("enabled_panels", [])):
        probe = prior_cache.get("probes", {}).get(panel)
        if not probe or not manifest.get(REPORTS[panel]):
            continue
        mapping, field, identifier = PROBES[panel]
        entries = probe.get(field, [])
        paths = {p for obj in [manifest, probe] + entries for key in ("source_paths", "fixture_paths")
                 for p in map(_norm_path, obj.get(key, []))}
        if changes & paths or fixture_or_source_changed or (declared - set(screens)):
            continue
        if changes and not entries:
            continue
        for entry in entries:
            mapped = set(entry.get("mapped_screens", []))
            mapped.update(sid for sid, s in screens.items() if entry[identifier] in s.get(mapping, []))
            if (entry.get("status") == "BLOCKER" or mapped - pruned_screens
                    or (changes and not mapped)):
                break
        else:
            pruned_panels.add(panel)
    if not pruned_screens and not pruned_panels:
        return False, set(), retained_screens, set(), {}
    return True, pruned_screens, retained_screens, pruned_panels, prior_cache


def _format_lane_commands(entries, enabled_panels, directory, pruning_active, retained_screens, pruned_panels):
    if not all(isinstance(s, str) and SCREEN_ID.fullmatch(s) for s in retained_screens):
        raise ValueError("Invalid retained screen ID for --only")
    only_flag = "--only " + ",".join(sorted(retained_screens)) if (pruning_active and retained_screens) else ""
    no_capture = pruning_active and not retained_screens
    skipped = set(pruned_panels)
    if no_capture:
        skipped.update(("P1", "P2"))
    skip_flag = "--skip-panels " + ",".join(sorted(skipped)) if pruning_active and skipped else ""
    commands = []
    for entry in entries or []:
        active = set(enabled_panels)
        if isinstance(entry, str):
            cmd = entry
            supports_only = "{only_flag}" in cmd
            supports_panels = "{panels_flag}" in cmd
        else:
            panels = set(entry.get("panels", []))
            if panels:
                active = panels & set(enabled_panels)
                if not active or (pruning_active and active <= pruned_panels):
                    continue
            cmd = entry["cmd"]
            supports_only = bool(entry.get("supports_only") or "{only_flag}" in cmd)
            supports_panels = bool(entry.get("supports_panels") or "{panels_flag}" in cmd)

        if no_capture and not supports_panels:
            panel_hint = isinstance(entry, dict) and entry.get("panels")
            if active - pruned_panels <= {"P1", "P2"} or (not panel_hint and (supports_only or "static_capture" in cmd)):
                continue
            if panel_hint and active.intersection(("P1", "P2")):
                raise ValueError("Mixed fixture lane needs supports_panels to skip static capture")
        cmd = cmd.replace("{round_dir}", directory.as_posix())
        for token, flag, supported in (("{only_flag}", only_flag, supports_only),
                                       ("{panels_flag}", skip_flag, supports_panels)):
            if token in cmd:
                if not flag:
                    cmd = re.sub(r"(?<!\S)" + re.escape(token) + r"[ \t]*", "", cmd)
                cmd = cmd.replace(token, flag)
            elif supported and flag:
                cmd += " " + flag
        cmd = cmd.strip()
        if cmd:
            commands.append(cmd)
    return commands


async def main(config, runtime=None):
    runtime = globals() if runtime is None else runtime
    root, directory = Path(config["project_root"]).resolve(), round_dir(config)
    raw = directory / "raw"
    directory.mkdir(parents=True, exist_ok=True)
    contract = dict(config.get("contract", {}), round_index=int(config["round_index"]))
    panels = config.get("enabled_panels", contract.get("enabled_panels", ["P1", "P2"]))
    profile_path = root / ".frontbuild/project_profile.json"
    profile = read_json(profile_path) if profile_path.exists() else {}
    anchor_path = Path(config.get("style_anchor_path", root / ".frontbuild/baseline/style_anchor.md"))
    anchor = anchor_path.read_text(encoding="utf-8-sig")
    lint = lint_style_anchor(anchor, str(anchor_path))
    if not lint["ok"]:
        raise ValueError(encoded(lint))
    anchor_sha = hashlib.sha256(anchor.encode("utf-8")).hexdigest()
    contract.setdefault("style_anchor_summary", " ".join(anchor.split())[:320])

    n = contract["round_index"]
    previous = directory.parent / ("r%d" % (n - 1))
    allowed_roots = config.get("allowed_roots", [root, Path(config["change_dir"]).resolve()])
    prior_manifest_path = Path(config.get("previous_manifest", previous / "evidence_manifest.json"
                                      if n > 1 else root / ".frontbuild/baseline/evidence_manifest.json"))
    pruning_active, pruned_screens, retained_screens, pruned_panels, prior_cache = _resolve_pruning_context(
        n, directory, prior_manifest_path, anchor_sha, config.get("changed_files", []),
        config.get("expected_changed"), profile.get("shared_globs"), panels,
        config.get("enable_pruning", True), config.get("declared_screens"), allowed_roots,
        contract.get("stop_gate", {}).get("threshold"),
    )

    lanes = config.get("fixture_lanes") or profile.get("fixture_lanes") or {"parallel": [], "serial": []}
    extra_serial = list(config.get("fixture_cmds", []))
    parallel_cmds = _format_lane_commands(lanes.get("parallel", []), panels, directory,
                                          pruning_active, retained_screens, pruned_panels)
    serial_cmds = _format_lane_commands(list(lanes.get("serial", [])) + extra_serial, panels, directory,
                                        pruning_active, retained_screens, pruned_panels)
    await run_command_lanes(runtime, parallel_cmds, serial_cmds, root,
                            max_concurrency=config.get("max_concurrency", 4))

    manifest_path = Path(config.get("manifest_path", directory / "evidence_manifest.json"))
    has_lanes = lanes.get("parallel") or lanes.get("serial") or extra_serial
    if (pruning_active and not retained_screens and not (parallel_cmds or serial_cmds)
            and set(panels).intersection(REPORTS) <= pruned_panels
            and (has_lanes or not manifest_path.exists() or "manifest_path" not in config)):
        manifest_path = directory / "evidence_manifest.json"
        prior = load_manifest(prior_manifest_path, allowed_roots=allowed_roots)
        manifest = {"schema_version": "2.0", "tier": prior["tier"], "screens": [],
                    "generated_at": datetime.now(timezone.utc).isoformat()}
    else:
        manifest = load_manifest(manifest_path, allowed_roots=allowed_roots)
    if pruning_active and (pruned_screens or pruned_panels):
        partial_ids = {s["screen_id"] for s in manifest["screens"]}
        missing_carried = pruned_screens - partial_ids
        missing_panel_reports = any(
            not manifest.get(REPORTS[p]) for p in pruned_panels if p in REPORTS
        )
        if missing_carried or missing_panel_reports:
            manifest = merge_pruned_manifest(
                load_manifest(prior_manifest_path, allowed_roots=allowed_roots), manifest, pruned_screens, pruned_panels
            )
            write_json(manifest_path, manifest)
    expected_ids = retained_screens if pruning_active else {
        s["screen_id"] if isinstance(s, dict) else s for s in (config.get("declared_screens") or [])
    }
    if expected_ids:
        missing_retained = expected_ids - {s["screen_id"] for s in manifest["screens"]}
        if missing_retained:
            raise ValueError("Missing retained/new screens in manifest: " + ", ".join(sorted(missing_retained)))

    capture_failures = [
        "%s: %s" % (s["screen_id"], s["sanity"]["capture_error"])
        for s in manifest["screens"]
        if isinstance(s.get("sanity"), dict) and s["sanity"].get("capture_error")
    ]
    if capture_failures:
        raise ValueError("Screen capture failed:\n" + "\n".join(capture_failures))

    sanity = check_png_sanity([s["path"] for s in manifest["screens"]])
    write_json(directory / "png_sanity.json", sanity)
    if not sanity["ok"]:
        raise ValueError("Invalid screenshot evidence: " + encoded(sanity))
    _freeze(manifest, directory)

    def by_id(m):
        return {s["screen_id"]: s["path"] for s in m["screens"]}
    if prior_manifest_path.exists():
        prior = load_manifest(prior_manifest_path, allowed_roots=allowed_roots)
        diff = compare_rounds(by_id(prior), by_id(manifest), config.get("expected_changed"))
    else:
        diff = compare_rounds({}, {}, config.get("expected_changed"))
    write_json(directory / "pixel_diff.json", diff)

    sums = {p: hashlib.sha256(Path(p).read_bytes()).hexdigest() for p in by_id(manifest).values()}

    # Partition screens into cache-reusable (carried-forward with matching hash & anchor) vs fresh blind audit
    cached_ids = set()
    if pruning_active and prior_cache:
        prev_hashes = prior_cache.get("screen_hashes", {})
        prev_p1 = prior_cache.get("p1_screens", {})
        prev_p2 = prior_cache.get("p2_verdicts", {})
        for s in manifest["screens"]:
            sid = s["screen_id"]
            if (sid in pruned_screens and s.get("carried_forward") and sid in prev_hashes and sums[s["path"]] == prev_hashes[sid]
                    and ("P1" not in panels or sid in prev_p1)
                    and ("P2" not in panels or sid in prev_p2)):
                cached_ids.add(sid)

    fresh_screens = [s for s in manifest["screens"] if s["screen_id"] not in cached_ids]

    # Anonymous identifiers and neutral image locations keep source/iteration names
    # out of both blind beats; translate the validated responses at the boundary.
    aliases = {s["screen_id"]: "screen-%d" % i for i, s in enumerate(fresh_screens, 1)}
    reverse = {v: k for k, v in aliases.items()}
    blind = [dict(s, screen_id=aliases[s["screen_id"]]) for s in fresh_screens]
    slices = build_semantic_slices(blind, config.get("max_per_slice", 10)) if blind else []

    def translate(response, mapping):
        for key in ("screens", "screen_verdicts"):
            for row in response.get(key, []):
                row["screen_id"] = mapping[row["screen_id"]]
        for defect in response.get("defects", []):
            defect["screen_ids"] = [mapping[s] for s in defect["screen_ids"]]
        return response

    with tempfile.TemporaryDirectory(prefix="frontbuild-visual-") as temp:
        folders, keys = {}, {}
        first = []
        for batch in slices:
            sid = batch["slice_id"]
            folder = Path(temp) / sid
            folder.mkdir()
            folders[sid] = folder
            keys[sid] = [sums[s["path"]] for s in batch["screens"]]
            for i, s in enumerate(batch["screens"], 1):
                shutil.copyfile(s["path"], folder / ("image-%d.png" % i))
            if "P2" in panels:
                first.append({"name": "P2-blind-" + sid, "schema": "p2_blind_phase1",
                              "prompt": build_p2_phase1_prompt(batch, folder), "evidence_key": keys[sid],
                              "neutral_dir": temp, "check": _coverage(batch, "screen_verdicts")})

        live_probes = [p for p in REPORTS if p in panels and p not in pruned_panels]
        cached_probes = {p: prior_cache["probes"][p] for p in REPORTS if p in panels and p in pruned_panels}
        for panel in live_probes:
            if not manifest.get(REPORTS[panel]):
                raise ValueError("Missing %s evidence report: %s" % (panel, REPORTS[panel]))
            evidence = read_json(manifest[REPORTS[panel]])
            assets = manifest.get({"P4": "filmstrips", "P5": "flow_shots"}.get(panel), [])
            first.append({"name": panel, "schema": SCHEMAS[panel],
                          "prompt": _instructions(panel) + "\n" + encoded({"evidence": evidence, "images": assets,
                          "screens": manifest["screens"]}), "evidence_key": [hashlib.sha256(Path(p).read_bytes()).hexdigest() for p in assets]})

        runtime["phase"]("Beat 1 · evidence inspection")
        outputs = await run_tasks(runtime, raw, first) if first else []
        count = len(slices) if "P2" in panels else 0
        phase1 = [translate(r, reverse) for r in outputs[:count]]
        probes = dict(cached_probes)
        probes.update(dict(zip(live_probes, outputs[count:])))

        def anonymize(record):
            value = dict(record)
            for key in ("screen_ids", "mapped_screens"):
                if key in value:
                    value[key] = [aliases[s] for s in value[key] if s in aliases]
            return value

        runtime["phase"]("Beat 2 · visual review and source tracing")
        trace_key = _trace_evidence(root) if phase1 else None
        trace_tasks = [{"name": "P2-trace-" + phase["slice_id"], "schema": "p2_trace_phase2",
                        "prompt": _instructions("P2") + "\nTrace these frozen defects in " + str(root) + "\n" + encoded(phase),
                        "check": _frozen(phase), "evidence_key": trace_key} for phase in phase1]
        traced = await run_tasks(runtime, raw, trace_tasks) if trace_tasks else []
        dismissed = Counter((r["slice_id"], _defect_key(d)) for r in traced for d in r["traced_defects"]
                            if d["origin"] in EXCLUDED_BLIND_ORIGINS)
        kept_defects = []
        for result in phase1:
            for defect in result["defects"]:
                key = (result["slice_id"], _defect_key(defect))
                if dismissed[key]:
                    dismissed[key] -= 1
                else:
                    kept_defects.append(anonymize(defect))
        probe_facts = [anonymize(v) for r in probes.values() for k in ("probe_results", "flow_results", "issues")
                       for v in r.get(k, []) if v.get("origin") not in EXCLUDED_BLIND_ORIGINS]
        facts = sanitize_facts_for_blind_p1(kept_defects, probe_facts)

        visual_tasks = []
        if "P1" in panels:
            for batch in slices:
                sid = batch["slice_id"]
                scoped = []
                for fact in facts:
                    ids = fact.get("screen_ids", fact.get("mapped_screens", []))
                    matched = [s for s in ids if s in batch["screen_ids"]]
                    if matched or not ids:
                        scoped.append(dict({k: v for k, v in fact.items() if k not in ("mapped_screens", "screen_ids")}, screen_ids=matched))
                visual_tasks.append({"name": "P1-" + sid, "schema": "p1_visual_slice",
                                     "prompt": build_p1_prompt(batch, anchor, scoped, folders[sid]), "evidence_key": keys[sid],
                                     "neutral_dir": temp, "check": _coverage(batch, "screens")})
        blind_visual = await run_tasks(runtime, raw, visual_tasks) if visual_tasks else []

    live_calibration = None
    if config.get("calibrate") and len(blind_visual) > 1:
        def check_adjustments(result):
            ids = [a["screen_id"] for a in result["adjustments"]]
            if set(ids) - reverse.keys() or len(set(ids)) != len(ids):
                raise ValueError("Invalid calibration screen IDs")
        live_calibration, = await run_tasks(runtime, raw, [{"name": "P1-calibration", "schema": "p1_calibration",
                "prompt": "Compare the visual verdicts across slices and justify bounded adjustments.\n" + encoded(blind_visual),
                "check": check_adjustments}])
        for adjustment in live_calibration["adjustments"]:
            adjustment["screen_id"] = reverse[adjustment["screen_id"]]

    visual = [translate(r, reverse) for r in blind_visual]

    # Merge cached verdicts for carried-forward screens into scoring inputs
    cached_p1_evals = []
    cached_p2_verdicts = []
    cached_p2_traced = []
    cached_adjustments = []
    if cached_ids:
        if "P1" in panels:
            cached_p1_evals = [prior_cache["p1_screens"][sid] for sid in sorted(cached_ids)]
            prev_adj = prior_cache.get("p1_adjustments", {})
            cached_adjustments = [prev_adj[sid] for sid in sorted(cached_ids) if sid in prev_adj]
        if "P2" in panels:
            cached_p2_verdicts = [prior_cache["p2_verdicts"][sid] for sid in sorted(cached_ids)]
            for d in prior_cache.get("p2_traced_defects", []):
                if set(d.get("screen_ids", [])) <= cached_ids:
                    cached_p2_traced.append(d)

    all_visual = list(visual)
    if cached_p1_evals:
        all_visual.append({"slice_id": "CACHED", "screens": cached_p1_evals})

    all_p2 = list(phase1) + list(traced)
    if cached_p2_verdicts or cached_p2_traced:
        all_p2.append({"slice_id": "CACHED", "screen_verdicts": cached_p2_verdicts, "traced_defects": cached_p2_traced})

    combined_adjustments = list(cached_adjustments) + list((live_calibration or {}).get("adjustments", []))
    calibration = {"adjustments": combined_adjustments} if combined_adjustments else None

    history = []
    for i in range(1, n):
        path = directory.parent / ("r%d" % i) / "scorecard.json"
        if path.exists():
            history.append(dict(read_json(path), round_index=i))

    card = compute_round_score(manifest, panels, all_visual, all_p2,
                               probes.get("P3"), probes.get("P4"), probes.get("P5"), calibration,
                               history[-1] if history else None, [v["global_average"] for v in history],
                               contract.get("stop_gate"), diff_report=diff)
    plan = compute_pruning_plan(card, config.get("changed_files", []), diff, profile.get("shared_globs"),
                                card["stop_gate"]["threshold"])
    write_json(directory / "scorecard.json", card)
    write_json(directory / "pruning_plan.json", plan)

    p1_cache_map = {s["screen_id"]: s for batch in all_visual for s in batch.get("screens", [])}
    p2_cache_map = {v["screen_id"]: v for batch in all_p2 for v in batch.get("screen_verdicts", [])}
    traced_cache_list = [d for batch in all_p2 for d in batch.get("traced_defects", []) if d.get("origin") != "false_positive"]
    adj_cache_map = {a["screen_id"]: a for a in combined_adjustments}
    write_json(directory / "verdict_cache.json", {
        "style_anchor_sha256": anchor_sha,
        "enabled_panels": list(panels),
        "screen_hashes": {s["screen_id"]: sums[s["path"]] for s in manifest["screens"]},
        "p1_screens": p1_cache_map,
        "p2_verdicts": p2_cache_map,
        "p2_traced_defects": traced_cache_list,
        "p1_adjustments": adj_cache_map,
        "probes": probes,
    })

    artifacts = Path(config.get("artifact_dir", directory))
    report = generate_round_report(card, manifest, contract, SKILL_ROOT, artifacts, diff, plan, history)
    write_text(directory / "report.md", report)
    write_text(artifacts / ("frontbuild-r%d.md" % n), report)
    return card


if "agent" in globals():
    await main(args)
