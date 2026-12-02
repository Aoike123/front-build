import unittest

from skills.frontbuild.engine.scoring import (DIMENSIONS, build_semantic_slices, compute_pruning_plan,
                                 compute_round_score, normalize_weights)


def screen(name, theme="dark", domain="canvas", shell="web", viewport="1280x720"):
    return dict(screen_id=name, shell=shell, domain=domain, theme=theme, viewport=viewport, path=name+".png")


def visual(sid, score, cap=False, flaws=None):
    return dict(dict.fromkeys(DIMENSIONS, score), screen_id=sid, cap_triggered=cap, flaws=flaws or [],
                zones_inspected={"main": "visible"}, strengths=[], cited_rules=["craft-floor"])


class ScoreTests(unittest.TestCase):
    def setUp(self):
        self.screens = [screen("dark"), screen("light", "light")]
        self.manifest = {"screens": self.screens}

    def card(self, issues=(), values=(10, 10), **kwargs):
        verdicts = [{"screen_id": s["screen_id"], "micro_score": v, "status": "pass", "summary": ""}
                    for s, v in zip(self.screens, values)]
        return compute_round_score(self.manifest, ["P2"], p2_traced=[{"screen_verdicts": verdicts},
                                   {"traced_defects": list(issues)}], **kwargs)

    def issue(self, severity, origin="product", name="d"):
        return dict(defect_id=name, screen_ids=["dark"], severity=severity, origin=origin,
                    summary=name, file_line="src/Card.tsx:42", zone="rail", fix_hint="realign", rule_tag="micro")

    def test_semantic_slices(self):
        screens = [screen("%s-%s-%d-%s" % (domain, shell, v, theme), theme, domain, shell, str(v))
                   for domain in ("canvas", "settings") for shell in ("web", "dsh")
                   for v in range(3) for theme in ("dark", "light")]
        small = build_semantic_slices(screens, 6)
        for batch in small:
            self.assertEqual(len(batch["domains"]), 1)
            self.assertEqual(len(batch["screens"]), 6)
            ids = batch["screen_ids"]
            self.assertTrue(all(s.replace("-dark", "-light") in ids for s in ids))
        self.assertEqual(len(build_semantic_slices(screens, 12)), 2)
        self.assertEqual(build_semantic_slices(list(reversed(screens)), 6), small)
        states = [screen("%s-%s" % (state, theme), theme) for state in range(6) for theme in ("dark", "light")]
        for batch in build_semantic_slices(states, 4):
            self.assertEqual(len(batch["screens"]), 4)
            self.assertTrue(all(s.replace("-dark", "-light") in batch["screen_ids"] for s in batch["screen_ids"]))
        sparse = [screen("a-dark", "dark", "assets"), screen("a-light", "light", "assets"),
                  screen("s-dark", "dark", "skills"), screen("o-dark", "dark", "overlays")]
        packed = build_semantic_slices(sparse, 10)
        self.assertEqual(len(packed), 1)
        self.assertEqual(packed[0]["domains"], ["assets", "overlays", "skills"])

    def test_weights(self):
        self.assertEqual(normalize_weights(["P2", "P1"]), {"P1": .6364, "P2": .3636})
        self.assertEqual(normalize_weights(["P2", "P1"], "B"), {"P1": .625, "P2": .375})
        panels = ["P1", "P2", "P3", "P4", "P5"]
        self.assertEqual(list(normalize_weights(panels).values()), [.35, .20, .20, .15, .10])
        self.assertEqual(normalize_weights(panels, "B")["P5"], .25)
        self.assertAlmostEqual(sum(normalize_weights(panels[:-1]).values()), 1)

    def test_caps_and_fixture_origin(self):
        for issues, limit in (([self.issue("P0")], 7.9), ([self.issue("P1")], 9.2),
                              ([self.issue("P1"), self.issue("P1", name="other")], 8.7)):
            self.assertEqual(self.card(issues)["screens"][0]["composite"], limit)
        self.assertEqual(self.card([self.issue("P0")])["global_average"], 8.49)
        card = self.card([self.issue("P0", "fixture")])
        self.assertEqual(card["global_average"], 10)
        self.assertEqual(card["fixture_p0"], 1)
        self.assertEqual(card["product_issues"], [])
        self.assertFalse(card["stop_gate_passed"])
        unknown = self.card([self.issue("P0", "unknown")])
        self.assertEqual((unknown["product_p0"], unknown["unknown_p0"]), (0, 1))
        self.assertEqual(unknown["global_average"], 10)
        self.assertFalse(unknown["stop_gate_passed"])
        fp = self.card([self.issue("P0", "false_positive")])
        self.assertEqual((fp["product_p0"], fp["fixture_p0"], fp["unknown_p0"], fp["false_positive_count"]), (0, 0, 0, 1))
        self.assertEqual(fp["global_average"], 10)
        self.assertTrue(fp["stop_gate_passed"])
        self.assertEqual(compute_pruning_plan(fp, [])["pruned_panels"], ["P2"])

    def test_visual_calibration_and_severity(self):
        flaw = dict(detail="Unreadable", severity="P0", zone="rail", rule_tag="craft-floor")
        slices = [{"screens": [visual("dark", 10, True, [flaw]), visual("light", 5)]}]
        card = compute_round_score(self.manifest, ["P1"], slices,
                                   calibration={"adjustments": [{"screen_id": "light", "delta": 8}]})
        self.assertEqual(card["screens"][0]["panel_scores"]["P1"], 8.6)
        self.assertEqual(card["screens"][0]["composite"], 7.9)
        self.assertEqual(card["screens"][1]["composite"], 6.5)

    def test_probe_and_flow_mapping(self):
        for panel, mapping, field, key in (("P3", "mapped_lifecycle_probes", "probe_results", "probe_id"),
                                            ("P4", "mapped_motion_probes", "probe_results", "probe_id"),
                                            ("P5", "mapped_flows", "flow_results", "flow_id")):
            self.screens[1][mapping] = ["fallback"]
            data = {field: [{key: "observed", "mapped_screens": ["dark"], "score": 8}],
                    "issues": [], "dimension_score": 9}
            card = compute_round_score(self.manifest, [panel], **{panel.lower(): data})
            self.assertEqual([r["composite"] for r in card["screens"]], [8, 9])
        with self.assertRaises(ValueError):
            compute_round_score(self.manifest, ["P1"])

    def test_gate_parity_history(self):
        card = self.card(values=(9.1, 10), prev_scorecard={"global_average": 9.4}, history_avgs=[9.5, 9.52])
        self.assertTrue(card["stop_gate_passed"])
        self.assertTrue(card["parity_warning"])
        self.assertEqual(card["parity_delta"], -.9)
        self.assertEqual(card["delta"], .15)
        self.assertTrue(card["plateau_triggered"])
        self.assertEqual(card["pass_count"], 1)
        self.assertFalse(self.card(values=(9.1, 10), stop_gate={"mode": "per_screen"})["stop_gate_passed"])
        self.assertFalse(self.card(history_avgs=[9.93, 9.98])["plateau_triggered"])
        self.assertTrue(self.card(values=(9, 9), history_avgs=[9.9, 9.92])["plateau_triggered"])

    def test_pruning(self):
        self.screens[0]["source_paths"] = ["src/Card.tsx"]
        card = self.card()
        for path in ("src/styles/card.css", "tokens.css", "src\\primitives\\Card.tsx"):
            result = compute_pruning_plan(card, [path])
            self.assertTrue(result["shared_layer_touched"])
            self.assertEqual((result["pruned_screens"], result["pruned_panels"]), ([], []))
        self.assertEqual(compute_pruning_plan(card, [])["pruned_panels"], ["P2"])
        result = compute_pruning_plan(card, ["src/Card.tsx"], {"unexpected_regressions": ["light"]})
        self.assertEqual(result["pruned_screens"], [])
        self.assertEqual(compute_pruning_plan(self.card([self.issue("P1")]), [])["pruned_screens"], ["light"])
