"""split_packet_scan.py -- Split bulk scanned packet PDF into per-student Try-It PNG crops.

Supports --export-gemini-web to emit anonymized S01_TI<n>.png files + PROMPT.md
with zero PII leaving the local computer (reverse map stays in DO_NOT_UPLOAD_anonymize-map.json).

ASCII only. LF line endings.
"""
from __future__ import annotations

import argparse
import json
import os
from typing import Optional

import pymupdf
from PIL import Image


def _crop_page_region(page: pymupdf.Page, bbox: dict, out_path: str, dpi: int = 180) -> str:
    rect = page.rect
    clip = pymupdf.Rect(
        rect.x0 + bbox["x0"] * rect.width,
        rect.y0 + bbox["y0"] * rect.height,
        rect.x0 + bbox["x1"] * rect.width,
        rect.y0 + bbox["y1"] * rect.height,
    )
    pix = page.get_pixmap(dpi=dpi, clip=clip)
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    img = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)
    img.save(out_path, format="PNG")
    return out_path


def _build_anonymized_prompt(packet_map: dict, section: str, quiz_date: str, try_its: list[dict]) -> str:
    lesson = packet_map.get("lesson", "")
    ti_nums = [ti["n"] for ti in try_its]
    key_lines = "\n".join(
        f"  - Try It {ti['n']} ({ti.get('title', '')}): {ti.get('answerKey') or '[See key]'}"
        for ti in try_its
    )
    return (
        "Grade the uploaded student Try-It image crops on accuracy AND depth of mathematical work "
        "using the 0-10 rubric, and return structured JSON matching schema `a2-tryit-vision/v1`.\n\n"
        f"- Section: {section}\n"
        f"- Lesson: {lesson}\n"
        f"- Quiz / Due Date: {quiz_date}\n"
        f"- Try-It(s): {', '.join(f'Try It {n}' for n in ti_nums)}\n"
        f"- Answer Keys:\n{key_lines}\n\n"
        "=== 0-10 RUBRIC ===\n"
        "- 10: Correct answer AND complete work/reasoning.\n"
        "- 9: Correct answer + complete work, minor notation slip.\n"
        "- 8: Strong complete work with 1 minor arithmetic/sign error, OR correct answer with thin work.\n"
        "- 6-7: Meaningful partial setup/work with conceptual/algebraic error.\n"
        "- 3-5: Minimal relevant setup; mostly incorrect.\n"
        "- 1-2: Barely started.\n"
        "- 0 (missing: true): Blank Try-It box or no attempt.\n\n"
        "=== STRICT RULES ===\n"
        "1. Each uploaded image is named `S<NN>_TI<K>.png`. Set `rawName` to the exact anonymous ID "
        "(`S01`, `S02`, ...) and `photoRef` to the exact filename (`S01_TI5.png`). Do not infer real names.\n"
        "2. Never invent unseen steps. Flag blurry/cut-off work with confidence: \"low\" and \"needs-teacher-look\".\n"
        "3. Return ONLY one fenced ```json block matching `a2-tryit-vision/v1` with `captureMode: \"pdf-crop\"` "
        "followed by a short Teacher Quick-Check Table for flagged/low-confidence items.\n\n"
        "```json\n"
        + json.dumps({
            "schemaVersion": "a2-tryit-vision/v1",
            "captureMode": "pdf-crop",
            "section": section,
            "lesson": lesson,
            "quizDate": quiz_date,
            "tryIts": ti_nums,
            "entries": [{
                "photoRef": "S01_TI5.png",
                "rawName": "S01",
                "tryIt": ti_nums[0] if ti_nums else 1,
                "score": 8,
                "missing": False,
                "accuracy": "minor-error",
                "workDepth": "full",
                "confidence": "high",
                "flags": [],
                "rationale": "1-2 concise sentences citing observed work vs. key.",
                "misconception": None,
                "studentFeedback": None,
            }],
        }, indent=2)
        + "\n```\n"
    )


