"""Deterministic, evidence-mapped panel scoring and review scope selection."""

import fnmatch
import math
import posixpath
import re
from collections import defaultdict
from statistics import mean, median


BASE = {"A": {"P1": 35, "P2": 20, "P3": 20, "P4": 15, "P5": 10},
        "B": {"P5": 25, "P3": 25, "P1": 25, "P2": 15, "P4": 10}}
SHARED_GLOBS = ["**/tokens*", "**/theme*", "**/base-style*", "**/global*.css",
                "**/styles/**", "**/primitives/**"]
DIMENSIONS = ("d1_restraint", "d2_craft", "d3_parity", "d4_ergonomics", "d5_micro")
PROBES = {"P3": ("mapped_lifecycle_probes", "probe_results", "probe_id"),
          "P4": ("mapped_motion_probes", "probe_results", "probe_id"),
          "P5": ("mapped_flows", "flow_results", "flow_id")}


def build_semantic_slices(screens, max_per_slice=10):
    if max_per_slice < 1:
        raise ValueError("max_per_slice must be positive")
    domains = defaultdict(lambda: defaultdict(list))
    for screen in screens:
        domains[screen["domain"]][screen["shell"], screen["viewport"]].append(screen)
    raw_batches = []
    for domain, groups in sorted(domains.items()):
        size = sum(map(len, groups.values()))
        bins = [[] for _ in range(math.ceil(size / max_per_slice))]
        for _, group in sorted(groups.items(), key=lambda item: (-len(item[1]), item[0])):
            units = [sorted(group, key=lambda s: s["screen_id"])]
            if len(group) > max_per_slice:
                # Multiple states can share a viewport. Pair corresponding theme
                # variants in stable ID order before distributing those states.
                variants = defaultdict(list)
                for screen in units[0]:
                    variants[screen["theme"]].append(screen)
                units = [[items[i] for items in variants.values() if i < len(items)]
                         for i in range(max(map(len, variants.values())))]
            for unit in units:
                if len(unit) > max_per_slice:
                    raise ValueError("A theme pair exceeds max_per_slice in " + domain)
                eligible = [b for b in bins if len(b) + len(unit) <= max_per_slice]
                if not eligible:
                    bins.append([])
                    eligible = bins[-1:]
                min(eligible, key=len).extend(unit)
        for batch in filter(None, bins):
            raw_batches.append(([domain], batch))

    # Pack small whole-domain batches together (without splitting any domain)
    # so sparse domains do not spawn redundant 1-screen blind review agents.
    packed = []
    for doms, batch in sorted(raw_batches, key=lambda item: (-len(item[1]), item[0])):
        target = next((p for p in packed if len(p[1]) + len(batch) <= max_per_slice), None)
        if target is not None:
            for d in doms:
                if d not in target[0]:
                    target[0].append(d)
            target[1].extend(batch)
        else:
            packed.append((list(doms), list(batch)))

    slices = []
    for doms, batch in sorted(packed, key=lambda item: item[0]):
        slices.append({"slice_id": "S%d" % (len(slices) + 1), "domains": sorted(doms),
                       "screen_ids": [s["screen_id"] for s in batch], "screens": batch})
    return slices


