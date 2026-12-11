"""makeup_templates.py -- deterministic text for make-up columns and Make-up Pages.

Renders column titles, quiz descriptions and Make-up Page bodies from data/grading-rules.json
plus the per-lesson picks (data/a2-lesson-skills.json quizMakeup). No free-form text: the same
inputs always give byte-identical output, in every section. The only per-section inputs are
facts (the date the section took the quiz, and a section's Make-up Page link if it has one).

Quiz / Make-up Page wording follows the live 2-1 text finalized by Gradebook on 2026-12-05 (averaged SmartScore rule). Group Jam descriptions are unchanged.
Group Jam descriptions reuse schoology_sync_lib.assignment_description('ixl_engagement'),
the generator the push path already uses for new columns.

ASCII only. LF line endings.
"""
from __future__ import annotations

import difflib
import html
import re
from datetime import date
from html.parser import HTMLParser
from typing import Optional

SCHOOLOGY_BASE = "https://lynnschools.schoology.com"
LINK_ATTRS = 'target="_blank" rel="noreferrer noopener"'
_DOW = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]


def taken_label(iso_date: Optional[str]) -> Optional[str]:
    """'2026-11-17' -> 'Tue 11/17'."""
    if not iso_date:
        return None
    d = date.fromisoformat(str(iso_date))
    return f"{_DOW[d.weekday()]} {d.month}/{d.day}"


def _skill(code: str, catalog: dict) -> dict:
    s = catalog.get(code) or {}
    if not s.get("name") or not s.get("url"):
        raise KeyError(f"IXL code {code} has no name/url in the skills catalog")
    return s


def ixl_link(code: str, catalog: dict) -> str:
    s = _skill(code, catalog)
    return (f'<a href="{html.escape(s["url"], quote=True)}" {LINK_ATTRS}>'
            f'IXL {code}: {html.escape(s["name"], quote=False)}</a>')


def _first_paragraph(lesson: str, pick: dict, catalog: dict, threshold: int, taken: Optional[str]) -> str:
    codes = [str(c).upper() for c in pick["codes"]]
    head = f"{lesson} Lesson Quiz: {pick['topic']}"
    head += f", taken {taken}." if taken else "."
    if len(codes) == 1:
        s = _skill(codes[0], catalog)
        grade = (
            f"your make-up score is your SmartScore on IXL {codes[0]} "
            f"({html.escape(s['name'], quote=False)}), out of {threshold}, up to 100%."
        )
    else:
        grade = (
            f"your make-up score is the average of your SmartScores on these {len(codes)} skills, "
            f"out of {threshold}, up to 100%. For example, an average of 45 is 75%."
        )
    return (
        f'<p dir="ltr">{head} Raise your grade: {grade} '
        f"A skill you haven't practiced counts as 0. It replaces your quiz score only if it's higher. "
        f"Missed it? See Mr. Colson to make it up.</p>"
    )


def quiz_block(lesson: str, pick: dict, catalog: dict, *, threshold: int = 60, taken: Optional[str] = None) -> str:
    """The shared text block: first paragraph + IXL links (same in the description and the page)."""
    codes = [str(c).upper() for c in pick["codes"]]
    lines = [_first_paragraph(lesson, pick, catalog, threshold, taken)]
    if len(codes) == 1:
        lines.append(f'<p dir="ltr"><strong>Raise your grade on IXL:</strong> {ixl_link(codes[0], catalog)}</p>')
    else:
        lines.append('<p dir="ltr"><strong>Raise your grade on IXL:</strong></p>')
        lines.append("<ul>")
        lines.extend(f"<li>{ixl_link(c, catalog)}</li>" for c in codes)
        lines.append("</ul>")
    return "\n".join(lines)


