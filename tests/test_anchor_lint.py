import json
import unittest

from skills.frontbuild.engine.anchor_lint import lint_style_anchor, sanitize_facts_for_blind_p1


class AnchorTests(unittest.TestCase):
    def test_pure_charter(self):
        text = "\n".join(["Use matte surfaces and a clear focus ring."] * 10)
        self.assertEqual(lint_style_anchor(text, "charter"), {
            "ok": True, "warnings": [], "errors": [], "line_count": 10, "path": "charter"})

    def test_leaks(self):
        for leak in ("src/", "nodes/", "components/", "card.tsx:12", ".vue", "x.svelte",
                     ".vw-panel", ".btn-", "--brand-accent", "#app-root", "C:\\source",
                     "/Users/me", "/home/dev", ">= 9.5", "≥ 9.5", "9.50", "target_score",
                     "stop gate", "目标分", "停线", "Round 3", "R10 8.23", "历史均分", "上轮"):
            with self.subTest(leak=leak):
                self.assertFalse(lint_style_anchor("Avoid " + leak)["ok"])

    def test_size_warnings(self):
        for text in ("", "\nshort\n\n", "\n".join(["x"] * 161)):
            self.assertTrue(lint_style_anchor(text)["warnings"])

    def test_fact_allowlist(self):
        secret = "R10 8.23"
        bad = dict.fromkeys(("file_line", "fix_hint", "source_paths", "target_score", "round_index",
                             "history_scores", "user_prompt", "origin_path"), secret)
        facts = sanitize_facts_for_blind_p1([dict(bad, summary="Clipped at src/Card.tsx:14 target_score=9.50",
                                                 screen_ids=["canvas"], severity="P1")],
                                           [{"notes": "Focus lost /home/user/project/file.js", "score": 7}])
        self.assertIn("Clipped", facts[0]["summary"])
        self.assertEqual(facts[1], {"notes": "Focus lost"})
        for word in list(bad) + ["src/", "9.50", "8.23"]:
            self.assertNotIn(word, json.dumps(facts))