def split_and_crop_scan(
    scan_pdf_path: str,
    packet_map: dict,
    out_dir: str,
    *,
    dpi: int = 180,
    export_gemini_dir: Optional[str] = None,
    section: str = "C",
    quiz_date: str = "",
) -> dict:
    """Split a bulk scanned PDF into per-student name + Try-It PNG crops."""
    page_count = max(1, int(packet_map.get("pageCount") or 1))
    name_box = packet_map.get("nameHeaderBox") or {"page": 1, "x0": 0.4, "y0": 0.02, "x1": 0.98, "y1": 0.12}
    try_its = packet_map.get("tryIts") or []

    os.makedirs(out_dir, exist_ok=True)
    doc = pymupdf.open(scan_pdf_path)
    warnings = []
    packets = []
    anonymize_map = {}

    try:
        total_pages = len(doc)
        if total_pages % page_count != 0:
            warnings.append(
                f"Scan page count {total_pages} is not an exact multiple of packet pageCount {page_count}; trailing pages ignored."
            )
        num_packets = total_pages // page_count
        if export_gemini_dir:
            os.makedirs(export_gemini_dir, exist_ok=True)

        for idx in range(num_packets):
            packet_num = idx + 1
            anon_id = f"S{packet_num:02d}"
            pkt_dir = os.path.join(out_dir, f"packet_{packet_num:02d}")
            base_page = idx * page_count

            name_page_idx = base_page + max(0, int(name_box.get("page", 1)) - 1)
            name_crop = _crop_page_region(doc.load_page(name_page_idx), name_box, os.path.join(pkt_dir, "name.png"), dpi=dpi)

            crops = {}
            for ti in try_its:
                ti_num = ti["n"]
                ti_page_idx = base_page + max(0, int(ti.get("page", 1)) - 1)
                crop_path = _crop_page_region(
                    doc.load_page(ti_page_idx),
                    ti["bbox"],
                    os.path.join(pkt_dir, f"TI-{ti_num}.png"),
                    dpi=dpi,
                )
                crops[str(ti_num)] = crop_path
                if export_gemini_dir:
                    anon_file = os.path.join(export_gemini_dir, f"{anon_id}_TI{ti_num}.png")
                    Image.open(crop_path).save(anon_file, format="PNG")

            packets.append({"packetIndex": packet_num, "anonId": anon_id, "nameCrop": name_crop, "crops": crops})
            anonymize_map[anon_id] = {"packetIndex": packet_num, "nameCrop": name_crop, "crops": crops}

        map_path = None
        prompt_path = None
        if export_gemini_dir:
            map_path = os.path.join(out_dir, "DO_NOT_UPLOAD_anonymize-map.json")
            with open(map_path, "w", encoding="utf-8") as f:
                json.dump(anonymize_map, f, indent=2)
                f.write("\n")
            prompt_path = os.path.join(export_gemini_dir, "PROMPT.md")
            with open(prompt_path, "w", encoding="utf-8") as f:
                f.write(_build_anonymized_prompt(packet_map, section, quiz_date, try_its))

        return {
            "ok": True,
            "packetCount": len(packets),
            "packets": packets,
            "anonymizeMapPath": map_path,
            "promptPath": prompt_path,
            "warnings": warnings,
        }
    finally:
        doc.close()


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="Split bulk packet scan PDF into per-student Try-It PNG crops.")
    p.add_argument("--scan", required=True, help="Bulk scanned PDF path.")
    p.add_argument("--map", required=True, help="Packet map JSON (a2-packet-map/v1).")
    p.add_argument("--out-dir", required=True, help="Output directory for evidence crops.")
    p.add_argument("--section", default="C", help="Section letter (C, D, G).")
    p.add_argument("--date", default="", help="Quiz/due date (YYYY-MM-DD).")
    p.add_argument("--export-gemini-web", default=None, help="Optional dir for anonymized S01_TI*.png + PROMPT.md.")
    p.add_argument("--dpi", type=int, default=180)
    args = p.parse_args(argv)

    with open(args.map, "r", encoding="utf-8") as f:
        pmap = json.load(f)

    res = split_and_crop_scan(
        args.scan,
        pmap,
        args.out_dir,
        dpi=args.dpi,
        export_gemini_dir=args.export_gemini_web,
        section=args.section,
        quiz_date=args.date,
    )
    print(json.dumps({
        "ok": res["ok"],
        "packetCount": res["packetCount"],
        "anonymizeMapPath": res["anonymizeMapPath"],
        "promptPath": res["promptPath"],
        "warnings": res["warnings"],
    }))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
