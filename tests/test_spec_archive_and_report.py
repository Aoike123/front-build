import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from skills.frontbuild.engine import load_manifest, read_json, write_json
from skills.frontbuild.engine.pixel_diff import write_test_png
from skills.frontbuild.engine.report_gen import (generate_round_report, generate_spot_verify_report,
                                     stage_images_to_artifact)
from skills.frontbuild.engine.scoring import compute_round_score
from skills.frontbuild.engine.spec_baseline import (archive_change_to_baseline, capture_dirty_snapshot, create_change,
                                        import_legacy_baseline, verify_dirty_protection)

SKILL = Path(__file__).resolve().parents[1] / "skills" / "frontbuild"


class BaselineTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.art = self.root / "artifacts with spaces"
        self.shots = self.root / "legacy"
        self.shots.mkdir()
        self.png = self.shots / "01-dsh-canvas-dark-1440x900.png"
        write_test_png(self.png, 2, 1, bytes(range(6)))
        self.anchor = self.root / "charter.md"
        self.anchor.write_text("Clear focus and matte surfaces.\n"*10, encoding="utf-8")

    def test_legacy_import(self):
        extra = self.shots / "02-web-voice-search-light-375x812.png"
        prefs = self.shots / "03-web-preferences-dark-1440x900.png"
        write_test_png(extra, 2, 1, bytes(range(6)))
        write_test_png(prefs, 2, 1, bytes(range(6)))
        result = import_legacy_baseline(self.root, self.anchor, self.anchor, self.anchor, self.shots)
        base = Path(result["baseline_dir"])
        manifest = load_manifest(base / "evidence_manifest.json")
        by_id = {s["screen_id"]: s for s in manifest["screens"]}
        row = by_id["01-dsh-canvas-dark-1440x900"]
        self.assertEqual([row[k] for k in ("shell", "domain", "theme", "viewport")], ["dsh", "canvas", "dark", "1440x900"])
        self.assertEqual(by_id["02-web-voice-search-light-375x812"]["domain"], "voice-search")
        self.assertEqual([by_id["03-web-preferences-dark-1440x900"][k] for k in ("domain", "profile")], ["settings", "B"])
        self.assertEqual(Path(row["path"]).read_bytes(), self.png.read_bytes())
        self.assertEqual(result["anchor_lint"]["warnings"], [])
        self.assertEqual(read_json(base.parent / "project_profile.json")["dirty_baseline_snapshot"], [])
        self.assertEqual((base / "style_anchor.md").read_bytes(), self.anchor.read_bytes().replace(b"\r\n", b"\n"))

    def test_transactional_archive_and_cleanup(self):
        import_legacy_baseline(self.root, self.anchor, self.anchor, shots_dir=self.shots)
        change = create_change(self.root, "change-a", "Proposal", "New spec item", "Tasks")
        for n in (1, 2, 3, 4):
            directory = change / "rounds" / ("r%d" % n)
            write_json(directory / "raw/P1.json", {})
            stage_images_to_artifact([str(self.png)], self.art, directory.name)
        final = change / "rounds/r3"
        new = final / "final.png"
        shutil.copyfile(self.png, new)
        result = archive_change_to_baseline(self.root, "change-a", final, "Next item", self.art)
        base = Path(result["baseline_dir"])
        self.assertEqual([p.name for p in (base / "shots").iterdir()], ["final.png"])
        self.assertTrue((base / "manifest.json").is_file())
        self.assertEqual((base / "remaining_roadmap.md").read_text(), "Next item")
        for r in ("r1", "r2"):
            self.assertFalse((change / "rounds" / r).exists())
            self.assertFalse((self.art / "frontbuild-shots" / r).exists())
        for r in ("r3", "r4"):
            self.assertTrue((change / "rounds" / r / "raw/P1.json").exists())
            self.assertTrue((self.art / "frontbuild-shots" / r / self.png.name).exists())
        archive_change_to_baseline(self.root, "change-a", final)
        spec = (base / "spec.md").read_text(encoding="utf-8")
        self.assertIn("matte surfaces", spec)
        self.assertRegex(spec, r"\d{4}-\d\d-\d\d · change-a")
        self.assertEqual(spec.count("New spec item"), 1)
        write_json(final / "evidence_manifest.json", {"screens": []})
        with self.assertRaises(ValueError):
            archive_change_to_baseline(self.root, "change-a", final)
        self.assertTrue((base / "shots/final.png").exists())

    def test_stage_collisions_and_reports(self):
        other = self.root / self.png.name
        write_test_png(other, 2, 1, bytes([255])*6)
        mapping = stage_images_to_artifact([str(self.png), str(other)], self.art, "r1")
        for p, staged in mapping.items():
            self.assertEqual(Path(p).read_bytes(), Path(staged).read_bytes())
            self.assertNotIn("\\", staged)
        manifest = import_legacy_baseline(self.root, self.anchor, shots_dir=self.shots)
        evidence = load_manifest(Path(manifest["baseline_dir"]) / "evidence_manifest.json")
        evidence.update(filmstrips=[str(self.png)], flow_shots=[str(other)])
        sid = evidence["screens"][0]["screen_id"]
        card = compute_round_score(evidence, ["P2"], p2_traced=[{"screen_verdicts": [{"screen_id": sid, "micro_score": 9.9}]}])
        report = generate_round_report(card, evidence, {"round_index": 2}, SKILL, self.art,
                                       history=[{"global_average": 9.1}])
        self.assertEqual([s for s in report.splitlines() if s.startswith("## ")], [
            "## 一、评审参考基准（Reference）", "## 二、本轮量化评分与实机对照（Scoring + Real Evidence）",
            "## 三、下一轮可执行迭代路径（Iteration Path）"])
        for text in ("carousel", "P4 Filmstrips", "P5 Flow shots", "frontbuild-shots/r2/",
                     "R1 9.10 → R2 9.90", "web-design-guidelines.md"):
            self.assertIn(text, report)
        spot = generate_spot_verify_report([dict(screen_id=sid, before=str(self.png), after=str(other))], self.art)
        for text in ("100.0000%", "Before", "After", "<!-- slide -->"):
            self.assertIn(text, spot)
        with self.assertRaises(ValueError):
            stage_images_to_artifact([str(self.png)], self.art, "../escape")

    @unittest.skipUnless(shutil.which("git"), "git needed for worktree integration")
    def test_dirty_protection_content_index_and_scope(self):
        def git(*args):
            subprocess.run(["git", "-C", str(self.root), *args], check=True, capture_output=True)
        git("init", "-q")
        git("add", self.anchor.name)
        git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "baseline")
        self.anchor.write_text("user edits", encoding="utf-8")
        baseline = capture_dirty_snapshot(self.root)
        (self.root / "owned").write_text("ok")
        self.assertTrue(verify_dirty_protection(self.root, baseline, ["owned"])["ok"])
        self.anchor.write_text("unexpected")
        (self.root / "leak").touch()
        result = verify_dirty_protection(self.root, baseline, ["owned"])
        self.assertEqual(result["modified_baseline"], ["charter.md"])
        self.assertEqual(result["outside_owned"], ["leak"])
        git("add", self.anchor.name)
        self.assertNotEqual(capture_dirty_snapshot(self.root), baseline)