def render_quiz_description(lesson: str, pick: dict, catalog: dict, section: str, *,
                            threshold: int = 60, taken_override: Optional[str] = None) -> str:
    taken = taken_override or taken_label((pick.get("taken") or {}).get(section))
    out = quiz_block(lesson, pick, catalog, threshold=threshold, taken=taken)
    page = (pick.get("makeupPages") or {}).get(section)
    if page:
        url = f"{SCHOOLOGY_BASE}/page/{page['nid']}"
        out += (f'\n<p dir="ltr"><strong>Make-up Page:</strong> <a href="{url}" {LINK_ATTRS}>'
                f'{html.escape(page["title"], quote=False)}</a></p>')
    return out


def render_makeup_page_body(lesson: str, pick: dict, catalog: dict, section: str, *,
                            threshold: int = 60, taken_override: Optional[str] = None) -> str:
    """A Make-up Page mirrors the quiz description's text block (rule quiz-makeup)."""
    taken = taken_override or taken_label((pick.get("taken") or {}).get(section))
    return quiz_block(lesson, pick, catalog, threshold=threshold, taken=taken)


def render_quiz_title(lesson: str) -> str:
    return f"{lesson} Lesson Quiz"


def legacy_title_suffix(codes: list[str], rules_doc: dict) -> str:
    p = next(r for r in rules_doc["rules"] if r["id"] == "no-naked-missing")["params"]
    return p["legacyTitleSuffix"].replace("{CODES}", p["legacyCodesJoiner"].join(c.upper() for c in codes))


def render_group_jam_title(code: str, catalog: dict, mmdd: str, *, legacy: bool = False,
                           rules_doc: Optional[dict] = None) -> str:
    s = _skill(code.upper(), catalog)
    title = f"IXL Group Jam {code.upper()}: {s['name']} ({mmdd})"
    if legacy:
        if rules_doc is None:
            raise ValueError("legacy titles need the rules doc")
        title += legacy_title_suffix([code], rules_doc)
    return title


def render_group_jam_description(code: str, catalog: dict, rules_doc: Optional[dict] = None) -> str:
    import schoology_sync_lib as lib  # local import keeps this module importable alone
    return lib.assignment_description(
        "ixl_engagement", ixl_codes=[code.upper()], catalog=catalog, mode="group-jam", rules_doc=rules_doc,
    )


# --------------------------------------------------------------------------- canonical compare

class _Lines(HTMLParser):
    BLOCK = {"p", "li", "div", "br", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "tr"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.lines: list[str] = []
        self.cur: list[str] = []
        self.href: Optional[str] = None
        self.link_text: list[str] = []

    def _flush(self):
        text = re.sub(r"\s+", " ", "".join(self.cur).replace("\xa0", " ")).strip()
        if text:
            self.lines.append(text)
        self.cur = []

    def handle_starttag(self, tag, attrs):
        if tag in self.BLOCK:
            self._flush()
        if tag == "a":
            self.href = dict(attrs).get("href") or ""
            self.link_text = []

    def handle_endtag(self, tag):
        if tag == "a" and self.href is not None:
            txt = re.sub(r"\s+", " ", "".join(self.link_text).replace("\xa0", " ")).strip()
            self.cur.append(f"[{txt}]({self.href.strip()})")
            self.href = None
            return
        if tag in self.BLOCK:
            self._flush()

    def handle_data(self, data):
        if self.href is not None:
            self.link_text.append(data)
        else:
            self.cur.append(data)

    def close(self):
        super().close()
        self._flush()


def canonical_lines(fragment: str) -> list[str]:
    """Text lines of an HTML fragment, links as [text](href); ignores markup and whitespace."""
    p = _Lines()
    p.feed(fragment or "")
    p.close()
    return p.lines


def diff_lines(expected_html: str, live_html: str) -> list[str]:
    """'-' = template line missing live, '+' = live line not in the template. Empty = match."""
    a, b = canonical_lines(expected_html), canonical_lines(live_html)
    if a == b:
        return []
    out = []
    for line in difflib.unified_diff(a, b, lineterm="", n=0):
        if line.startswith(("---", "+++", "@@")):
            continue
        out.append(line)
    return out
