"""Render auditable Markdown reports and portable Antigravity image carousels."""

import hashlib
import json
import os
import shutil
import tempfile
from pathlib import Path

from . import child_path
from .pixel_diff import diff_png_pair
from .scoring import normalize_weights


RUBRICS = {
    "P1": ["visual/craft-floor.md", "visual/polish.md", "visual/interface-review.md"],
    "P2": ["micro/web-design-guidelines.md", "micro/break-ui.md"],
    "P3": ["lifecycle/accessibility-engineering.md", "lifecycle/state-machine.md",
           "lifecycle/better-accessibility/overview.md"],
    "P4": ["motion/review-animations.md", "motion/animation-performance.md"],
    "P5": ["usability/critique-rubric.md"],
}


def copy_images(image_paths, dest):
    dest = Path(dest).resolve()
    dest.mkdir(parents=True, exist_ok=True)
    result, used = {}, {}
    sources = {p: Path(p).resolve(strict=True) for p in image_paths}
    # Reserve inputs already in the destination before assigning potentially
    # colliding basenames to external images.
    used.update((p.name.casefold(), p) for p in sources.values() if p.parent == dest)
    for original, source in sources.items():
        if source.suffix.lower() != ".png":
            raise ValueError("Expected PNG: " + str(source))
        target = dest / source.name
        if target.name.casefold() in used and used[target.name.casefold()] != source:
            digest = hashlib.sha256(str(source).encode()).hexdigest()
            target = dest / (digest + "-" + source.name)
            while target.name.casefold() in used and used[target.name.casefold()] != source:
                target = dest / ("copy-" + target.name)
        used[target.name.casefold()] = source
        if target.is_symlink() and dest not in target.resolve().parents:
            raise ValueError("Image target links outside destination: " + str(target))
        if source != target:
            with tempfile.NamedTemporaryFile(dir=dest, delete=False) as stream:
                temporary = Path(stream.name)
            try:
                shutil.copyfile(source, temporary)
                os.replace(temporary, target)
            finally:
                if temporary.exists():
                    temporary.unlink()
        result[original] = target.as_posix()
    return result


def stage_images_to_artifact(image_paths, artifact_dir, round_label):
    dest = child_path(child_path(artifact_dir, "frontbuild-shots"), round_label)
    return copy_images(image_paths, dest)


def collect_rubric_inventory(skill_root, enabled_panels):
    result = {}
    for panel in enabled_panels:
        result[panel] = []
        for relative in RUBRICS[panel]:
            path = (Path(skill_root) / "rubrics" / relative).resolve()
            result[panel].append({"path": path.as_posix(), "line_count": len(path.read_text(encoding="utf-8").splitlines())})
    return result


def _cell(value):
    if value is None:
        return "—"
    if isinstance(value, (dict, list)):
        value = json.dumps(value, ensure_ascii=False)
    return str(value).replace("|", r"\|").replace("\n", " ")


def _table(headers, rows):
    def line(cells):
        return "| " + " | ".join(map(_cell, cells)) + " |"
    return "\n".join([line(headers), line(["---"] * len(headers))] + [line(row) for row in rows])


def _carousel(cards, paths):
    if not cards:
        return "无对应证据"
    slides = []
    for title, path in cards:
        label = _cell(title).replace("]", r"\]")
        url = paths[path].replace("<", "%3C").replace(">", "%3E")
        slides.append("![%s](<%s>)" % (label, url))
    return "```carousel\n" + "\n<!-- slide -->\n".join(slides) + "\n```"


def _paths(images, artifact_dir, label):
    if artifact_dir:
        return stage_images_to_artifact(images, artifact_dir, label)
    return {p: Path(p).resolve(strict=True).as_posix() for p in images}


