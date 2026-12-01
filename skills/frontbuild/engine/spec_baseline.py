"""Manage the project profile, protected worktree and living evidence baseline."""

import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
from datetime import date, datetime, timezone
from pathlib import Path

from . import child_path, copy_probe_reports, load_manifest, write_json, write_text
from .anchor_lint import lint_style_anchor
from .pixel_diff import decode_png
from .scoring import SHARED_GLOBS


def _home(root):
    return child_path(root, ".frontbuild")


def _git(root, *args, check=True):
    return subprocess.run(["git", "-C", str(root), *args], stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, check=check)


def capture_dirty_snapshot(project_root):
    """Each string records path, porcelain status, index entry and worktree digest."""
    root = Path(project_root).resolve()
    try:
        repo = _git(root, "rev-parse", "--show-toplevel", check=False)
    except FileNotFoundError:
        return []
    if repo.returncode:
        return []
    top = Path(os.fsdecode(repo.stdout.rstrip(b"\r\n"))).resolve()
    entries = _git(root, "status", "--porcelain=v1", "-z", "--no-renames",
                   "--untracked-files=all", "--", ".").stdout
    index = _git(top, "ls-files", "--stage", "-z", "--", str(root)).stdout
    staged = {}
    for entry in index.split(b"\0"):
        if entry:
            metadata, filename = entry.split(b"\t", 1)
            staged.setdefault(filename, []).append(metadata.decode("ascii"))
    result = []
    for entry in entries.split(b"\0"):
        if not entry:
            continue
        path = top / os.fsdecode(entry[3:])
        relative = path.relative_to(root)
        if relative.parts[0] == ".frontbuild":
            continue
        if path.is_symlink():
            digest = "link:" + os.readlink(path)
        elif path.is_file():
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
        else:
            digest = None
        result.append(json.dumps([relative.as_posix(), entry[:2].decode("ascii"),
                                  staged.get(entry[3:]), digest], ensure_ascii=True))
    return sorted(result)


def _snapshot_map(snapshot):
    result = {}
    for entry in snapshot:
        name, status, index, digest = json.loads(entry)
        result[os.path.normcase(name)] = (name, status, index, digest)
    return result


def verify_dirty_protection(project_root, baseline_dirty, owned_files=None):
    baseline = _snapshot_map(baseline_dirty)
    current = _snapshot_map(capture_dirty_snapshot(project_root))
    modified = sorted(v[0] for key, v in baseline.items() if current.get(key) != v)
    owned = {os.path.normcase(Path(f).as_posix()) for f in owned_files or []}
    leaked = sorted(current[k][0] for k in current.keys() - baseline.keys() - owned) if owned_files is not None else []
    return {"ok": not modified and not leaked, "modified_baseline": modified, "outside_owned": leaked}


def init_project_profile(project_root, fast_gate_cmds, final_gate_cmds, redlines, shared_globs=None, fixtures=None):
    profile = {"fast_gate_cmds": list(fast_gate_cmds), "final_gate_cmds": list(final_gate_cmds),
               "redlines": list(redlines), "shared_globs": SHARED_GLOBS if shared_globs is None else shared_globs,
               "fixtures": fixtures if fixtures is not None else {},
               "dirty_baseline_snapshot": capture_dirty_snapshot(project_root)}
    write_json(_home(project_root) / "project_profile.json", profile)
    return profile


def create_change(project_root, change_id, proposal_md, spec_delta_md, tasks_md):
    changes = child_path(_home(project_root), "changes")
    target = child_path(changes, change_id)
    target.mkdir(parents=True)
    for name, body in (("proposal.md", proposal_md), ("spec-delta.md", spec_delta_md), ("tasks.md", tasks_md)):
        write_text(target / name, body)
    return target


def _canonical_domain(words):
    joined = "-".join(words)
    if not joined:
        return "general"
    for domain, needles in (
        ("director", ("director", "composition")),
        ("settings", ("settings", "config")),
        ("overlays", ("overlay", "dialog", "modal", "picker", "menu")),
        ("assets", ("assets", "asset", "hub-detail")),
        ("skills", ("skills", "workshop")),
        ("voice", ("voice",)),
        ("canvas", ("canvas", "global")),
    ):
        if any(n in joined for n in needles):
            return domain
    return joined


def _inferred_manifest(shots, adapter):
    screens = []
    for path in sorted(shots):
        words = re.sub(r"^\d+[-_]", "", path.stem).lower().split("-")
        size = re.fullmatch(r"\d+x\d+", words[-1])
        if size:
            viewport = words.pop()
        else:
            png = decode_png(path)
            viewport = "%(width)dx%(height)d" % png
        theme = next((w for w in words if w in ("dark", "light", "system")), "system")
        words = [w for w in words if w != theme]
        shell = words.pop(0) if len(words) > 1 else "web"
        domain = _canonical_domain(words)
        profile = "B" if domain in ("settings", "overlays") else "A"
        screens.append({"screen_id": path.stem, "filename": path.name, "path": str(path.resolve()),
                        "shell": shell, "domain": domain, "theme": theme,
                        "viewport": viewport, "profile": profile})
    return {"schema_version": "1.0", "generated_at": datetime.now(timezone.utc).isoformat(),
            "adapter": adapter, "screens": screens}


