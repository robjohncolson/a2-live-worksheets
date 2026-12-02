"""build_packet_map.py -- Parse fast-packet LaTeX + compiled PDF into data/packet-maps/<lesson>.json.

Usage:
    python tools/build_packet_map.py --lesson 2-1 [--tex PATH] [--pdf PATH] [--out PATH]

ASCII only. LF line endings.
"""
from __future__ import annotations

import argparse
import json
import os
import re
from typing import Optional

import pymupdf

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(SCRIPT_DIR)
DEFAULT_LESSON_PLANNING = os.path.abspath(os.path.join(REPO_ROOT, "..", "Lesson_planning"))


def read_brace_group(src: str, open_idx: int) -> tuple[str, int] | None:
    """Read a balanced {...} group starting at open_idx; return (inner_text, close_idx)."""
    if open_idx >= len(src) or src[open_idx] != "{":
        return None
    depth = 0
    i = open_idx
    while i < len(src):
        ch = src[i]
        if ch == "\\" and i + 1 < len(src):
            i += 2
            continue
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return src[open_idx + 1 : i], i
        i += 1
    return None


def find_command_args(src: str, command: str, arg_count: int) -> list[dict]:
    """Locate all \\command{...}{...} occurrences with balanced brace handling."""
    out = []
    token = "\\" + command
    pos = 0
    while pos < len(src):
        idx = src.find(token, pos)
        if idx < 0:
            break
        after = src[idx + len(token) : idx + len(token) + 1]
        if after.isalpha():
            pos = idx + len(token)
            continue
        cursor = idx + len(token)
        args = []
        ok = True
        for _ in range(arg_count):
            while cursor < len(src) and src[cursor].isspace():
                cursor += 1
            grp = read_brace_group(src, cursor)
            if not grp:
                ok = False
                break
            args.append(grp[0])
            cursor = grp[1] + 1
        if ok:
            out.append({"index": idx, "endIdx": cursor, "args": args})
            pos = cursor
        else:
            pos = idx + len(token)
    return out


def _clean_tex(text: str) -> str:
    s = re.sub(r"\\blank\[[^\]]*\]", "____", text or "")
    s = re.sub(r"\\lines\[[^\]]*\]", "", s)
    s = re.sub(r"\\quad|\\qquad", "  ", s)
    s = re.sub(r"\\textbf\{([^}]*)\}", r"\1", s)
    s = re.sub(r"\\emph\{([^}]*)\}", r"\1", s)
    s = s.replace("\\\\", "\n")
    s = re.sub(r"[ \t]+", " ", s)
    return s.strip()


def parse_packet_tex(tex_path: str) -> dict:
    """Extract Try-Its, TE answer keys, rubric notes, and IXL skills from a fast-packet .tex."""
    with open(tex_path, "r", encoding="utf-8") as f:
        src = f.read()

    wsparts = find_command_args(src, "wspart", 2)
    try_its = []
    other_headings = []

    for i, part in enumerate(wsparts):
        label = part["args"][0].strip()
        title = _clean_tex(part["args"][1])
        m = re.match(r"^Try\s+It\s+(\d+[a-z]?)$", label, re.IGNORECASE)
        if not m:
            other_headings.append(label)
            continue

        raw_num = m.group(1)
        num: int | str = int(raw_num) if raw_num.isdigit() else raw_num
        end_doc = src.find("\\end{document}", part["endIdx"])
        next_start = wsparts[i + 1]["index"] if i + 1 < len(wsparts) else (end_doc if end_doc > 0 else len(src))
        block = src[part["endIdx"] : next_start]

        tnotes = [_clean_tex(t["args"][0]) for t in find_command_args(block, "tnote", 1)]
        ans_vals = [_clean_tex(a["args"][1]) for a in find_command_args(block, "ans", 2)]
        teacher_comments = [
            re.sub(r"^\s*%\s*Teacher note:\s*", "", line, flags=re.IGNORECASE).strip()
            for line in block.splitlines()
            if re.match(r"^\s*%\s*Teacher note:", line, flags=re.IGNORECASE)
        ]

        answers = [x for x in (ans_vals + tnotes) if x]
        try_its.append({
            "n": num,
            "label": label,
            "title": title,
            "answerKey": " | ".join(answers),
            "rubricNotes": " ".join(teacher_comments).strip(),
        })

    ixl_skills = []
    for row in find_command_args(src, "ixlrow", 3):
        raw_code = row["args"][0]
        cm = re.search(r"\b([A-Z0-9]{3})\b", raw_code)
        ixl_skills.append({
            "code": cm.group(1) if cm else _clean_tex(raw_code),
            "title": _clean_tex(row["args"][1]),
            "starred": "bigstar" in raw_code,
        })

    return {"tryIts": try_its, "ixlSkills": ixl_skills, "allWspartLabels": [w["args"][0].strip() for w in wsparts]}


