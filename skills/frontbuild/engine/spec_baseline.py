"""Manage the project profile, protected worktree and living evidence baseline."""

import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
from contextlib import contextmanager
from datetime import date, datetime, timezone
from pathlib import Path

from . import child_path, copy_probe_reports, load_manifest, read_json, write_json, write_text
from .anchor_lint import lint_style_anchor
from .pixel_diff import decode_png
from .scoring import SHARED_GLOBS


def _home(root):
    return child_path(root, ".frontbuild")


def _git(root, *args, check=True):
    try:
        return subprocess.run(["git", "-C", str(root), *args], stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, check=check)
    except FileNotFoundError:
        raise
    except subprocess.CalledProcessError as exc:
        raise RuntimeError("git %s failed: %s" % (args[0], os.fsdecode(exc.stderr).strip())) from exc
    except OSError as exc:
        raise RuntimeError("Could not execute git %s: %s" % (args[0], exc)) from exc


def capture_dirty_snapshot(project_root):
    """Each string records path, porcelain status, index entry and worktree digest."""
    root = Path(project_root).resolve()
    try:
        repo = _git(root, "rev-parse", "--show-toplevel", check=False)
    except FileNotFoundError:
        return []
    if repo.returncode:
        if b"not a git repository" in repo.stderr.lower():
            return []
        raise RuntimeError("git rev-parse failed (%d): %s" % (repo.returncode, os.fsdecode(repo.stderr).strip()))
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


def capture_workspace_snapshot(project_root):
    """Return Git dirty entries when in Git, or full workspace hashes in non-Git dirs."""
    root = Path(project_root).resolve()
    try:
        repo = _git(root, "rev-parse", "--show-toplevel", check=False)
    except FileNotFoundError:
        return _workspace_snapshot(root)
    if repo.returncode:
        if b"not a git repository" in repo.stderr.lower():
            return _workspace_snapshot(root)
        raise RuntimeError("git rev-parse failed (%d): %s" % (repo.returncode, os.fsdecode(repo.stderr).strip()))
    return capture_dirty_snapshot(root)


def _workspace_snapshot(root):
    excluded = {".git", ".frontbuild", "node_modules", "dist", "build", ".next", ".nuxt", "__pycache__"}
    entries = []

    def fail(error):
        raise error

    for folder, dirs, files in os.walk(root, onerror=fail):
        parent = Path(folder)
        dirs[:] = [name for name in dirs if name not in excluded]
        for name in dirs[:]:
            if (parent / name).is_symlink():
                dirs.remove(name)
                files.append(name)
        for name in files:
            if name in excluded:
                continue
            path = parent / name
            if path.is_symlink():
                data = os.fsencode(os.readlink(path))
            else:
                data = path.read_bytes()
            entries.append(json.dumps([path.relative_to(root).as_posix(), "??", None,
                                       hashlib.sha256(data).hexdigest()]))
    return sorted(entries)


def _snapshot_map(snapshot):
    result = {}
    for entry in snapshot:
        name, status, index, digest = json.loads(entry)
        result[os.path.normcase(name)] = (name, status, index, digest)
    return result


def verify_dirty_protection(project_root, baseline_dirty, owned_files=None, current_snapshot=None):
    baseline = _snapshot_map(baseline_dirty)
    snapshot = capture_dirty_snapshot(project_root) if current_snapshot is None else current_snapshot
    current = _snapshot_map(snapshot)
    modified = sorted(v[0] for key, v in baseline.items() if current.get(key) != v)
    owned = {os.path.normcase(Path(f).as_posix()) for f in owned_files or []}
    leaked = sorted(current[k][0] for k in current.keys() - baseline.keys() - owned) if owned_files is not None else []
    return {"ok": not modified and not leaked, "modified_baseline": modified, "outside_owned": leaked}


_SPA_ROUTER_DEPS = (
    "react-router", "react-router-dom", "vue-router", "next", "nuxt",
    "@sveltejs/kit", "@tanstack/react-router", "@remix-run/react",
)


def _walk_limited(root, max_depth=3, skip_dirs=None):
    skip = skip_dirs or {"node_modules", ".git", "dist", "build", ".next", ".nuxt", ".frontbuild", "__pycache__"}
    root_depth = len(root.parts)
    for current, dirs, files in os.walk(root):
        cur_path = Path(current)
        depth = len(cur_path.parts) - root_depth
        dirs[:] = [d for d in sorted(dirs) if d not in skip and not d.startswith(".cache")]
        if depth >= max_depth:
            dirs[:] = []
        yield cur_path, dirs, sorted(files)