def _store_evidence(stage, manifest):
    from .report_gen import copy_images

    dest = stage / "shots"
    if dest.exists():
        shutil.rmtree(dest)
    images = [s["path"] for s in manifest["screens"]]
    for key in ("filmstrips", "flow_shots"):
        images.extend(manifest.get(key, []))
    mapped = copy_images(images, dest)
    for screen in manifest["screens"]:
        screen["path"] = Path(mapped[screen["path"]]).relative_to(stage).as_posix()
        screen["filename"] = Path(screen["path"]).name
    for key in ("filmstrips", "flow_shots"):
        if key in manifest:
            manifest[key] = [Path(mapped[p]).relative_to(stage).as_posix() for p in manifest[key]]
    copy_probe_reports(manifest, stage, mapped, relative=True)
    for name in ("manifest.json", "evidence_manifest.json"):
        write_json(stage / name, manifest)
    load_manifest(stage / "evidence_manifest.json")


def _publish_baseline(home, populate):
    """Assemble and validate a replacement before moving the current baseline."""
    home.mkdir(parents=True, exist_ok=True)
    baseline = child_path(home, "baseline")
    with tempfile.TemporaryDirectory(dir=home) as temp:
        stage = Path(temp) / "new"
        old = Path(temp) / "old"
        if baseline.exists():
            shutil.copytree(baseline, stage)
        else:
            stage.mkdir()
        populate(stage)
        if baseline.exists():
            baseline.rename(old)
        try:
            stage.rename(baseline)
        except OSError:
            if old.exists():
                old.rename(baseline)
            raise
    return baseline


def archive_change_to_baseline(project_root, change_id, final_round_dir, remaining_roadmap_md="", artifact_dir=None):
    home = _home(project_root)
    change = child_path(child_path(home, "changes"), change_id)
    rounds = child_path(change, "rounds")
    final = Path(final_round_dir).resolve()
    label = re.fullmatch(r"r([1-9]\d*)", final.name, re.I)
    if final.parent != rounds or not label or not final.is_dir():
        raise ValueError("Final evidence must be a numbered round in this change")
    number = int(label.group(1))
    source = final / "evidence_manifest.json"
    manifest = load_manifest(source) if source.exists() else _inferred_manifest(final.rglob("*.png"), "archive")
    if not manifest["screens"]:
        raise ValueError("No final screenshots")
    delta = (change / "spec-delta.md").read_text(encoding="utf-8-sig").strip()

    def populate(stage):
        spec = stage / "spec.md"
        prior = spec.read_text(encoding="utf-8") if spec.exists() else ""
        header = "## %s · %s" % (date.today().isoformat(), change_id)
        if not re.search(r"^## \d{4}-\d\d-\d\d · " + re.escape(change_id) + r"$", prior, re.M):
            write_text(spec, (prior.rstrip() + "\n\n" + header + "\n\n" + delta).strip() + "\n")
        write_text(stage / "remaining_roadmap.md", remaining_roadmap_md)
        _store_evidence(stage, manifest)

    baseline = _publish_baseline(home, populate)
    roots = [rounds]
    if artifact_dir:
        roots.append(child_path(artifact_dir, "frontbuild-shots"))
    removed = []
    for root in roots:
        for folder in sorted(root.iterdir()) if root.is_dir() else []:
            match = re.fullmatch(r"r([1-9]\d*)", folder.name, re.I)
            if match and int(match.group(1)) < number and folder.is_dir():
                shutil.rmtree(child_path(root, folder.name))
                removed.append(str(folder))
    return {"baseline_dir": str(baseline), "manifest": manifest, "removed_rounds": removed}


def import_legacy_baseline(project_root, style_anchor_path, baseline_doc_path=None, roadmap_doc_path=None,
                           shots_dir=None, redlines=None, fast_gate_cmds=None, final_gate_cmds=None):
    text = Path(style_anchor_path).read_text(encoding="utf-8-sig")
    lint = lint_style_anchor(text, str(style_anchor_path))
    if not lint["ok"]:
        raise ValueError("Invalid legacy style anchor: " + ", ".join(lint["errors"]))
    manifest = _inferred_manifest(Path(shots_dir).rglob("*.png") if shots_dir else [], "legacy")
    def populate(stage):
        write_text(stage / "style_anchor.md", text)
        for source, name in ((baseline_doc_path, "spec.md"), (roadmap_doc_path, "remaining_roadmap.md")):
            if source:
                shutil.copyfile(source, stage / name)
        _store_evidence(stage, manifest)

    baseline = _publish_baseline(_home(project_root), populate)
    profile = init_project_profile(project_root, fast_gate_cmds or [], final_gate_cmds or [], redlines or [])
    return {"baseline_dir": str(baseline), "manifest": manifest, "anchor_lint": lint, "profile": profile}