def locate_pdf_regions(pdf_path: Optional[str], try_its: list[dict], all_labels: list[str]) -> tuple[int, dict, list[dict]]:
    """Locate normalized 0..1 page coordinates for Name header and each Try-It in compiled PDF."""
    default_name = {"page": 1, "x0": 0.42, "y0": 0.02, "x1": 0.98, "y1": 0.12}
    if not pdf_path or not os.path.exists(pdf_path):
        enriched = []
        for idx, ti in enumerate(try_its):
            enriched.append({
                **ti,
                "page": idx + 1,
                "bbox": {"x0": 0.04, "y0": 0.05, "x1": 0.96, "y1": 0.55},
            })
        return max(1, len(try_its)), default_name, enriched

    doc = pymupdf.open(pdf_path)
    try:
        page_count = len(doc)
        name_box = dict(default_name)
        if page_count > 0:
            p0 = doc.load_page(0)
            pw, ph = p0.rect.width, p0.rect.height
            hits = p0.search_for("Name")
            if hits:
                r = hits[0]
                name_box = {
                    "page": 1,
                    "x0": round(max(0.0, (r.x0 - 8) / pw), 4),
                    "y0": round(max(0.0, (r.y0 - 8) / ph), 4),
                    "x1": 0.98,
                    "y1": round(min(1.0, (r.y1 + 14) / ph), 4),
                }

        # Find vertical positions of all wspart headings on each page to bound Try-It boxes
        headings_by_page: dict[int, list[tuple[float, str]]] = {}
        for pno in range(page_count):
            page = doc.load_page(pno)
            ph = page.rect.height
            page_hits = []
            for lbl in all_labels:
                for rect in page.search_for(lbl):
                    page_hits.append((rect.y0 / ph, lbl))
            page_hits.sort(key=lambda x: x[0])
            headings_by_page[pno + 1] = page_hits

        enriched = []
        for ti in try_its:
            label = ti["label"]
            found_page = 1
            y0 = 0.05
            y1 = 0.95
            for pno in range(page_count):
                page = doc.load_page(pno)
                ph = page.rect.height
                hits = page.search_for(label)
                if hits:
                    found_page = pno + 1
                    y0 = max(0.02, (hits[0].y0 - 8) / ph)
                    later = [y for (y, lbl) in headings_by_page.get(found_page, []) if y > (hits[0].y0 / ph) + 0.03 and lbl != label]
                    if later:
                        y1 = min(0.97, max(y0 + 0.12, later[0] - 0.015))
                    else:
                        y1 = 0.96
                    break
            enriched.append({
                "n": ti["n"],
                "title": ti["title"],
                "page": found_page,
                "bbox": {"x0": 0.03, "y0": round(y0, 4), "x1": 0.97, "y1": round(y1, 4)},
                "answerKey": ti["answerKey"],
                "rubricNotes": ti["rubricNotes"],
            })
        return page_count, name_box, enriched
    finally:
        doc.close()


def build_packet_map(lesson: str, tex_path: str, pdf_path: Optional[str] = None) -> dict:
    """Build an a2-packet-map/v1 dictionary from LaTeX + optional compiled PDF."""
    parsed = parse_packet_tex(tex_path)
    page_count, name_box, try_its = locate_pdf_regions(pdf_path, parsed["tryIts"], parsed["allWspartLabels"])
    return {
        "schemaVersion": "a2-packet-map/v1",
        "lesson": str(lesson).strip(),
        "texPath": tex_path,
        "pdfPath": pdf_path,
        "pageCount": page_count,
        "nameHeaderBox": name_box,
        "tryIts": try_its,
        "ixlSkills": parsed["ixlSkills"],
    }


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="Build a2-packet-map/v1 JSON from fast-packet LaTeX + PDF.")
    p.add_argument("--lesson", required=True, help="Lesson key, e.g. 2-1")
    p.add_argument("--tex", default=None, help="Path to a2_<L>_fast.tex")
    p.add_argument("--pdf", default=None, help="Path to compiled a2_<L>_fast.pdf")
    p.add_argument("--out", default=None, help="Output JSON path (default: data/packet-maps/<L>.json)")
    args = p.parse_args(argv)

    lesson = args.lesson.strip()
    tex_path = args.tex or os.path.join(DEFAULT_LESSON_PLANNING, f"a2_{lesson}_fast.tex")
    pdf_path = args.pdf or os.path.join(DEFAULT_LESSON_PLANNING, f"a2_{lesson}_fast.pdf")
    out_path = args.out or os.path.join(REPO_ROOT, "data", "packet-maps", f"{lesson}.json")

    if not os.path.exists(tex_path):
        raise SystemExit(f"TeX file not found: {tex_path}")

    pmap = build_packet_map(lesson, tex_path, pdf_path if os.path.exists(pdf_path) else None)
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(pmap, f, indent=2)
        f.write("\n")

    print(json.dumps({
        "ok": True,
        "out": out_path,
        "lesson": lesson,
        "pageCount": pmap["pageCount"],
        "tryItCount": len(pmap["tryIts"]),
        "ixlCount": len(pmap["ixlSkills"]),
    }))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
