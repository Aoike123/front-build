"""Zero-dependency regression verification suite for Front Build (Python 3.8+ stdlib + Node ESM)."""

import ast
import hashlib
import json
import os
import pathlib
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import textwrap
import zipfile
import zlib
from unittest.mock import patch

ROOT = pathlib.Path(__file__).resolve().parent.parent
SKILL_ROOT = ROOT / "skills" / "frontbuild"
sys.path.insert(0, str(SKILL_ROOT))

from engine import load_manifest, write_json
from engine.pixel_diff import check_png_sanity, diff_png_pair
from engine.scoring import compute_pruning_plan, compute_round_score
from engine.spec_baseline import (
    _inferred_manifest,
    _publish_baseline,
    capture_dirty_snapshot,
    capture_workspace_snapshot,
    init_project_profile,
    verify_dirty_protection,
)
from workflows import audit_round, fix_wave, spot_verify


def _run_coro(coro):
    """Drive a coroutine whose awaited futures resolve synchronously (zero loopback sockets)."""
    try:
        coro.send(None)
    except StopIteration as stop:
        return stop.value
    raise RuntimeError("Coroutine suspended unexpectedly in synchronous test driver")


def _make_png(width, height, rgb_bytes):
    """Build a minimal valid 8-bit RGB PNG from width*height*3 bytes."""
    def chunk(tag, payload):
        return (
            struct.pack(">I", len(payload))
            + tag
            + payload
            + struct.pack(">I", zlib.crc32(tag + payload) & 0xFFFFFFFF)
        )

    raw = bytearray()
    stride = width * 3
    for y in range(height):
        raw.append(0)
        raw.extend(rgb_bytes[y * stride : (y + 1) * stride])
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(bytes(raw)))
        + chunk(b"IEND", b"")
    )


def _sample_png_bytes(seed=0):
    pixels = bytearray()
    for i in range(4 * 4):
        pixels.extend(((i * 37 + seed) % 256, (i * 73 + seed * 3) % 256, (i * 19 + 40) % 256))
    return _make_png(4, 4, bytes(pixels))