def generate_round_report(scorecard, manifest, contract, skill_root, artifact_dir=None,
                          diff_report=None, pruning_plan=None, history=None):
    panels = scorecard["enabled_panels"]
    rows = sorted(scorecard["screens"], key=lambda r: (-r["composite"], r["screen_id"]))
    evidence = {s["screen_id"]: s["path"] for s in manifest["screens"]}
    history = history or []
    n = int(contract.get("round_index", len(history) + 1))
    charts = [(k, p) for k in ("filmstrips", "flow_shots") for p in manifest.get(k, [])]
    paths = _paths(list(evidence.values()) + [p for _, p in charts], artifact_dir, "r%d" % n)
    inventory = collect_rubric_inventory(skill_root, panels)
    gate = scorecard["stop_gate"]
    sections = ["## 一、评审参考基准（Reference）",
                "R%d / %s · %s · %s ≥ %.2f" % (n, contract.get("max_rounds", "∞"),
                ", ".join(panels), gate["mode"], gate["threshold"]),
                _table(["契约", "约定"], contract.items()),
                "风格锚点 · " + str(contract.get("style_anchor_summary", "未提供摘要")),
                _table(["Panel", "Rubric file", "Lines"],
                       ((p, x["path"], x["line_count"]) for p, files in inventory.items() for x in files)),
                "评分区间 · 9.5+ 商用品质 / 8.8–9.4 局部待修 / ≤8.6 结构性缺陷",
                _table(["Profile", "归一化权重"], ((p, normalize_weights(panels, p)) for p in ("A", "B"))),
                "## 二、本轮量化评分与实机对照（Scoring + Real Evidence）",
                _table(["均分", "中位数", "达标屏", "产品 P0", "夹具 P0", "待归属 P0", "Δ", "停线"],
                       [[scorecard["global_average"], scorecard["median"], "%d/%d" % (scorecard["pass_count"], len(rows)),
                         scorecard["product_p0"], scorecard["fixture_p0"], scorecard.get("unknown_p0", 0), scorecard["delta"], scorecard["stop_gate_passed"]]]),
                _table(["维度", "组别", "结果"], [("Shell", k, v) for k, v in scorecard["per_shell"].items()] +
                       [("Theme", k, v) for k, v in scorecard["per_theme"].items()] +
                       [("Dark − Light", "Δ", scorecard["parity_delta"]), ("Parity", "偏差告警", scorecard["parity_warning"])])]
    diff = diff_report or {}
    modified = {sid for sid, result in diff.get("screens", {}).items() if result["changed_ratio"] > 0}
    viewports = {}
    for r in rows:
        viewports.setdefault(r["domain"], set()).add(r["viewport"])
    groups = [("Top Benchmarks", [r for r in rows if r["composite"] >= 9.5][:3]),
              ("Near-Pass", [r for r in rows if 8.8 <= r["composite"] < 9.5][:3]),
              ("Key Modified & Multi-Viewport", [r for r in rows if r["screen_id"] in modified or len(viewports[r["domain"]]) > 1]),
              ("Lowest & P0 Evidence", [r for r in rows if r in rows[-3:] or r["product_p0"] or r["fixture_blockers"] or r.get("unknown_blockers")])]
    for name, group in groups:
        sections.extend(["### " + name, _carousel([("%s · %.2f" % (r["screen_id"], r["composite"]),
                                                    evidence[r["screen_id"]]) for r in group], paths)])
    for key, title in (("filmstrips", "P4 Filmstrips"), ("flow_shots", "P5 Flow shots")):
        cards = [(Path(p).stem, p) for k, p in charts if k == key]
        if cards:
            sections.extend(["### " + title, _carousel(cards, paths)])
    sections.extend([_table(["Screen", "Shell", "Theme", "Viewport"] + panels + ["Weights", "Composite", "P0", "P1"],
                            ([r["screen_id"], r["shell"], r["theme"], r["viewport"]] +
                             [r["panel_scores"].get(p) for p in panels] + [r["weights"], r["composite"], r["product_p0"], r["product_p1"]] for r in rows)),
                     "## 三、下一轮可执行迭代路径（Iteration Path）"])
    trend = ["R%d %.2f" % (h.get("round_index", i), h["global_average"]) for i, h in enumerate(history, 1)]
    sections.append(" → ".join(trend + ["R%d %.2f" % (n, scorecard["global_average"])]))
    for severity in ("P0", "P1", "P2"):
        items = []
        for kind, label in (("product_issues", "Product"), ("fixture_issues", "Fixture"), ("unattributed_issues", "Unknown")):
            for i in scorecard.get(kind, []):
                if i["severity"] == severity:
                    items.append(("[%s]" % label, ", ".join(i["screen_ids"]), i["summary"],
                                  i.get("file_line") or "待追踪", i.get("fix_hint") or "复核该区域"))
        sections.extend(["### " + severity, _table(["归属", "屏幕", "问题", "file:line", "行动"], items) if items else "无"])
    dismissed = scorecard.get("false_positive_issues") or []
    if dismissed:
        sections.extend([
            "### Dismissed False Positives（已核实误判 · 不计入扣分与停线）",
            _table(
                ["原级别", "屏幕", "原误判描述", "源码依据 (file:line)", "撤回说明"],
                [(i["severity"], ", ".join(i["screen_ids"]), i["summary"],
                  i.get("file_line") or "—", i.get("fix_hint") or "—") for i in dismissed],
            ),
        ])
    sections.append(_table(["Smart pruning / 像素差异", "结果"], list((pruning_plan or {}).items()) +
                           [(k, v) for k, v in diff.items() if k != "screens"]))
    if scorecard["plateau_triggered"]:
        sections.append("**平台期告警（Plateau）** 连续两轮增幅低于 0.05，请复核后续范围。")
    sections.append("请抽检实机证据，选择通过（Check）、退回（Reject）或指定屏幕定点复拍（Spot-Verify）。")
    return "\n\n".join(sections) + "\n"


def generate_spot_verify_report(pairs, artifact_dir=None, title="Spot-Verify 定点复拍对比证据"):
    images = [p[k] for p in pairs for k in ("before", "after")]
    paths = _paths(images, artifact_dir, "spot-verify")
    parts = ["# " + title]
    for p in pairs:
        result = p.get("diff") or diff_png_pair(p["before"], p["after"])
        parts.extend(["### %s · 像素变化 %.4f%%" % (p["screen_id"], result["changed_ratio"] * 100),
                      _carousel([("Before", p["before"]), ("After", p["after"])], paths)])
    return "\n\n".join(parts) + "\n"