def normalize_weights(enabled_panels, profile="A"):
    panels = set(enabled_panels)
    if profile not in BASE or not panels or panels - BASE["A"].keys():
        raise ValueError("Unknown profile or invalid panel selection")
    weights = {p: w for p, w in BASE[profile].items() if p in panels}
    total = sum(weights.values())
    units = {p: w * 10000 // total for p, w in weights.items()}
    order = sorted(weights, key=lambda p: -(weights[p] * 10000 % total))
    for p in order[:10000 - sum(units.values())]:
        units[p] += 1
    return {p: n / 10000 for p, n in units.items()}


def _index(rows, key):
    result = {}
    for row in rows:
        identifier = row[key]
        if identifier in result:
            raise ValueError("Duplicate " + str(identifier))
        result[identifier] = row
    return result


def _probe_score(panel, result, screen):
    mapping, rows, identifier = PROBES[panel]
    mapped = screen.get(mapping, [])
    scores = [r["score"] for r in result.get(rows, [])
              if screen["screen_id"] in r["mapped_screens"] or r[identifier] in mapped]
    if scores:
        return mean(scores)
    if mapped:
        return result["dimension_score"]
    return None


def compute_round_score(manifest, enabled_panels, p1_slices=None, p2_traced=None,
                        p3=None, p4=None, p5=None, calibration=None, prev_scorecard=None,
                        history_avgs=None, stop_gate=None, diff_report=None):
    """p2_traced accepts the phase-1 and phase-2 envelopes for each slice."""
    panels = list(normalize_weights(enabled_panels))
    gate = dict({"mode": "average", "threshold": 9.50}, **(stop_gate or {}))
    if gate["mode"] not in ("average", "per_screen") or not 0 <= gate["threshold"] <= 10:
        raise ValueError("Invalid stop gate")
    screens = _index(manifest["screens"], "screen_id")
    if not screens:
        raise ValueError("No screens to score")
    visual = _index((s for batch in p1_slices or [] for s in batch["screens"]), "screen_id")
    adjustments = _index((calibration or {}).get("adjustments", []), "screen_id")
    micro = _index((v for batch in p2_traced or [] for v in batch.get("screen_verdicts", [])), "screen_id")
    issues = []
    blocker_reasons = []
    blocked_screens = set()
    if "P2" in panels:
        blocked_screens = {sid for sid, verdict in micro.items() if verdict.get("status") == "blocked"}
        blocker_reasons.extend("P2 blocked: " + sid for sid in sorted(blocked_screens))
        issues.extend(dict(i, panel="P2") for batch in p2_traced or [] for i in batch.get("traced_defects", []))
    probes = {"P3": p3, "P4": p4, "P5": p5}
    for panel, result in probes.items():
        if panel in panels:
            if result is None:
                raise ValueError("Missing " + panel + " evidence")
            _, entries, identifier = PROBES[panel]
            for entry in result.get(entries, []):
                if entry.get("status") == "BLOCKER":
                    blocker_reasons.append("%s BLOCKER: %s" % (panel, entry[identifier]))
            issues.extend(dict(i, panel=panel) for i in result.get("issues", []))
    if "P1" in panels:
        for sid, verdict in visual.items():
            for flaw in verdict.get("flaws", []):
                # The blind panel can cite a defect already attributed by a tracer.
                if any(sid in i["screen_ids"] and i["summary"] == flaw["detail"]
                       and i["severity"] == flaw["severity"] for i in issues):
                    continue
                issues.append(dict(flaw, origin="product", panel="P1", screen_ids=[sid],
                                   summary=flaw["detail"]))
    fixture = [i for i in issues if i["origin"] == "fixture"]
    product = [i for i in issues if i["origin"] == "product"]
    unattributed = [i for i in issues if i["origin"] == "unknown"]
    false_positives = [i for i in issues if i["origin"] == "false_positive"]
    product_p0 = sum(i["severity"] == "P0" for i in product)
    fixture_p0 = sum(i["severity"] == "P0" for i in fixture)
    unknown_p0 = sum(i["severity"] == "P0" for i in unattributed)
    rows = []
    if diff_report and diff_report.get("removed_screens"):
        blocker_reasons.append("Removed screens: " + ", ".join(diff_report["removed_screens"]))
    for sid, screen in screens.items():
        sanity = screen.get("sanity", {})
        if sanity.get("state_ready") is False:
            blocker_reasons.append(sid + ": state_ready is false")
        if sanity.get("capture_error"):
            blocker_reasons.append(sid + ": capture_error: " + str(sanity["capture_error"]))
        scores = {}
        if "P1" in panels:
            if sid not in visual:
                raise ValueError("Missing visual verdict for " + sid)
            value = mean(visual[sid][d] for d in DIMENSIONS)
            delta = adjustments.get(sid, {}).get("delta", 0)
            ceiling = 8.60 if visual[sid]["cap_triggered"] else 10
            scores["P1"] = min(ceiling, max(0, value + max(-1.5, min(1.5, delta))))
        if "P2" in panels:
            if sid not in micro:
                raise ValueError("Missing micro verdict for " + sid)
            scores["P2"] = micro[sid]["micro_score"]
        for panel in PROBES:
            if panel in panels:
                value = _probe_score(panel, probes[panel], screen)
                if value is not None:
                    scores[panel] = value
        if not scores:
            raise ValueError("No enabled evidence mapped to " + sid)
        weights = normalize_weights(scores, screen.get("profile", "A"))
        composite = sum(scores[p] * w for p, w in weights.items())
        relevant = [i for i in product if sid in i["screen_ids"]]
        p0 = sum(i["severity"] == "P0" for i in relevant)
        p1 = sum(i["severity"] == "P1" for i in relevant)
        ceiling = 7.90 if p0 or sid in blocked_screens else 8.70 if p1 >= 2 else 9.20 if p1 else 10
        rows.append(dict(screen, panel_scores=scores, weights=weights,
                         composite=round(min(composite, ceiling), 4), product_p0=p0, product_p1=p1,
                         fixture_blockers=sum(i["severity"] in ("P0", "P1") and sid in i["screen_ids"] for i in fixture),
                         unknown_blockers=sum(i["severity"] in ("P0", "P1") and sid in i["screen_ids"] for i in unattributed)))
    values = [r["composite"] for r in rows]
    avg = round(min(mean(values), 8.49 if product_p0 or blocked_screens else 10), 4)
    def grouped(key):
        groups = defaultdict(list)
        for row in rows:
            groups[row[key]].append(row["composite"])
        return {name: round(mean(items), 4) for name, items in sorted(groups.items())}

    themes = grouped("theme")
    parity = round(themes["dark"] - themes["light"], 4) if {"dark", "light"} <= themes.keys() else None
    passes = sum(v >= gate["threshold"] for v in values)
    met = avg >= gate["threshold"] if gate["mode"] == "average" else passes == len(rows)
    recent = list(history_avgs or []) + [avg]
    plateau = len(recent) >= 3 and all(round(b - a, 8) < 0.05 for a, b in zip(recent[-3:-1], recent[-2:]))
    return {"enabled_panels": panels, "screens": rows, "global_average": avg,
            "median": round(median(values), 4), "pass_count": passes, "per_shell": grouped("shell"),
            "per_theme": themes, "parity_delta": parity, "parity_warning": parity is not None and abs(parity) > .30,
            "product_issues": product, "fixture_issues": fixture, "product_p0": product_p0, "fixture_p0": fixture_p0,
            "unattributed_issues": unattributed, "unknown_p0": unknown_p0,
            "false_positive_issues": false_positives, "false_positive_count": len(false_positives),
            "stop_gate": gate, "blocker_reasons": blocker_reasons,
            "stop_gate_passed": bool(met and not (product_p0 or fixture_p0 or unknown_p0 or blocker_reasons)),
            "plateau_triggered": plateau, "delta": round(avg - prev_scorecard["global_average"], 4) if prev_scorecard else None}


def _path(value):
    return posixpath.normpath(value.replace("\\", "/"))


def shared_file(path, patterns):
    name = _path(path)
    return any(fnmatch.fnmatchcase(name, pattern) or
               fnmatch.fnmatchcase("/" + name, pattern) for pattern in patterns)


def compute_pruning_plan(scorecard, changed_files, diff_report=None, shared_globs=None, threshold=9.50):
    changes = {_path(p) for p in changed_files}
    globs = SHARED_GLOBS if shared_globs is None else shared_globs
    shared = any(shared_file(p, globs) for p in changes)
    diff = diff_report or {}
    touched = set(diff.get("unexpected_regressions", [])) | set(diff.get("added_screens", []))
    touched.update(diff.get("expected_changed", []))
    eligible, pruned = defaultdict(list), []
    issues = [i for key in ("product_issues", "fixture_issues", "unattributed_issues") for i in scorecard.get(key, [])]
    blocked_panels = {i["panel"] for i in issues if i["severity"] in ("P0", "P1")}
    for issue in issues:
        if _path(re.sub(r":\d+(?:-\d+)?$", "", issue.get("file_line", ""))) in changes:
            touched.update(issue["screen_ids"])
    for row in scorecard["screens"]:
        sid = row["screen_id"]
        paths = {_path(path) for path in row.get("source_paths", [])}
        sanity = row.get("sanity", {})
        clean = not (shared or sid in touched or (changes and not paths) or paths & changes or row.get("directly_touched")
                     or sanity.get("state_ready") is False or sanity.get("capture_error")
                     or row["product_p0"] or row["product_p1"] or row.get("fixture_blockers") or row.get("unknown_blockers"))
        if clean and row["composite"] >= threshold:
            pruned.append(sid)
        for panel, value in row["panel_scores"].items():
            eligible[panel].append(clean and value >= threshold)
    return {"shared_layer_touched": shared, "pruned_screens": pruned,
            "pruned_panels": sorted(p for p, checks in eligible.items() if checks and p not in blocked_panels and all(checks)),
            "retained_screens": [r["screen_id"] for r in scorecard["screens"] if r["screen_id"] not in pruned]}
