import ast
import asyncio
import json
import tempfile
import unittest
from pathlib import Path

from skills.frontbuild.engine import read_json, write_json
from skills.frontbuild.engine.pixel_diff import write_test_png
from skills.frontbuild.engine.report_gen import collect_rubric_inventory
from skills.frontbuild.engine.scoring import DIMENSIONS
from skills.frontbuild.engine.spec_baseline import init_project_profile
from skills.frontbuild.workflows import inline_schema, resolve_panel_schema, run_commands, run_tasks
from skills.frontbuild.workflows.audit_round import _frozen, build_p1_prompt, build_p2_phase1_prompt, main as audit_round
from skills.frontbuild.workflows.fix_wave import main as fix_wave, validate_disjoint_waves
from skills.frontbuild.workflows.spot_verify import main as spot_verify

SKILL = Path(__file__).resolve().parents[1] / "skills" / "frontbuild"


async def parallel(items, fn):
    return await asyncio.gather(*(fn(i) for i in items))


def row(sid="dark"):
    return {"screen_id": sid, "path": "src/Round1/shot.png", "shell": "web",
            "domain": "canvas", "theme": "dark", "viewport": "2x2"}


class IsolationTests(unittest.TestCase):
    def test_rubric_inventory(self):
        for name in ("anchor", "rubrics"):
            self.assertEqual(list((SKILL / name).rglob("SKILL.md")), [])
        expected = {"P1": ["visual/craft-floor", "visual/polish", "visual/interface-review"],
                    "P2": ["micro/web-design-guidelines", "micro/break-ui"],
                    "P3": ["lifecycle/accessibility-engineering", "lifecycle/state-machine", "lifecycle/better-accessibility/overview"],
                    "P4": ["motion/review-animations", "motion/animation-performance"],
                    "P5": ["usability/critique-rubric"]}
        inventory = collect_rubric_inventory(SKILL, expected)
        for panel, paths in expected.items():
            files = [SKILL / "rubrics" / (p + ".md") for p in paths]
            self.assertEqual(inventory[panel], [{"path": p.as_posix(), "line_count": len(p.read_text(encoding="utf-8").splitlines())}
                                                 for p in files])

    def test_blind_prompt_boundary(self):
        batch = {"slice_id": "S1", "screens": [dict(row(), target_score=9.50, round_index=3, user_prompt="secret")]}
        facts = [{"file_line": "card.tsx:20", "summary": "Text clipped at src/Card.tsx:16 in Round 2; target_score=9.50"}]
        for prompt in (build_p1_prompt(batch, "Quiet matte surfaces.", facts), build_p2_phase1_prompt(batch)):
            for secret in ("target_score", "9.50", "Round", "file_line", "src/", "secret", "Card.tsx"):
                self.assertNotIn(secret, prompt)

    def test_role_prompts_are_topology_and_project_agnostic(self):
        for name in ("p1_visual.md", "p2_micro.md", "p5_usability.md", "fix_worker.md"):
            text = (SKILL / "roles" / name).read_text(encoding="utf-8")
            for forbidden in ("Left Rail", "Right Rail", "DaVinci", "Frame.io", "video-workbench", "wide gray brick"):
                self.assertNotIn(forbidden, text, f"{name} leaked hardcoded workbench term: {forbidden}")

    def test_panel_schemas_inline_all_refs(self):
        schemas = read_json(SKILL / "roles/schemas.json")
        for panel in schemas["panels"]:
            resolved = resolve_panel_schema(schemas, panel)
            self.assertNotIn("definitions", resolved)
            self.assertNotIn("$ref", json.dumps(resolved))
        p2_origin = resolve_panel_schema(schemas, "p2_trace_phase2")["properties"]["traced_defects"]["items"]["properties"]["origin"]["enum"]
        p3_origin = resolve_panel_schema(schemas, "p3_lifecycle")["properties"]["issues"]["items"]["properties"]["origin"]["enum"]
        self.assertIn("false_positive", p2_origin)
        self.assertNotIn("false_positive", p3_origin)
        cycle = {"definitions": {"a": {"$ref": "#/definitions/b"}, "b": {"$ref": "#/definitions/a"}}}
        with self.assertRaisesRegex(ValueError, "Circular"):
            inline_schema({"$ref": "#/definitions/a"}, cycle)

    def test_disjoint_workers(self):
        shared = {"worker_id": "A", "owned_files": ["tokens.css"]}
        worker = {"worker_id": "B", "owned_files": ["src/one.ts"]}
        self.assertTrue(validate_disjoint_waves(shared, [worker]))
        for bad in ("src\\one.ts", "src/theme.css", "../outside", "src/*.ts"):
            with self.assertRaises(ValueError):
                validate_disjoint_waves(shared, [worker, {"worker_id": "C", "owned_files": [bad]}])


class RuntimeTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        # Integration tests intentionally do synchronous PNG, filesystem and Git work.
        asyncio.get_running_loop().slow_callback_duration = 10

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.config = {"project_root": str(self.root), "change_dir": str(self.root / ".frontbuild/changes/test"),
                       "round_index": 1, "artifact_dir": str(self.root / "art")}
        self.commands = []

    async def command(self, name, **kwargs):
        self.assertEqual(name, "run_command")
        self.commands.append(kwargs["CommandLine"])
        return "Exit code: 0"

    def manifest(self):
        self.image = self.root / "shot.png"
        write_test_png(self.image, 2, 2, bytes([0, 255, 10]*2 + [255, 0, 124]*2))
        path = self.root / "evidence_manifest.json"
        write_json(path, {"schema_version": "1.0", "generated_at": "now",
                          "screens": [dict(row(), path=self.image.name)]})
        return str(path)

    async def test_audit_scriptpath_two_beats_and_resume(self):
        seen = []
        async def agent(prompt, schema, role, type_name):
            seen.append(role)
            self.assertEqual(type_name, "research")
            self.assertNotIn("definitions", schema)
            self.assertNotIn("$ref", json.dumps(schema))
            if role.startswith("P2-blind"):
                return {"slice_id": "S1", "screen_verdicts": [dict(screen_id="screen-1", micro_score=9.7,
                        status="pass", summary="Clear")], "defects": [], "rubrics_loaded": ["break-ui", "web-design-guidelines"]}
            if role.startswith("P2-trace"):
                return {"slice_id": "S1", "traced_defects": []}
            return {"slice_id": "S1", "screens": [dict(dict.fromkeys(DIMENSIONS, 9.7), screen_id="screen-1",
                    flaws=[], cited_rules=["craft-floor"], zones_inspected={"rail": "clear"},
                    strengths=["spacing"], cap_triggered=False)], "rubrics_loaded": ["craft-floor", "polish", "interface-review"], "cross_screen_notes": []}
        anchor = self.root / "anchor.md"
        anchor.write_text("Quiet matte surfaces.\n"*10)
        self.config.update(manifest_path=self.manifest(), skill_root=str(SKILL), style_anchor_path=str(anchor))
        path = SKILL / "workflows/audit_round.py"
        code = compile(path.read_text(encoding="utf-8"), str(path), "exec", flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)
        runtime = {"args": self.config, "agent": agent, "parallel": parallel, "phase": lambda _: None,
                   "call_tool": self.command}
        for _ in range(2):
            await eval(code, runtime.copy())
        self.assertEqual(seen, ["P2-blind-S1", "P2-trace-S1", "P1-S1"])
        self.assertTrue((self.root / "art/frontbuild-r1.md").exists())
        card = read_json(Path(self.config["change_dir"]) / "rounds/r1/scorecard.json")
        self.assertEqual(card["global_average"], 9.7)

    async def test_p2_false_positive_exit_and_p1_isolation(self):
        defect = {
            "defect_id": "D1", "severity": "P0", "screen_ids": ["dark"], "zone": "secondary",
            "summary": "Collapsed side controls missing on compact viewport",
            "visual_evidence": "Only main stage visible", "rule_tag": "break-ui",
        }
        check = _frozen({"slice_id": "S1", "defects": [defect]})
        for bad_cite, bad_hint in (("", "reason"), ("unknown", "reason"), ("src/layout.css:40", "")):
            with self.assertRaisesRegex(ValueError, "false_positive"):
                check({"slice_id": "S1", "traced_defects": [dict(
                    {k: defect[k] for k in ("defect_id", "severity", "screen_ids", "zone", "summary", "rule_tag")},
                    origin="false_positive", file_line=bad_cite, fix_hint=bad_hint,
                )]})
        p1_prompts = []
        async def agent(prompt, schema, role, type_name):
            self.assertNotIn("$ref", json.dumps(schema))
            if role.startswith("P2-blind"):
                return {"slice_id": "S1", "screen_verdicts": [dict(screen_id="screen-1", micro_score=9.6,
                        status="pass", summary="Checked")], "defects": [dict(defect, screen_ids=["screen-1"])],
                        "rubrics_loaded": ["break-ui", "web-design-guidelines"]}
            if role.startswith("P2-trace"):
                return {"slice_id": "S1", "traced_defects": [dict(
                    {k: defect[k] for k in ("defect_id", "severity", "screen_ids", "zone", "summary", "rule_tag")},
                    origin="false_positive", file_line="src/layout.css:40-52",
                    fix_hint="Responsive grid stacks secondary controls below fold on narrow viewports.",
                )]}
            p1_prompts.append(prompt)
            return {"slice_id": "S1", "screens": [dict(dict.fromkeys(DIMENSIONS, 9.7), screen_id="screen-1",
                    flaws=[], cited_rules=["craft-floor"], zones_inspected={"main": "clear"},
                    strengths=["spacing"], cap_triggered=False)],
                    "rubrics_loaded": ["craft-floor", "polish", "interface-review"], "cross_screen_notes": []}
        anchor = self.root / "anchor.md"
        anchor.write_text("Quiet matte surfaces.\n" * 10)
        self.config.update(manifest_path=self.manifest(), style_anchor_path=str(anchor))
        card = await audit_round(self.config, {"agent": agent, "parallel": parallel,
                                               "phase": lambda _: None, "call_tool": self.command})
        self.assertEqual(len(p1_prompts), 1)
        self.assertNotIn("Collapsed side controls", p1_prompts[0])
        self.assertEqual((card["product_p0"], card["fixture_p0"], card["unknown_p0"], card["false_positive_count"]), (0, 0, 0, 1))
        self.assertTrue(card["stop_gate_passed"])
        report = (self.root / "art/frontbuild-r1.md").read_text(encoding="utf-8")
        self.assertIn("Dismissed False Positives", report)
        self.assertIn("src/layout.css:40-52", report)

    async def test_retry_and_completed_sibling_checkpoint(self):
        calls = []
        response = {"adjustments": [], "cross_shell_findings": [], "parity_summary": ""}
        async def agent(prompt, **kw):
            calls.append(prompt)
            if prompt == "bad":
                return {}
            return response
        tasks = [{"name": p, "prompt": p, "schema": "p1_calibration"} for p in ("ok", "bad")]
        runtime = {"agent": agent, "parallel": parallel}
        with self.assertRaisesRegex(RuntimeError, "bad"):
            await run_tasks(runtime, self.root, tasks)
        self.assertTrue((self.root / "ok.json").exists())
        self.assertEqual(calls.count("bad"), 2)
        tasks[1]["prompt"] = "fixed"
        self.assertEqual(await run_tasks(runtime, self.root, tasks), [response, response])
        self.assertEqual(calls.count("ok"), 1)

    async def test_selected_probes_calibration_and_nested_flow_evidence(self):
        path = self.manifest()
        manifest = read_json(path)
        second = self.root / "settings.png"
        write_test_png(second, 2, 2, bytes(range(0, 120, 10)))
        manifest["screens"].append(dict(row("settings"), path=second.name, domain="settings"))
        fields = {"P3": ("lifecycle_report", "mapped_lifecycle_probes"),
                  "P4": ("motion_report", "mapped_motion_probes"), "P5": ("flows_report", "mapped_flows")}
        for panel, (field, mapping) in fields.items():
            manifest[field] = panel + ".json"
            for s in manifest["screens"]:
                s[mapping] = ["test"]
            write_json(self.root / manifest[field], {"steps": [{"screenshot": second.name}]} if panel == "P5" else {})
        manifest["filmstrips"] = [self.image.name]
        write_json(path, manifest)
        anchor = self.root / "anchor.md"
        anchor.write_text("Clear focus.\n" * 10)
        panels = ["P1", "P3", "P4", "P5"]
        self.config.update(enabled_panels=panels, calibrate=True, max_per_slice=1, fixture_cmds=["capture"],
                           style_anchor_path=str(anchor), manifest_path=path)
        inventory = collect_rubric_inventory(SKILL, panels)
        async def agent(prompt, schema, role, **kw):
            if role == "P1-calibration":
                self.assertNotIn("settings.png", prompt)
                return {"adjustments": [{"screen_id": "screen-2", "delta": -.5, "reason": "Crowded"}],
                        "cross_shell_findings": [], "parity_summary": ""}
            panel = role[:2]
            base = {"rubrics_loaded": [v["path"] for v in inventory[panel]]}
            if panel == "P1":
                sid = role.split("-")[1]
                base.update(slice_id=sid, screens=[dict(dict.fromkeys(DIMENSIONS, 10), screen_id="screen-" + sid[1:],
                            flaws=[], strengths=[], cited_rules=["polish"], zones_inspected={}, cap_triggered=False)],
                            cross_screen_notes=[])
                return base
            base.update(dimension_score=10, issues=[])
            if panel == "P5":
                return dict(base, nielsen_score_40=40, cognitive_load_flags=0, flow_results=[])
            base["probe_results"] = []
            if panel == "P4":
                base.update(reduced_motion_pass=True, filmstrips_inspected=[str(self.image)])
            return base
        card = await audit_round(self.config, {"agent": agent, "parallel": parallel,
                                               "phase": lambda _: None, "call_tool": self.command})
        self.assertEqual(self.commands, ["capture"])
        self.assertEqual(card["screens"][1]["panel_scores"]["P1"], 9.5)
        report = (self.root / "art/frontbuild-r1.md").read_text(encoding="utf-8")
        self.assertIn("P5 Flow shots", report)
        frozen = Path(self.config["change_dir"]) / "rounds/r1"
        step = read_json(frozen / "flows_report.json")["steps"][0]["screenshot"]
        self.assertEqual((frozen / step).read_bytes(), second.read_bytes())

    async def test_gate_waits_for_background_exit(self):
        outputs = iter(["Background command ID: abc\nOutput snapshot:\ndone",
                        "Status: RUNNING\nOutput:\ncompleted successfully", "Exit code: 3"])
        calls = []
        async def call(name, **kwargs):
            calls.append(name)
            return next(outputs)
        with self.assertRaisesRegex(RuntimeError, "Command failed"):
            await run_commands({"call_tool": call}, ["lint", "build"], self.root)
        self.assertEqual(calls, ["run_command", "command_status", "command_status"])

    async def test_wave_order_and_configured_gates(self):
        init_project_profile(self.root, ["lint", "build"], ["full-suite"], [])
        async def agent(prompt, role, **kw):
            self.commands.append(role)
            wid = role[4:]
            return dict(worker_id=wid, status="done", files_changed=[], defects_addressed=[],
                        spec_items_addressed=[], notes="complete")
        self.config.update(wave_a={"worker_id": "A", "owned_files": ["tokens.css"]},
                           wave_b=[{"worker_id": "B", "owned_files": ["Card.ts"]}])
        await fix_wave(self.config, {"agent": agent, "parallel": parallel, "phase": lambda _: None, "call_tool": self.command})
        self.assertEqual(self.commands, ["fix-A", "fix-B", "lint", "build"])

    async def test_targeted_recapture_preserves_before(self):
        path = self.manifest()
        async def capture(name, **kwargs):
            await self.command(name, **kwargs)
            write_test_png(self.image, 2, 2, bytes(12))
            return "Exit code: 0"
        self.config.update(screen_ids=["dark"], capture_cmd="fixture", before_manifest=path, after_manifest=path)
        pairs = await spot_verify(self.config, {"call_tool": capture})
        self.assertEqual(self.commands, ["fixture --only dark"])
        self.assertEqual(pairs[0]["diff"]["changed_ratio"], 1.0)
        self.assertTrue((self.root / "art/spot-verify.md").exists())
