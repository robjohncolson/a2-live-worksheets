"""Unit tests for build_packet_map.py and split_packet_scan.py using synthetic PDFs."""
from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest

import pymupdf

TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(TESTS_DIR)
sys.path.insert(0, os.path.join(REPO_ROOT, "tools"))

import build_packet_map as bpm  # noqa: E402
import split_packet_scan as sps  # noqa: E402

SYNTHETIC_TEX = r"""
\packethead{Lesson 2-1}{Vertex Form}
\wspart{Example 5}{Write an Equation}
Example text.
\wspart{Try It 1}{Identify Vertex}
Find the vertex.
\tnote{TE answer: (3, -2)}
\wspart{Try It 5}{Write Transformed Equation}
Write the equation.
\tnote{TE answers. a. $j(x)=(x-2)^2-5$}
\wspart{Practice}{Reflect and expand}
Practice text.
\ixlrow{KQL $\bigstar$}{Transformations of quadratic functions}{Quiz 1}
"""


def _make_packet_pages(doc: pymupdf.Document, student_label: str = ""):
    p1 = doc.new_page(width=612, height=792)
    p1.insert_text((300, 36), f"Name: {student_label}", fontsize=12)
    p1.insert_text((40, 120), "Example 5: Write an Equation", fontsize=12)
    p1.insert_text((40, 360), "Try It 1: Identify Vertex", fontsize=12)
    p1.insert_text((60, 400), f"Work for {student_label}: (3, -2)", fontsize=11)

    p2 = doc.new_page(width=612, height=792)
    p2.insert_text((40, 60), "Try It 5: Write Transformed Equation", fontsize=12)
    p2.insert_text((60, 110), f"Work for {student_label}: j(x) = (x-2)^2 - 5", fontsize=11)
    p2.insert_text((40, 480), "Practice: Reflect and expand", fontsize=12)


class TestPacketMapAndScanSplit(unittest.TestCase):
    def test_parses_real_2_1_fast_tex_if_present(self):
        real_tex = os.path.abspath(os.path.join(REPO_ROOT, "..", "Lesson_planning", "a2_2-1_fast.tex"))
        if os.path.exists(real_tex):
            parsed = bpm.parse_packet_tex(real_tex)
            self.assertTrue(any(t["n"] == 5 for t in parsed["tryIts"]))
            self.assertTrue(any(s["code"] == "KQL" for s in parsed["ixlSkills"]))

    def test_build_map_and_split_bulk_scan_with_anonymized_export(self):
        with tempfile.TemporaryDirectory() as tmp:
            tex_path = os.path.join(tmp, "a2_2-1_fast.tex")
            template_pdf = os.path.join(tmp, "a2_2-1_fast.pdf")
            scan_pdf = os.path.join(tmp, "scan_C.pdf")
            out_dir = os.path.join(tmp, "evidence")
            gemini_dir = os.path.join(tmp, "gemini_upload")

            with open(tex_path, "w", encoding="utf-8") as f:
                f.write(SYNTHETIC_TEX)

            tpl = pymupdf.open()
            _make_packet_pages(tpl, "_____")
            tpl.save(template_pdf)
            tpl.close()

            pmap = bpm.build_packet_map("2-1", tex_path, template_pdf)
            self.assertEqual(pmap["schemaVersion"], "a2-packet-map/v1")
            self.assertEqual(pmap["pageCount"], 2)
            self.assertEqual(len(pmap["tryIts"]), 2)
            ti5 = next(t for t in pmap["tryIts"] if t["n"] == 5)
            self.assertEqual(ti5["page"], 2)
            self.assertGreater(ti5["bbox"]["y1"], ti5["bbox"]["y0"])
            self.assertLess(ti5["bbox"]["y1"], 0.7)  # stops before Practice heading

            scan = pymupdf.open()
            _make_packet_pages(scan, "Sample One")
            _make_packet_pages(scan, "Sample Two")
            scan.save(scan_pdf)
            scan.close()

            res = sps.split_and_crop_scan(
                scan_pdf, pmap, out_dir,
                dpi=100, export_gemini_dir=gemini_dir, section="C", quiz_date="2026-12-04",
            )
            self.assertTrue(res["ok"])
            self.assertEqual(res["packetCount"], 2)
            self.assertEqual(res["warnings"], [])

            self.assertTrue(os.path.exists(os.path.join(out_dir, "packet_01", "name.png")))
            self.assertTrue(os.path.exists(os.path.join(out_dir, "packet_02", "TI-5.png")))
            self.assertTrue(os.path.exists(os.path.join(gemini_dir, "S01_TI5.png")))
            self.assertTrue(os.path.exists(os.path.join(gemini_dir, "S02_TI5.png")))
            self.assertTrue(os.path.exists(os.path.join(gemini_dir, "PROMPT.md")))
            self.assertTrue(os.path.exists(os.path.join(out_dir, "DO_NOT_UPLOAD_anonymize-map.json")))

            prompt_txt = open(os.path.join(gemini_dir, "PROMPT.md"), encoding="utf-8").read()
            self.assertIn("a2-tryit-vision/v1", prompt_txt)
            self.assertNotIn("Sample One", prompt_txt)
            self.assertNotIn("Sample Two", prompt_txt)

            anon_map = json.load(open(os.path.join(out_dir, "DO_NOT_UPLOAD_anonymize-map.json"), encoding="utf-8"))
            self.assertIn("S01", anon_map)
            self.assertIn("5", anon_map["S01"]["crops"])


if __name__ == "__main__":
    unittest.main()