def _truncated_ihdr_png():
    ihdr = struct.pack(">IIBBBBB", 4, 4, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + struct.pack(">I4s", 13, b"IHDR") + ihdr + struct.pack(">I", zlib.crc32(b"IHDR" + ihdr))


def _expect_raises(exc_type, fn, *args, **kwargs):
    try:
        fn(*args, **kwargs)
    except exc_type as exc:
        return exc
    raise AssertionError(f"Expected {exc_type.__name__} from {fn}")


def test_python_ast_and_cli():
    skills = list(ROOT.rglob("SKILL.md"))
    assert len(skills) == 1 and skills[0] == SKILL_ROOT / "SKILL.md", f"Expected single SKILL.md, got {skills}"

    for py_file in sorted(SKILL_ROOT.rglob("*.py")):
        flags = ast.PyCF_ALLOW_TOP_LEVEL_AWAIT if py_file.parent.name == "workflows" and py_file.name != "__init__.py" else 0
        compile(py_file.read_text(encoding="utf-8-sig"), str(py_file), "exec", flags=flags)

    subprocess.check_call([sys.executable, str(SKILL_ROOT / "engine" / "cli.py"), "--help"], stdout=subprocess.DEVNULL)
    lint_out = subprocess.check_output(
        [sys.executable, str(SKILL_ROOT / "engine" / "cli.py"), "anchor-lint",
         str(SKILL_ROOT / "templates" / "style_anchor.template.md")],
        text=True,
    )
    assert json.loads(lint_out)["ok"] is True


def test_pixel_diff():
    with tempfile.TemporaryDirectory() as tmp:
        d = pathlib.Path(tmp)
        bad1, bad2 = d / "bad1.png", d / "bad2.png"
        bad1.write_bytes(_truncated_ihdr_png())
        bad2.write_bytes(_truncated_ihdr_png())
        _expect_raises(ValueError, diff_png_pair, bad1, bad2)

        ok1, ok2 = d / "ok1.png", d / "ok2.png"
        ok1.write_bytes(_sample_png_bytes(1))
        ok2.write_bytes(_sample_png_bytes(1))
        res = diff_png_pair(ok1, ok2)
        assert res["same_dimensions"] is True and res["changed_ratio"] == 0.0

        ok3 = d / "ok3.png"
        ok3.write_bytes(_sample_png_bytes(2))
        sanity = check_png_sanity([ok1, ok3])
        assert sanity["ok"] is True
        bad_sanity = check_png_sanity([bad1])
        assert bad_sanity["ok"] is False and bad_sanity["corrupt"]


def test_scoring_and_pruning_gates():
    base_screen = {
        "screen_id": "s1",
        "path": "shots/s1.png",
        "shell": "web",
        "domain": "home",
        "theme": "dark",
        "viewport": "1440x900",
        "profile": "A",
        "sanity": {"state_ready": True},
    }
    manifest = {"schema_version": "2.0", "generated_at": "2026-01-01T00:00:00Z", "tier": "tier2", "screens": [base_screen]}
    p1 = [{"slice_id": "S1", "screens": [{
        "screen_id": "s1", "d1_restraint": 9.8, "d2_craft": 9.8, "d3_parity": 9.8,
        "d4_ergonomics": 9.8, "d5_micro": 9.8, "zones_inspected": {"main": "ok"},
        "flaws": [], "strengths": ["ok"], "cited_rules": ["craft-floor"], "cap_triggered": False,
    }]}]
    p2_ok = [{"slice_id": "S1", "screen_verdicts": [{"screen_id": "s1", "micro_score": 9.8, "status": "pass", "summary": "ok"}], "traced_defects": []}]
    p2_blocked = [{"slice_id": "S1", "screen_verdicts": [{"screen_id": "s1", "micro_score": 9.8, "status": "blocked", "summary": "blocked"}], "traced_defects": []}]

    card_ok = compute_round_score(manifest, ["P1", "P2"], p1, p2_ok)
    assert card_ok["stop_gate_passed"] is True

    card_p2_blocked = compute_round_score(manifest, ["P1", "P2"], p1, p2_blocked)
    assert card_p2_blocked["stop_gate_passed"] is False
    assert card_p2_blocked["global_average"] <= 8.49
    assert any("P2 blocked" in r for r in card_p2_blocked["blocker_reasons"])

    p3_unmapped_blocker = {
        "dimension_score": 9.9,
        "probe_results": [{"probe_id": "L1", "status": "BLOCKER", "score": 9.9, "mapped_screens": [], "notes": "stuck"}],
        "issues": [],
    }
    card_p3 = compute_round_score(manifest, ["P1", "P2", "P3"], p1, p2_ok, p3=p3_unmapped_blocker)
    assert card_p3["stop_gate_passed"] is False
    assert any("P3 BLOCKER" in r for r in card_p3["blocker_reasons"])

    manifest_not_ready = json.loads(json.dumps(manifest))
    manifest_not_ready["screens"][0]["sanity"]["state_ready"] = False
    card_ready = compute_round_score(manifest_not_ready, ["P1", "P2"], p1, p2_ok)
    assert card_ready["stop_gate_passed"] is False

    card_removed = compute_round_score(manifest, ["P1", "P2"], p1, p2_ok, diff_report={"removed_screens": ["s_old"]})
    assert card_removed["stop_gate_passed"] is False

    # CLI score --diff-report blocks stop_gate_passed on removed_screens
    with tempfile.TemporaryDirectory() as tmp:
        d = pathlib.Path(tmp)
        (d / "shots").mkdir()
        (d / "shots" / "s1.png").write_bytes(_sample_png_bytes(1))
        write_json(d / "m.json", manifest)
        write_json(d / "p1.json", p1)
        write_json(d / "p2.json", p2_ok)
        write_json(d / "diff.json", {"removed_screens": ["s_old"]})
        out = subprocess.check_output([
            sys.executable, str(SKILL_ROOT / "engine" / "cli.py"), "score", str(d / "m.json"),
            "--enabled-panels", "P1", "P2",
            "--p1-slices", str(d / "p1.json"),
            "--p2-traced", str(d / "p2.json"),
            "--diff-report", str(d / "diff.json"),
        ], text=True)
        assert json.loads(out)["stop_gate_passed"] is False

    # Empty eligible[panel] must NOT mark unmapped panel as pruned, and missing source_paths must not prune on changes
    plan = compute_pruning_plan(card_ok, ["src/Other.tsx"])
    assert "s1" not in plan["pruned_screens"]
    assert plan["pruned_panels"] == []


def test_manifest_and_audit_round():
    with tempfile.TemporaryDirectory() as tmp:
        d = pathlib.Path(tmp)
        shot = d / "shots" / "s1.png"
        shot.parent.mkdir(parents=True)
        shot.write_bytes(_sample_png_bytes(1))
        m_path = d / "evidence_manifest.json"

        # Legacy v2.0 screen_id with spaces/non-ASCII remains readable by general engine commands
        write_json(m_path, {
            "schema_version": "2.0", "generated_at": "2026-01-01T00:00:00Z", "tier": "tier2",
            "screens": [{"screen_id": "01 首页", "path": "shots/s1.png", "shell": "web", "domain": "home", "theme": "dark", "viewport": "1440x900"}],
        })
        loaded_legacy = load_manifest(m_path)
        assert loaded_legacy["screens"][0]["screen_id"] == "01 首页"

        # Unsafe screen_id rejected at --only CLI boundary
        _expect_raises(ValueError, audit_round._format_lane_commands, ["node static.mjs {only_flag}"], ["P1"], d, True, {"bad id;rm"}, set())

        outside = d / "outside.png"
        outside.write_bytes(_sample_png_bytes(2))
        write_json(m_path, {
            "schema_version": "2.0", "generated_at": "2026-01-01T00:00:00Z", "tier": "tier2",
            "screens": [{"screen_id": "s1", "path": "../outside.png", "shell": "web", "domain": "home", "theme": "dark", "viewport": "1440x900"}],
        })
        _expect_raises(ValueError, load_manifest, m_path, allowed_roots=[d / "shots"])

        # Round 2 dynamic pruning: stale r1/pruning_plan shared_layer_touched=True must NOT block R2 when R2 changed nothing
        rounds = d / "changes" / "c1" / "rounds"
        r1, r2 = rounds / "r1", rounds / "r2"
        (r1 / "shots").mkdir(parents=True)
        r2.mkdir(parents=True)
        (r1 / "shots" / "s1.png").write_bytes(_sample_png_bytes(1))
        r1_manifest = r1 / "evidence_manifest.json"
        write_json(r1_manifest, {
            "schema_version": "2.0", "generated_at": "2026-01-01T00:00:00Z", "tier": "tier2",
            "screens": [{"screen_id": "s1", "path": "shots/s1.png", "shell": "web", "domain": "home", "theme": "dark", "viewport": "1440x900", "source_paths": ["src/Home.tsx"], "mapped_lifecycle_probes": ["L1"]}],
            "lifecycle_report": "lifecycle.json",
        })
        write_json(r1 / "lifecycle.json", {"probes": [{"probe_id": "L1", "status": "PASS", "mapped_screens": ["s1"]}]})
        write_json(r1 / "pruning_plan.json", {"shared_layer_touched": True, "pruned_screens": [], "pruned_panels": []})
        anchor_doc = "# Anchor\n\n- Crisp dark neutral surface\n" + "\n".join(f"- Line {i}" for i in range(10))
        anchor_sha = hashlib.sha256(anchor_doc.encode("utf-8")).hexdigest()
        write_json(r1 / "scorecard.json", {
            "global_average": 9.8,
            "screens": [{"screen_id": "s1", "composite": 9.8, "panel_scores": {"P1": 9.8, "P2": 9.8, "P3": 9.8},
                         "product_p0": 0, "product_p1": 0, "fixture_blockers": 0, "unknown_blockers": 0}],
            "product_issues": [], "fixture_issues": [], "unattributed_issues": [],
            "stop_gate": {"mode": "average", "threshold": 9.50},
        })
        write_json(r1 / "verdict_cache.json", {
            "style_anchor_sha256": anchor_sha, "enabled_panels": ["P1", "P2", "P3"],
            "probes": {"P3": {"probe_results": [{"probe_id": "L1", "status": "PASS", "score": 9.8, "mapped_screens": ["s1"], "notes": "ok"}], "issues": []}},
        })

        active, pruned_screens, retained_screens, pruned_panels, _ = audit_round._resolve_pruning_context(
            2, r2, r1_manifest, anchor_sha, changed_files=[], expected_changed=[], shared_globs=None,
            enabled_panels=["P1", "P2", "P3"], enable_pruning=True, declared_screens=["s1", "s2"],
        )
        assert active is True and "s1" in pruned_screens and "s2" in retained_screens and "P3" not in pruned_panels

        # When Home.tsx changes in R2, P3 must invalidate
        active2, _, _, pruned_panels2, _ = audit_round._resolve_pruning_context(
            2, r2, r1_manifest, anchor_sha, changed_files=["src/Home.tsx"], expected_changed=[], shared_globs=None,
            enabled_panels=["P1", "P2", "P3"], enable_pruning=True, declared_screens=["s1"],
        )
        assert active2 is False and "P3" not in pruned_panels2

        # Missing newly-declared retained screen in partial manifest MUST raise ValueError in audit_round.main
        (d / "anchor.md").write_text(anchor_doc, encoding="utf-8")
        write_json(r2 / "evidence_manifest.json", {
            "schema_version": "2.0", "generated_at": "2026-01-01T00:00:00Z", "tier": "tier2", "screens": [],
        })
        async def noop_run_shell(cmd, cwd):
            return ""
        err = _expect_raises(ValueError, _run_coro, audit_round.main({
            "project_root": str(d), "change_dir": str(d / "changes" / "c1"), "round_index": 2,
            "enabled_panels": ["P1", "P2"], "style_anchor_path": str(d / "anchor.md"),
            "previous_manifest": str(r1_manifest), "declared_screens": ["s1", "s2"],
            "fixture_lanes": {"parallel": [], "serial": []},
        }, runtime={"run_shell": noop_run_shell, "parallel": lambda items, fn: _noop_parallel(items, fn), "phase": lambda _: None}))
        assert "Missing retained/new screens" in str(err)

        # When all screens are pruned and no static capture needed, skip pure static commands and preserve quoted spaces
        cmds = audit_round._format_lane_commands(
            [
                {"cmd": 'node "path with spaces/static_capture.mjs" --out-dir {round_dir} {only_flag}', "panels": ["P1", "P2"], "supports_only": True},
                {"cmd": 'node "path with spaces/run_fixtures.mjs" --out-dir {round_dir} {only_flag} {panels_flag}', "panels": ["P1", "P2", "P3"], "supports_only": True, "supports_panels": True},
            ],
            ["P1", "P2", "P3"], r2, True, set(), set(),
        )
        assert len(cmds) == 1 and '"path with spaces/run_fixtures.mjs"' in cmds[0] and "--skip-panels P1,P2" in cmds[0]

        # Style anchor keeps Markdown newlines AND scrubs per-line leaked paths/blind words
        anchor_text = "# Demo Anchor\n\n- Crisp dark neutral surface\n- Avoid lib/services/billing.py and history_scores"
        prompt = audit_round.build_p1_prompt(
            {"slice_id": "S1", "screens": [{"screen_id": "s1", "shell": "web", "domain": "home", "theme": "dark", "viewport": "1440x900"}]},
            anchor_text,
        )
        assert "# Demo Anchor\n\n- Crisp dark neutral surface" in prompt
        assert "lib/services/billing.py" not in prompt and "history_scores" not in prompt


async def _noop_parallel(items, fn):
    return [await fn(item) for item in items]


def test_spec_baseline_fix_wave_and_spot_verify():
    with tempfile.TemporaryDirectory() as tmp:
        root = pathlib.Path(tmp)
        (root / "app.txt").write_text("v1", encoding="utf-8")
        (root / "other.txt").write_text("keep", encoding="utf-8")

        # 1. Git execution error (exit 128 dubious ownership) MUST raise RuntimeError
        fake_err = subprocess.CompletedProcess(["git"], 128, b"", b"fatal: detected dubious ownership in repository")
        with patch("engine.spec_baseline._git", return_value=fake_err):
            _expect_raises(RuntimeError, capture_dirty_snapshot, root)

        # 2. Genuine non-git dir: capture_dirty_snapshot is [] (existing files CAN be owned), while fix_wave still blocks outside_owned
        assert capture_dirty_snapshot(root) == []
        ws_snap = capture_workspace_snapshot(root)
        assert any(json.loads(item)[0] == "app.txt" for item in ws_snap)
        init_project_profile(root, [], [], [])
        async def fake_agent_edit(prompt, schema=None, role=None, type_name="self"):
            (root / "app.txt").write_text("v2", encoding="utf-8")
            return {"worker_id": "w1", "status": "done", "files_changed": ["app.txt"], "defects_addressed": [], "spec_items_addressed": [], "notes": "ok"}
        res_fw = _run_coro(fix_wave.main({
            "project_root": str(root), "change_dir": str(root / ".frontbuild/changes/c1"), "round_index": 1,
            "wave_b": [{"worker_id": "w1", "owned_files": ["app.txt"], "tasks": ["T1"]}],
        }, runtime={"agent": fake_agent_edit, "parallel": _noop_parallel, "phase": lambda _: None}))
        assert res_fw[0]["status"] == "done" and (root / "app.txt").read_text(encoding="utf-8") == "v2"

        # Editing unowned file in non-git dir MUST fail dirty protection
        async def fake_agent_leak(prompt, schema=None, role=None, type_name="self"):
            (root / "other.txt").write_text("mutated", encoding="utf-8")
            return {"worker_id": "w2", "status": "done", "files_changed": [], "defects_addressed": [], "spec_items_addressed": [], "notes": "leak"}
        _expect_raises(ValueError, _run_coro, fix_wave.main({
            "project_root": str(root), "change_dir": str(root / ".frontbuild/changes/c2"), "round_index": 1,
            "wave_b": [{"worker_id": "w2", "owned_files": ["app.txt"], "tasks": ["T2"]}],
        }, runtime={"agent": fake_agent_leak, "parallel": _noop_parallel, "phase": lambda _: None}))

        # 3. _inferred_manifest shell recognition
        shot = root / "01-user-profile-dark-1440x900.png"
        shot.write_bytes(_sample_png_bytes(3))
        inferred = _inferred_manifest([shot], "legacy")
        assert inferred["screens"][0]["shell"] == "web"

        # 4. _publish_baseline recovery from leftover old backup + lock release
        home = root / ".frontbuild"
        home.mkdir(exist_ok=True)
        old = home / "old"
        old.mkdir()
        (old / "spec.md").write_text("recovered", encoding="utf-8")
        def noop_populate(stage):
            assert (stage / "spec.md").read_text(encoding="utf-8") == "recovered"
        pub = _publish_baseline(home, noop_populate)
        assert (pub / "spec.md").read_text(encoding="utf-8") == "recovered" and not (home / ".baseline.lock").exists()
        _publish_baseline(home, noop_populate)

    # 5. spot_verify rejects bumped after_manifest mtime when after PNG itself is stale
    with tempfile.TemporaryDirectory() as tmp:
        d = pathlib.Path(tmp)
        b_png, a_png = d / "b.png", d / "a.png"
        b_png.write_bytes(_sample_png_bytes(1))
        a_png.write_bytes(_sample_png_bytes(2))
        b_man, a_man = d / "before.json", d / "after.json"
        write_json(b_man, {"schema_version": "2.0", "generated_at": "2026-01-01T00:00:00Z", "tier": "tier2", "run_id": "r1",
                           "screens": [{"screen_id": "s1", "path": "b.png", "shell": "web", "domain": "home", "theme": "dark", "viewport": "1440x900"}]})
        write_json(a_man, {"schema_version": "2.0", "generated_at": "2026-01-01T00:00:00Z", "tier": "tier2", "run_id": "r1",
                           "screens": [{"screen_id": "s1", "path": "a.png", "shell": "web", "domain": "home", "theme": "dark", "viewport": "1440x900"}]})

        async def fake_bump_manifest_only(cmd, cwd):
            write_json(a_man, {"schema_version": "2.0", "generated_at": "2026-01-01T00:00:01Z", "tier": "tier2", "run_id": "r2",
                               "screens": [{"screen_id": "s1", "path": "a.png", "shell": "web", "domain": "home", "theme": "dark", "viewport": "1440x900"}]})
            return ""
        cfg = {
            "project_root": str(d), "change_dir": str(d / "c1"), "round_index": 1,
            "screen_ids": ["s1"], "capture_cmd": "echo noop",
            "before_manifest": str(b_man), "after_manifest": str(a_man), "artifact_dir": str(d / "art"),
        }
        err = _expect_raises(ValueError, _run_coro, spot_verify.main(cfg, runtime={"run_shell": fake_bump_manifest_only}))
        assert "refresh after PNG" in str(err)


def test_node_fixtures_and_release_zip():
    fixtures_dir = SKILL_ROOT / "templates" / "fixtures"
    for mjs in sorted(fixtures_dir.glob("*.mjs")):
        subprocess.check_call(["node", "--check", str(mjs)], stdout=subprocess.DEVNULL)

    node_script = textwrap.dedent("""
    import { strict as assert } from 'node:assert';
    import fs from 'node:fs';
    import os from 'node:os';
    import path from 'node:path';
    import { pathToFileURL } from 'node:url';

    const dir = process.argv[2];
    const harness = await import(pathToFileURL(path.join(dir, '_shared_harness.mjs')).href);
    const runner = await import(pathToFileURL(path.join(dir, 'run_fixtures.mjs')).href);
    const motion = await import(pathToFileURL(path.join(dir, 'motion_probe.mjs')).href);
    const adapter = await import(pathToFileURL(path.join(dir, 'playwright_adapter.mjs')).href);

    // 1. Semaphore & runPool cap <= 4 + drain on error
    const sem = harness.createSemaphore(10);
    let active = 0, maxActive = 0;
    await assert.rejects(
      harness.runPool([1, 2, 3, 4, 5, 6], 8, async (n) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 20));
        try {
          if (n === 2) throw new Error('boom');
        } finally {
          active--;
        }
      }, { semaphore: sem }),
      /boom/
    );
    assert.ok(maxActive <= 4, 'concurrency must stay <= 4, got ' + maxActive);
    assert.equal(active, 0, 'in-flight workers must finish before runPool rejects');

    // 2. createIsolatedContext closes context on setup error
    let closed = false;
    await assert.rejects(
      harness.createIsolatedContext({
        async newContext() {
          return {
            async routeFromHAR() { throw new Error('har-fail'); },
            async close() { closed = true; },
          };
        },
      }, { viewport: '1440x900', theme: 'dark', harPath: 'missing.har' }),
      /har-fail/
    );
    assert.equal(closed, true);

    // 3. motion_probe single-object page.evaluate + open/close metrics + reduced-motion click
    let evalArgCount = 0;
    let rmClicked = false;
    const makePage = (isRm) => ({
      locator() {
        return {
          first() {
            return {
              async click() { if (isRm) rmClicked = true; },
              async waitFor() {},
            };
          },
        };
      },
      keyboard: { async press() {} },
      async goto() {},
      async waitForTimeout() {},
      async screenshot() {},
      async evaluate(fn, arg) {
        if (arguments.length > 2) evalArgCount = arguments.length;
        const src = String(fn);
        if (src.includes('bannedList')) {
          assert.ok(arg && Array.isArray(arg.bannedList), 'bannedList must arrive inside single arg object');
          return [];
        }
        if (src.includes('transitionDuration')) return [];
        if (src.includes('deltas.slice')) {
          return { frames: 10, avgFPS: 60, p95Ms: 16.7, jank33: 0, jank50: 0, cls: 0, loafCount: 0, maxLoafMs: 0 };
        }
        if (src.includes('document.fonts')) return { stateReady: true, fontsReady: true };
        if (src.includes('getBoundingClientRect')) return true;
        return 0;
      },
    });
    let ctxIdx = 0;
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-motion-'));
    try {
      const mRes = await motion.runMotionProbes({
        browser: {
          async newContext() {
            const p = makePage(ctxIdx++ > 0);
            return { async route() {}, async newPage() { return p; }, async close() {} };
          },
        },
        baseUrl: 'http://127.0.0.1:4173',
        outDir: tmpOut,
      });
      assert.equal(evalArgCount, 0);
      assert.ok(mRes.probes[0].closeMetrics && mRes.probes[0].closeDetached === true);
      assert.equal(rmClicked, true);
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }

    // 4. playwright_adapter handles retries cleanly AND leaves concurrent run sidecars intact
    const tDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-tier1-'));
    try {
      const foreign = path.join(tDir, 'foreign-run.s1.frontbuild.json');
      fs.writeFileSync(foreign, JSON.stringify({ screen_id: 's_other', run_id: 'foreign-run' }));
      const rep = new adapter.FrontbuildManifestReporter({ outDir: tDir });
      rep.onBegin({ workers: 2 });
      assert.equal(fs.existsSync(foreign), true, 'must not delete sidecar of another concurrent run');
      const fakePage = {
        locator() { return {}; },
        async screenshot({ path: p }) { fs.writeFileSync(p, 'png'); },
        async waitForSelector() {},
        async evaluate() { return { stateReady: true, fontsReady: true, brokenImages: 0, horizontalOverflow: false, leakedTokens: [] }; },
      };
      await adapter.frontbuildScreenshot(fakePage, { screen_id: 's1' }, { outDir: tDir, testInfo: { testId: 't1', retry: 0 } });
      await adapter.frontbuildScreenshot(fakePage, { screen_id: 's1' }, { outDir: tDir, testInfo: { testId: 't1', retry: 1 } });
      const outManifest = rep.onEnd();
      const parsed = JSON.parse(fs.readFileSync(outManifest, 'utf8'));
      assert.equal(parsed.run_id, rep.runId);
      assert.equal(parsed.screens.length, 1);
      assert.equal(parsed.screens[0].retry, 1);
      assert.equal(fs.existsSync(foreign), true);
    } finally {
      fs.rmSync(tDir, { recursive: true, force: true });
    }

    // 5. run_fixtures shares real semaphore <= 4 across competing Lane A tasks and emits run_id
    const rfDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-rf-'));
    try {
      let seenSem = new Set();
      let rfActive = 0, rfMax = 0;
      const compete = async (o) => {
        seenSem.add(o.semaphore);
        assert.equal(typeof o.semaphore.acquire, 'function');
        await Promise.all([1, 2, 3].map(async () => {
          await o.semaphore.acquire();
          try {
            rfActive++;
            rfMax = Math.max(rfMax, rfActive);
            await new Promise((r) => setTimeout(r, 15));
          } finally {
            rfActive--;
            o.semaphore.release();
          }
        }));
      };
      const res = await runner.runDualLaneFixtures({
        outDir: rfDir,
        panels: ['P1', 'P2', 'P3', 'P5'],
        concurrency: 8,
        runners: {
          async captureStaticScreens(o) { await compete(o); return { screens: [], metrics: {} }; },
          async runLifecycleProbes(o) { await compete(o); return { outPath: path.join(rfDir, 'lifecycle.json') }; },
          async runFlowProbes(o) { await compete(o); return { outPath: path.join(rfDir, 'flows.json'), flow_shots: [] }; },
        },
      });
      assert.equal(seenSem.size, 1);
      assert.ok(rfMax <= 4 && rfMax >= 2, 'shared semaphore must cap total active slots <= 4, got ' + rfMax);
      assert.ok(res.manifest.run_id && res.manifest.lane_metrics.concurrency === 4);
    } finally {
      fs.rmSync(rfDir, { recursive: true, force: true });
    }
    console.log('NODE_BEHAVIOR_CHECKS_OK');
    """).lstrip()

    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = pathlib.Path(tmp)
        (tmp_dir / "package.json").write_text('{"type":"module"}', encoding="utf-8")
        for mjs in fixtures_dir.glob("*.template.mjs"):
            shutil.copyfile(mjs, tmp_dir / mjs.name.replace(".template.mjs", ".mjs"))
        test_mjs = tmp_dir / "verify_node.mjs"
        test_mjs.write_text(node_script, encoding="utf-8")
        out = subprocess.check_output(["node", str(test_mjs), str(tmp_dir)], text=True)
        assert "NODE_BEHAVIOR_CHECKS_OK" in out

    # Verify release.yml verify + package scripts & test executable bit / exclusion of scripts/
    rel_src = (ROOT / ".github" / "workflows" / "release.yml").read_text(encoding="utf-8")
    py_blocks = re.findall(r"        shell: python\n(?:        .*\n)*?        run: \|\n((?:          .*\n|\n)+)", rel_src)
    assert len(py_blocks) >= 2, "Expected verify and release Python blocks in release.yml"
    for idx, blk in enumerate(py_blocks):
        compile(textwrap.dedent(blk), f"release.yml:block{idx}", "exec")
    assert "python scripts/verify_frontbuild.py" in rel_src

    include_roots = ["plugin.json", ".claude-plugin", ".codex-plugin", "assets", "skills", "README.md"]
    with tempfile.TemporaryDirectory() as tmp:
        zpath = pathlib.Path(tmp) / "test.zip"
        with zipfile.ZipFile(zpath, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            for entry in include_roots:
                p = ROOT / entry
                items = [p] if p.is_file() else sorted(p.rglob("*"))
                for f in items:
                    if not f.is_file() or "__pycache__" in f.parts or f.suffix in (".pyc", ".pyo"):
                        continue
                    rel = f.relative_to(ROOT).as_posix()
                    if rel.startswith("skills/frontbuild/anchor/impeccable/scripts/bin/"):
                        continue
                    info = zipfile.ZipInfo(rel)
                    if rel.endswith("impeccable/scripts/impeccable"):
                        info.external_attr = (0o100755 << 16)
                    zf.writestr(info, f.read_bytes())
        with zipfile.ZipFile(zpath, "r") as zf:
            names = set(zf.namelist())
            assert not any(n.startswith("scripts/") for n in names), "scripts/ must not be packaged into release zip"
            imp_info = zf.getinfo("skills/frontbuild/anchor/impeccable/scripts/impeccable")
            assert (imp_info.external_attr >> 16) == 0o100755


def main():
    tests = [
        test_python_ast_and_cli,
        test_pixel_diff,
        test_scoring_and_pruning_gates,
        test_manifest_and_audit_round,
        test_spec_baseline_fix_wave_and_spot_verify,
        test_node_fixtures_and_release_zip,
    ]
    for fn in tests:
        fn()
        print(f"PASS {fn.__name__}")
    print(f"ALL {len(tests)} VERIFICATION SUITES PASSED")


if __name__ == "__main__":
    main()