def detect_project_tier(project_root):
    """Inspect target repository to recommend Tier 0 / Tier 1 / Tier 2 fixture strategy."""
    root = Path(project_root).resolve()
    pkg_path = root / "package.json"
    pkg = {}
    if pkg_path.is_file():
        try:
            pkg = read_json(pkg_path)
        except (ValueError, OSError):
            pkg = {}
    deps = {}
    for section in ("dependencies", "devDependencies", "peerDependencies"):
        part = pkg.get(section)
        if isinstance(part, dict):
            deps.update(part)
    scripts = pkg.get("scripts") if isinstance(pkg.get("scripts"), dict) else {}

    pw_configs = [p.name for p in root.glob("playwright.config.*") if p.is_file()]
    vitest_configs = [p for p in root.glob("vitest.config.*") if p.is_file()]
    has_playwright_test = "@playwright/test" in deps or bool(pw_configs)
    has_playwright = "playwright" in deps or has_playwright_test
    has_storybook = any(k.startswith("@storybook/") for k in deps) or (root / ".storybook").is_dir()
    vitest_browser_cfg = any(
        "browser" in p.read_text(encoding="utf-8", errors="ignore") for p in vitest_configs
    )
    has_vitest_browser = "@vitest/browser" in deps or ("vitest" in deps and vitest_browser_cfg)
    has_axe_playwright = "@axe-core/playwright" in deps
    has_msw = "msw" in deps or "@msw/playwright" in deps
    has_spa_router = any(dep in deps for dep in _SPA_ROUTER_DEPS)

    existing_capture_scripts = []
    html_entries = 0
    route_files_estimate = 0
    for cur_path, _, files in _walk_limited(root, max_depth=3):
        rel = cur_path.relative_to(root).as_posix()
        for fname in files:
            low = fname.lower()
            if low.endswith(".html") and rel in (".", "public", "src"):
                html_entries += 1
            if re.search(r"(capture|screenshot|visual).*\.(mjs|js|ts)$", low):
                existing_capture_scripts.append((cur_path / fname).relative_to(root).as_posix())
            if any(seg in rel.split("/") for seg in ("pages", "routes", "views", "app")) and low.endswith(
                (".tsx", ".jsx", ".vue", ".svelte", ".html")
            ):
                route_files_estimate += 1

    preview_cmd = None
    for key in ("preview", "dev", "start"):
        if key in scripts:
            preview_cmd = "npm run " + key
            break

    reasons = []
    if has_playwright_test or has_storybook or has_vitest_browser:
        tier = "tier1"
        if has_playwright_test:
            reasons.append("Detected @playwright/test or playwright.config.* (mount native runner)")
        if has_storybook:
            reasons.append("Detected Storybook (.storybook/ or @storybook/*)")
        if has_vitest_browser:
            reasons.append("Detected Vitest Browser Mode")
    elif not pkg_path.is_file() or (route_files_estimate <= 3 and html_entries <= 3 and not has_spa_router):
        tier = "tier0"
        if not pkg_path.is_file():
            reasons.append("No package.json detected (static/prototype project)")
        else:
            reasons.append("Small surface area (<=3 routes/HTML entries and no SPA router)")
    else:
        tier = "tier2"
        reasons.append("Multi-screen SPA without native Playwright Test / Storybook / Vitest Browser runner")

    if existing_capture_scripts:
        reasons.append("Existing capture scripts found: " + ", ".join(existing_capture_scripts[:3]))

    return {
        "project_root": str(root),
        "recommended_tier": tier,
        "reasons": reasons,
        "recommended_concurrency": min(4, max(1, (os.cpu_count() or 4) // 2)),
        "capabilities": {
            "has_package_json": pkg_path.is_file(),
            "has_playwright_test": has_playwright_test,
            "has_playwright": has_playwright,
            "has_storybook": has_storybook,
            "has_vitest_browser": has_vitest_browser,
            "has_axe_playwright": has_axe_playwright,
            "has_msw": has_msw,
            "has_spa_router": has_spa_router,
            "playwright_configs": pw_configs,
            "existing_capture_scripts": existing_capture_scripts,
            "html_entries": html_entries,
            "route_files_estimate": route_files_estimate,
            "preview_cmd": preview_cmd,
        },
    }


def init_project_profile(project_root, fast_gate_cmds, final_gate_cmds, redlines, shared_globs=None,
                         fixture_tier="tier2", fixture_lanes=None):
    profile = {"schema_version": "2.0",
               "fixture_tier": fixture_tier or "tier2",
               "fixture_lanes": fixture_lanes if fixture_lanes is not None else {"parallel": [], "serial": []},
               "fast_gate_cmds": list(fast_gate_cmds), "final_gate_cmds": list(final_gate_cmds),
               "redlines": list(redlines), "shared_globs": SHARED_GLOBS if shared_globs is None else shared_globs,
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
        ("settings", ("settings", "config", "preferences")),
        ("overlays", ("overlay", "dialog", "modal", "drawer", "popover", "picker", "menu")),
    ):
        if any(n in joined for n in needles):
            return domain
    return joined


KNOWN_SHELLS = ("desktop", "mobile", "embedded", "standalone", "web")


def _inferred_manifest(shots, adapter, tier="legacy"):
    screens = []
    for path in sorted(shots):
        words = list(filter(None, re.split(r"[-_]+", re.sub(r"^\d+[-_]", "", path.stem).lower())))
        viewport = next((w for w in words if re.fullmatch(r"\d+x\d+", w)), None)
        if viewport is None:
            png = decode_png(path)
            viewport = "%(width)dx%(height)d" % png
        theme = next((w for w in words if w in ("dark", "light", "system")), "system")
        shell = next((s for s in KNOWN_SHELLS if s in words), "web")
        domain = _canonical_domain([w for w in words if w not in (theme, shell, viewport)])
        profile = "B" if domain in ("settings", "overlays") else "A"
        screens.append({"screen_id": path.stem, "filename": path.name, "path": str(path.resolve()),
                        "shell": shell, "domain": domain, "theme": theme,
                        "viewport": viewport, "profile": profile})
    return {"schema_version": "2.0", "tier": tier, "generated_at": datetime.now(timezone.utc).isoformat(),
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


@contextmanager
def _baseline_lock(home):
    lock = home / ".baseline.lock"
    flags = os.O_CREAT | os.O_EXCL | os.O_RDWR
    directory_fd = None
    if os.name == "nt":
        # The kernel also releases this lock if the process exits abruptly.
        flags |= os.O_TEMPORARY
    else:
        import fcntl
        directory_fd = os.open(home, os.O_RDONLY)
    deadline = time.monotonic() + 5
    try:
        while True:
            try:
                if directory_fd is not None:
                    # Serialize orphan removal and creation. A crashed publisher
                    # releases the directory flock even if its lock file remains.
                    fcntl.flock(directory_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    if lock.is_file() and not lock.is_symlink():
                        lock.unlink()
                fd = os.open(lock, flags, 0o600)
                break
            except (FileExistsError, BlockingIOError, PermissionError) as exc:
                if time.monotonic() >= deadline:
                    raise RuntimeError("Could not acquire baseline lock: " + str(lock)) from exc
                time.sleep(0.05)
        try:
            os.write(fd, b"frontbuild")
            yield
        finally:
            os.close(fd)
            if directory_fd is not None:
                lock.unlink()
    finally:
        if directory_fd is not None:
            os.close(directory_fd)


def _publish_baseline(home, populate):
    """Assemble and validate a replacement before moving the current baseline."""
    home = Path(home).resolve()
    home.mkdir(parents=True, exist_ok=True)
    with _baseline_lock(home):
        baseline = child_path(home, "baseline")
        old = child_path(home, "old")
        if not baseline.exists():
            if old.exists():
                old.rename(baseline)
            else:
                # Earlier publishers put the backup in a TemporaryDirectory.
                for backup in sorted(home.glob("tmp*/old")):
                    if backup.is_dir() and backup.resolve() == backup:
                        backup.rename(baseline)
                        break
        if old.exists():
            shutil.rmtree(old)
        with tempfile.TemporaryDirectory(dir=home) as temp:
            stage = Path(temp) / "new"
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
            if old.exists():
                shutil.rmtree(old)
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
