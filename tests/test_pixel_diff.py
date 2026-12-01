import shutil
import struct
import tempfile
import unittest
import zlib
from pathlib import Path

from skills.frontbuild.engine.pixel_diff import (check_png_sanity, compare_rounds, decode_png,
                                    diff_png_pair, write_test_png)


def chunk(tag, body):
    return struct.pack(">I", len(body)) + tag + body + struct.pack(">I", zlib.crc32(tag + body))


def png(width, height, color, scanlines, palette=b""):
    header = struct.pack(">IIBBBBB", width, height, 8, color, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + (chunk(b"PLTE", palette) if palette else b"")
            + chunk(b"IDAT", zlib.compress(scanlines)) + chunk(b"IEND", b""))


class PixelTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def test_color_types(self):
        for color, row, expected in ((0, [7, 23], [7]*3 + [23]*3), (2, list(range(6)), list(range(6))),
                                     (3, [1, 0], [3, 4, 5, 0, 1, 2]),
                                     (4, [7, 252, 23, 120], [7]*3 + [23]*3),
                                     (6, list(range(8)), [0, 1, 2, 4, 5, 6])):
            with self.subTest(color=color):
                p = self.root / "color.png"
                p.write_bytes(png(2, 1, color, bytes([0] + row), bytes(range(6)) if color == 3 else b""))
                self.assertEqual(decode_png(p), {"width": 2, "height": 1, "color_type": color,
                                                 "bit_depth": 8, "rgb": bytes(expected)})

    def test_all_filters(self):
        # Each reconstructed grayscale row is [10, 30, 20]; includes wrapping,
        # an upper-left predictor and nonzero prior-row values.
        rows = bytes([0, 10, 30, 20, 1, 10, 20, 246, 2, 0, 0, 0,
                      3, 5, 10, 251, 4, 0, 0, 0])
        path = self.root / "filters.png"
        path.write_bytes(png(3, 5, 0, rows))
        self.assertEqual(decode_png(path)["rgb"], bytes([10]*3 + [30]*3 + [20]*3)*5)

    def test_sanity_and_corruption(self):
        p, q, bad, missing = (self.root / k for k in ("a.png", "b.png", "bad", "missing"))
        write_test_png(p, 3, 1, bytes([255, 0, 0])*3)
        shutil.copyfile(p, q)
        for invalid in (b"?", p.read_bytes()[:-2], p.read_bytes()[:-1] + b"!"):
            bad.write_bytes(invalid)
            with self.assertRaises(ValueError):
                decode_png(bad)
        report = check_png_sanity([p, q, bad, missing])
        self.assertEqual(report["blank"], [str(p), str(q)])
        self.assertEqual(report["duplicate_groups"], [[str(p), str(q)]])
        self.assertEqual(report["corrupt"], [str(bad)])
        self.assertEqual(report["missing"], [str(missing)])

    def test_pixel_tolerance_and_classification(self):
        a, b, c = [self.root / n for n in ("a", "b", "c")]
        write_test_png(a, 2, 2, bytes(12))
        write_test_png(b, 2, 2, bytes([5, 0, 0, 4] + [0]*8))
        write_test_png(c, 1, 1, bytes(3))
        result = diff_png_pair(a, b)
        self.assertEqual((result["changed_ratio"], result["mean_abs_delta"]), (.25, .75))
        self.assertEqual(diff_png_pair(a, c)["changed_ratio"], 1)
        report = compare_rounds({"still": a, "unplanned": a, "gone": b},
                                {"still": a, "unplanned": b, "new": c}, ["still"])
        self.assertEqual(report["unexpected_regressions"], ["unplanned"])
        self.assertEqual(report["no_effect_warnings"], ["still"])
        self.assertEqual(report["added_screens"], ["new"])
        self.assertEqual(report["removed_screens"], ["gone"])
