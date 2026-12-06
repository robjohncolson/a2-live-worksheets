#!/usr/bin/env python3
"""makeup_links_lint.py -- READ-ONLY IXL make-up links consistency check (spec L1-L15).

Checks the live Schoology inventory (assignment descriptions + Make-up Page bodies) against
Robert's decided rules (data/grading-rules.json), the recorded quiz picks (data/a2-lesson-skills.json
quizMakeup) and the deterministic templates (tools/makeup_templates.py).

Never writes to Schoology, the ledger or git. Reads no student rows (ledger columns only).
Output: counts, section letters, assignment titles, nids, URLs and teacher text only.

  python tools/makeup_links_lint.py --inventory roster-local/gradebook/lint/inventory-<date>.json
      [--snapshot snapshot-ALL.json] [--ledger roster-local/gradebook/ledger.json]
      [--materials-tree materials-tree-q2.json] [--section C|D|G|ALL]
      [--no-url-check] [--json] [--write-report] [--now ISO]

Exit: 0 = no HIGH, 1 = any HIGH, 2 = could not read inputs.

ASCII only. LF line endings.
"""
from __future__ import annotations

import argparse
import collections
import glob
import html
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from typing import Callable, Optional

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(SCRIPT_DIR)
sys.path.insert(0, SCRIPT_DIR)
import grading_rules as gr  # noqa: E402
import makeup_templates as tpl  # noqa: E402

SECTIONS = ("C", "D", "G")
SEVERITY_ORDER = {"HIGH": 0, "MED": 1, "LOW": 2, "INFO": 3}
GRADEBOOK_DIR = os.path.join(REPO_ROOT, "roster-local", "gradebook")
LINT_DIR = os.path.join(GRADEBOOK_DIR, "lint")
STALE_AFTER = timedelta(hours=24)
# Skills linked on Q2 items that live outside the Algebra 2 map (Algebra 1 FOIL skills).
EXTRA_SLUGS = {
    "multiply-two-binomials": "M7Q",
    "multiply-two-binomials-special-cases": "9JN",
}
QUIZ_RE = re.compile(r"^(\d+-\d+) Lesson Quiz")
WEB_JAM_LESSON_RE = re.compile(r"^Web Jam .*\((\d+-\d+)\)")
JAM_CODE_ONLY_RE = re.compile(r"^IXL Group Jam ([A-Z0-9]{3})\s*\(")
JAM_STANDARD_TITLE_RE = re.compile(r"^IXL Group Jam ([A-Z0-9]{3}): .+ \(\d{1,2}/\d{1,2}\)$")
WARMUP_JAM_RE = re.compile(r"Make-up:\s*IXL [A-Z0-9]{3} to SmartScore", re.I)
LEGACY_SUFFIX_RE = re.compile(r"\s+(?:\u2014|&mdash;|-)\s+Make-up:")
PAGE_HREF_RE = re.compile(r"/page/(\d+)")
LINK_TEXT_RE = re.compile(r"<a\b[^>]*href=\"([^\"]+)\"[^>]*>(.*?)</a>", re.I | re.S)
BLOCKING_CHECKS = None  # every HIGH blocks an apply (Robert 2026-12-05: hard gate)


class InputError(Exception):
    pass


# --------------------------------------------------------------------------- inputs

def _load_json(path: str):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, json.JSONDecodeError) as e:
        raise InputError(f"cannot read {os.path.basename(path)}: {type(e).__name__}")


def latest_file(pattern: str) -> Optional[str]:
    c = glob.glob(pattern)
    return max(c, key=os.path.getmtime) if c else None


def normalize_inventory(raw: dict, *, captured_at: Optional[str] = None, mtime: Optional[float] = None) -> dict:
    """Accept the `inventory` op shape or the older links-inventory shape (sections at top level)."""
    if "sections" in raw and isinstance(raw["sections"], dict):
        inv = dict(raw)
    elif any(k in raw for k in SECTIONS):
        inv = {"sections": {k: raw[k] for k in SECTIONS if k in raw}, "pages": {}}
    else:
        raise InputError("inventory has no sections")
    inv.setdefault("pages", {})
    if captured_at:
        inv["capturedAt"] = captured_at
    if not inv.get("capturedAt") and mtime:
        inv["capturedAt"] = datetime.fromtimestamp(mtime, timezone.utc).isoformat(timespec="seconds")
    return inv


def tree_pages(tree: dict) -> dict:
    """Make-up Pages from a materials-tree file: {nid: {title, links, sections}}."""
    out = {}
    def walk(o, sec):
        if isinstance(o, dict):
            if o.get("kind") == "page" and o.get("nid"):
                p = out.setdefault(str(o["nid"]), {"title": o.get("title") or "", "links": list(o.get("bodyLinks") or []),
                                                    "sections": [], "source": "tree"})
                if sec and sec not in p["sections"]:
                    p["sections"].append(sec)
            for v in o.values():
                walk(v, sec)
        elif isinstance(o, list):
            for v in o:
                walk(v, sec)
    for sec, sub in (tree or {}).items():
        walk(sub, sec if sec in SECTIONS else None)
    return out


def build_slug_map(catalog: dict) -> dict:
    m = dict(EXTRA_SLUGS)
    for code, s in catalog.items():
        url = s.get("url") or ""
        if "ixl.com" in url and "/search" not in url:
            m[url.rstrip("/").rsplit("/", 1)[-1]] = code
    return m


# --------------------------------------------------------------------------- url check

def default_fetch_status(url: str, timeout: float = 15.0) -> Optional[int]:
    """HTTP status for url (HEAD, then GET); None when unreachable."""
    for method in ("HEAD", "GET"):
        try:
            req = urllib.request.Request(url, method=method, headers={"User-Agent": "Mozilla/5.0 (makeup-links-lint)"})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.status
        except urllib.error.HTTPError as e:
            if method == "HEAD" and e.code in (403, 405, 429, 501):
                continue
            return e.code
        except Exception:
            if method == "HEAD":
                continue
            return None
    return None


def check_url(url: str, fetch: Callable[[str], Optional[int]]) -> Optional[int]:
    status = fetch(url)
    if status != 200:
        time.sleep(0.2)
        status = fetch(url)  # retry once
    return status


# --------------------------------------------------------------------------- lint

class Lint:
    def __init__(self, *, inventory: dict, rules: dict, picks: dict, catalog: dict,
                 ledger: Optional[dict] = None, snapshot: Optional[dict] = None,
                 extra_pages: Optional[dict] = None, now: Optional[datetime] = None,
                 check_urls: bool = True, fetch: Optional[Callable] = None, sections=SECTIONS):
        self.inv = inventory
        self.rules = rules
        self.picks = picks
        self.catalog = catalog
        self.ledger = ledger
        self.snapshot = snapshot
        self.pages = dict(extra_pages or {})
        for nid, p in (inventory.get("pages") or {}).items():
            self.pages[str(nid)] = {**self.pages.get(str(nid), {}), **p}
        self.now = now or datetime.now(timezone.utc)
        self.check_urls = check_urls
        self.fetch = fetch or default_fetch_status
        self.sections = [s for s in SECTIONS if s in sections]
        self.slug2code = build_slug_map(catalog)
        self.findings: list[dict] = []
        self.urls: set[str] = set()
        self.diffs: list[dict] = []
        qp = gr.params(rules, "quiz-makeup")
        self.max_skills = int(qp["maxSkills"])
        self.threshold = int(qp["threshold"])

    def F(self, sev, sec, title, check, msg, nid=None):
        f = {"severity": sev, "section": sec, "title": title, "check": check, "message": msg}
        if nid:
            f["nid"] = str(nid)
        self.findings.append(f)

    def codes_of(self, hrefs):
        out = []
        for h in hrefs or []:
            if "ixl.com" in h:
                slug = h.split("?")[0].rstrip("/").rsplit("/", 1)[-1]
                out.append(self.slug2code.get(slug, "?" + slug))
        return out

    @staticmethod
    def in_scope(e: dict) -> bool:
        period = str(e.get("period") or "")
        return (not period) or "Marking Period 2" in period

    def items(self):
        for sec in self.sections:
            for nid, e in (self.inv["sections"].get(sec) or {}).items():
                if self.in_scope(e):
                    yield sec, str(nid), e

    # ---- per item
    def run(self) -> dict:
        quiz_sets = collections.defaultdict(dict)
        quiz_nids = collections.defaultdict(dict)
        jam_sets = collections.defaultdict(lambda: collections.defaultdict(set))
        gj = gr.params(self.rules, "group-jam")
        qt = gr.params(self.rules, "quiz-test")
        nnm = gr.params(self.rules, "no-naked-missing")
        for sec, nid, e in self.items():
            t = e.get("title") or ""
            hrefs = list(e.get("hrefs") or [])
            desc = e.get("desc") or ""
            ix = self.codes_of(hrefs)
            self.urls.update(h for h in hrefs if "ixl.com" in h)
            m = QUIZ_RE.match(t)
            is_quiz = bool(m)
            is_gj = t.startswith(gj["titlePrefix"])
            is_wj = t.startswith("Web Jam")
            is_ixl_item = is_quiz or any(t.startswith(p) for p in nnm["appliesToTitlePrefixes"])
            if is_ixl_item and not ix:
                pg = [h for h in hrefs if "/page/" in h]
                self.F("HIGH", sec, t, "L1", "no ixl.com link in description" + (" (only a Make-up Page link)" if pg else ""), nid)
            if is_ixl_item and not is_quiz:
                self._no_naked_missing(sec, nid, t, e, ix, nnm)
            if is_gj:
                self._rule_points(sec, nid, t, e, gj["maxPoints"], gj["category"], "group-jam")
                if JAM_CODE_ONLY_RE.match(t):
                    self.F("LOW", sec, t, "L11", "Group Jam title has the code but no skill name", nid)
                self._jam_template(sec, nid, t, desc)
            if is_quiz:
                les = m.group(1)
                self._rule_points(sec, nid, t, e, qt["quiz"]["maxPoints"], qt["quiz"]["category"], "quiz-test")
                quiz_sets[les][sec] = sorted(set(c for c in ix if not c.startswith("?")))
                quiz_nids[les][sec] = nid
                self._quiz(sec, nid, les, t, e, ix, hrefs, desc)
            for c in ix:
                if c.startswith("?"):
                    self.F("MED", sec, t, "L8", f"URL slug not in the lesson-skills map: {c[1:]}", nid)
            self._link_text(sec, nid, t, desc)
            if is_ixl_item and not (e.get("due") or "").strip():
                self.F("LOW", sec, t, "L9", "due date blank in Schoology", nid)
            if is_wj:
                mm = WEB_JAM_LESSON_RE.match(t)
                if mm:
                    jam_sets[mm.group(1)][sec] |= set(ix)
        self._cross_section(quiz_sets)
        self._makeup_pages_titled()
        self._snapshot_ledger()
        self._due_vs_ledger()
        self._web_jams(jam_sets)
        self._staleness()
        if self.check_urls:
            self._urls()
        return self.report()

    def _rule_points(self, sec, nid, t, e, pts, cat, rule_id):
        try:
            got = float(str(e.get("pts") or "").strip())
        except ValueError:
            got = None
        if got is not None and got != float(pts):
            self.F("MED", sec, t, "RULE", f"rule {rule_id}: {got:g} points, expected {pts}", nid)
        if e.get("cat") and e.get("cat") != cat:
            self.F("MED", sec, t, "RULE", f"rule {rule_id}: category {e.get('cat')}, expected {cat}", nid)

    def _no_naked_missing(self, sec, nid, t, e, ix, nnm):
        req = nnm["requires"]
        base = LEGACY_SUFFIX_RE.split(t)[0]
        for px in nnm["appliesToTitlePrefixes"]:
            if base.startswith(px):
                base = base[len(px):]  # "IXL" in the prefix is not the skill code
                break
        if not re.search(req["codeInTitle"], base):
            self.F("MED", sec, t, "RULE", "rule no-naked-missing: title has no 3-character IXL code", nid)
        if req.get("fullAssignment") and e.get("hasBox") is False:
            self.F("MED", sec, t, "RULE", "rule no-naked-missing: not a Full Assignment (no description box)", nid)
        if ix and req["phrase"] not in html.unescape(re.sub(r"<[^>]+>", "", e.get("desc") or "")):
            self.F("MED", sec, t, "L7", f"description missing required phrase '{req['phrase']}'", nid)
        if LEGACY_SUFFIX_RE.search(t):
            codes = [c for c in ix if not c.startswith("?")]
            want = tpl.legacy_title_suffix(codes, self.rules) if codes else None
            if want and not html.unescape(t).endswith(want):
                self.F("LOW", sec, t, "L11", f"legacy make-up suffix should read '{want.strip()}'", nid)

    def _jam_template(self, sec, nid, t, desc):
        """L17: a standard Group Jam must read as the canonical 'Daily IXL Engagement' template.

        Make-up Jams (title ends with the make-up suffix) are a different, intentional form and are skipped.
        """
        mt = JAM_STANDARD_TITLE_RE.match(html.unescape(t))
        if not mt or LEGACY_SUFFIX_RE.search(t):
            return
        try:
            want = tpl.render_group_jam_description(mt.group(1), self.catalog)
        except KeyError:
            self.F("LOW", sec, t, "L17", f"cannot render the canonical Jam template: {mt.group(1)} is not in the skills catalog", nid)
            return
        if not tpl.diff_lines(want, desc):
            return
        plain = html.unescape(re.sub(r"<[^>]+>", " ", desc or ""))
        if WARMUP_JAM_RE.search(plain):
            self.F("MED", sec, t, "L17", "Warm-up-style Group Jam description, not the canonical 'Daily IXL Engagement' Jam text", nid)
        elif plain.lstrip().startswith("Missed the"):
            self.F("INFO", sec, t, "L17", "Group Jam carries make-up wording instead of the canonical Jam text", nid)
        else:
            self.F("MED", sec, t, "L17", "Group Jam description differs from the canonical Jam template", nid)

    def _link_text(self, sec, nid, t, desc):
        for href, inner in LINK_TEXT_RE.findall(desc or ""):
            if "ixl.com" not in href:
                continue
            text = html.unescape(re.sub(r"<[^>]+>", "", inner)).strip()
            mm = re.match(r"IXL ([A-Z0-9]{3})\b", text)
            slug_code = self.slug2code.get(href.split("?")[0].rstrip("/").rsplit("/", 1)[-1])
            if mm and slug_code and mm.group(1) != slug_code:
                self.F("MED", sec, t, "L7", f"link text code {mm.group(1)} does not match URL skill {slug_code}", nid)


    @staticmethod
    def _one_skill_equivalent_wording(text: str) -> bool:
        """Older one-skill form: a lower SmartScore counts as that score out of 60 (and only if higher)."""
        t = text or ""
        return bool(re.search(r"counts as that score out of\s*60", t, re.I))

    @classmethod
    def _averaged_rule_wording(cls, text: str, n_skills: int) -> bool:
        """True if the description states the decided averaged / raise-only rule.

        For a single skill, the older 'counts as that score out of 60' wording is equivalent
        and is accepted (same number: SmartScore / 60 * 100, capped at 100%, only if higher).
        """
        t = text or ""
        if n_skills <= 1 and cls._one_skill_equivalent_wording(t):
            return True
        has_avg = bool(re.search(r"average of your SmartScores|your make-up score is your SmartScore", t, re.I))
        has_out = bool(re.search(r"out of\s*60", t, re.I))
        has_cap = bool(re.search(r"up to 100\s*%", t, re.I))
        has_raise = bool(re.search(r"only if it'?s higher|if that is higher", t, re.I))
        return has_avg and has_out and has_cap and has_raise

    def _quiz(self, sec, nid, les, t, e, ix, hrefs, desc):
        pick = self.picks.get(les)
        clean = sorted(set(c for c in ix if not c.startswith("?")))
        if len(set(ix)) > self.max_skills:
            self.F("HIGH", sec, t, "L4", f"{len(set(ix))} skills linked (max {self.max_skills})", nid)
        if not pick:
            self.F("MED", sec, t, "L14", f"no recorded quizMakeup pick for {les}; cannot check L2", nid)
        elif ix and clean != sorted(c.upper() for c in pick["codes"]):
            self.F("HIGH", sec, t, "L2", f"links {clean} != recorded picks {sorted(pick['codes'])}", nid)
        text = html.unescape(re.sub(r"<[^>]+>", " ", desc))
        if ix:
            for need in ("Raise your grade on IXL",):
                if need not in text:
                    self.F("MED", sec, t, "L7", f"description missing required phrase '{need}'", nid)
            if pick:
                n = len(pick["codes"])
                if not self._averaged_rule_wording(text, n):
                    self.F("MED", sec, t, "L7",
                           "description missing the averaged make-up rule "
                           "(average of SmartScores, out of 60, up to 100%, only if higher)", nid)
            else:
                # No recorded pick (L14). Do not invent skills. The older one-skill wording
                # ("a lower SmartScore counts as that score out of 60") is equivalent for a
                # single skill, so it is not flagged.
                if not self._one_skill_equivalent_wording(text) and not self._averaged_rule_wording(text, 1):
                    self.F("MED", sec, t, "L7",
                           "description missing make-up rule wording (averaged, or the older "
                           "one-skill 'counts as that score out of 60' form)", nid)
        # Make-up Page(s) linked from the quiz
        for h in hrefs:
            pm = PAGE_HREF_RE.search(h)
            if not pm:
                continue
            pid = pm.group(1)
            pg = self.pages.get(pid)
            if not pg:
                self.F("MED", sec, t, "L6", f"linked Make-up Page {pid} not in the inventory", nid)
                continue
            pcodes = sorted(set(c for c in self.codes_of(pg.get("links") or []) if not c.startswith("?")))
            if not pcodes:
                self.F("HIGH", sec, t, "L6", f"Make-up Page {pid} body has no ixl.com link", nid)
            elif pcodes != clean:
                self.F("HIGH", sec, t, "L6", f"Make-up Page {pid} skills {pcodes} != quiz links {clean}", nid)
            if pick and pg.get("body") is not None:
                want = self._render(tpl.render_makeup_page_body, les, pick, sec, desc, t, nid)
                if want is None:
                    continue
                d = tpl.diff_lines(want, pg.get("body") or "")
                self.diffs.append({"section": sec, "kind": "makeup_page", "nid": pid, "title": pg.get("title") or "",
                                   "match": not d, "diff": d})
                if d:
                    self.F("MED", sec, pg.get("title") or f"page {pid}", "L6",
                           f"Make-up Page text differs from the quiz template ({len(d)} line(s))", pid)
        # template drift of the description itself
        want = self._render(tpl.render_quiz_description, les, pick, sec, desc, t, nid) if pick else None
        if want is not None:
            d = tpl.diff_lines(want, desc)
            self.diffs.append({"section": sec, "kind": "quiz_description", "nid": nid, "title": t,
                               "match": not d, "diff": d})
            if d:
                self.F("MED", sec, t, "L7", f"description differs from the rendered template ({len(d)} line(s))", nid)

    def _render(self, fn, les, pick, sec, desc, t, nid):
        try:
            return fn(les, pick, self.catalog, sec, threshold=self.threshold, taken_override=self._taken(pick, sec, desc))
        except KeyError as e:
            self.F("MED", sec, t, "L7", f"template cannot render: {e}", nid)
            return None

    @staticmethod
    def _taken(pick, sec, desc):
        if (pick.get("taken") or {}).get(sec):
            return None
        m = re.search(r"taken ((?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{1,2}/\d{1,2})", html.unescape(desc or ""))
        return m.group(1) if m else None

    def _cross_section(self, quiz_sets):
        for les, per in sorted(quiz_sets.items()):
            present = {s: v for s, v in per.items()}
            sets = {tuple(v) for v in present.values() if v}
            if len(sets) > 1:
                self.F("HIGH", "ALL", f"{les} Lesson Quiz", "L3", "; ".join(f"{k}:{v or 'none'}" for k, v in sorted(present.items())))
            empty = sorted(k for k, v in present.items() if not v)
            if empty and len(empty) < len(present):
                self.F("HIGH", "ALL", f"{les} Lesson Quiz", "L3", f"links in some sections, none in {empty}")
            elif empty:
                self.F("HIGH", "ALL", f"{les} Lesson Quiz", "L3", f"no IXL links in any section ({','.join(empty)})")

    def _makeup_pages_titled(self):
        for nid, p in sorted(self.pages.items()):
            title = p.get("title") or ""
            if not title.startswith("Make-up:"):
                continue
            secs = p.get("sections") or ["?"]
            if not any(s in self.sections or s == "?" for s in secs):
                continue
            if not [b for b in (p.get("links") or []) if "ixl.com" in str(b)]:
                self.F("MED", ",".join(secs), title, "L6", f"Make-up Page {nid} has no ixl.com link", nid)

    def _snapshot_ledger(self):
        led_nids = set()
        if self.ledger:
            cols = self.ledger.get("columns") or {}
            led_nids = {str(c.get("schoologyNid")) for c in cols.values() if c.get("schoologyNid")}
            kinds = ("quiz", "ixl_engagement")
            rel = [c for c in cols.values() if c.get("kind") in kinds and c.get("section") in self.sections]
            nohref = [c for c in rel if "href=" not in str(c.get("description") or "")]
            if nohref:
                self.F("LOW", "ALL", f"{len(nohref)} of {len(rel)} ledger quiz/IXL columns", "L12",
                       "ledger description has no href, so a ledger rehydrate would not restore the IXL links")
        if not self.snapshot:
            return
        for sec in self.sections:
            inv_n = set((self.inv["sections"].get(sec) or {}).keys())
            for c in (self.snapshot.get(sec) or {}).get("columns") or []:
                n = str(c.get("nid") or "")
                if not n:
                    continue
                if self.ledger is not None and n not in led_nids:
                    self.F("MED", sec, c.get("title") or "", "L10", f"nid {n} in Schoology snapshot but not in ledger", n)
                if n not in inv_n:
                    self.F("MED", sec, c.get("title") or "", "L10", f"nid {n} in Schoology snapshot but not in the inventory", n)
                    if JAM_CODE_ONLY_RE.match(c.get("title") or ""):
                        self.F("LOW", sec, c.get("title") or "", "L11", "Group Jam title has the code but no skill name", n)


    @staticmethod
    def _parse_due(raw) -> Optional[str]:
        """Normalize a due date to YYYY-MM-DD, or None if blank/unparseable."""
        s = str(raw or "").strip()
        if not s:
            return None
        m = re.fullmatch(r"(\d{4})-(\d{2})-(\d{2})", s)
        if m:
            return s
        m = re.fullmatch(r"(\d{1,2})/(\d{1,2})/(\d{2,4})", s)
        if m:
            mo, d, y = int(m.group(1)), int(m.group(2)), int(m.group(3))
            if y < 100:
                y += 2000
            return f"{y:04d}-{mo:02d}-{d:02d}"
        return None

    def _due_vs_ledger(self):
        """Read-only: compare inventory due dates to the ledger. Never writes."""
        if not self.ledger:
            return
        cols = self.ledger.get("columns") or {}
        by_nid = {}
        for col in cols.values():
            if not isinstance(col, dict):
                continue
            nid = str(col.get("schoologyNid") or col.get("nid") or "").strip()
            if nid:
                by_nid[(str(col.get("section") or "").upper(), nid)] = col
        for sec, nid, e in self.items():
            inv_due = self._parse_due(e.get("due"))
            col = by_nid.get((sec, str(nid)))
            if not col:
                continue
            led_due = self._parse_due(col.get("dueDate") or col.get("due"))
            if inv_due and led_due and inv_due != led_due:
                self.F("INFO", sec, e.get("title") or "", "L16",
                       f"Schoology due {inv_due} != ledger due {led_due}", nid)
            elif inv_due and not led_due:
                self.F("INFO", sec, e.get("title") or "", "L16",
                       f"Schoology due {inv_due} is not in the ledger", nid)
            elif led_due and not inv_due:
                self.F("INFO", sec, e.get("title") or "", "L16",
                       f"ledger due {led_due} but Schoology due is blank", nid)

    def _web_jams(self, jam_sets):
        for les, per in sorted(jam_sets.items()):
            missing = [s for s in self.sections if s not in per]
            if len({tuple(sorted(v)) for v in per.values()}) > 1 or (missing and len(self.sections) == 3):
                self.F("INFO", "ALL", f"Web Jam ({les})", "L13",
                       "; ".join(f"{k}:{sorted(v)}" for k, v in sorted(per.items()))
                       + (f"; no Web Jam in {','.join(missing)}" if missing else ""))

    def _staleness(self):
        cap = self.inv.get("capturedAt")
        if not cap:
            self.F("MED", "ALL", "inventory", "L15", "inventory has no capture time; findings may be out of date")
            return
        try:
            when = datetime.fromisoformat(str(cap).replace("Z", "+00:00"))
        except ValueError:
            self.F("MED", "ALL", "inventory", "L15", "inventory capture time unreadable")
            return
        now = self.now if self.now.tzinfo else self.now.replace(tzinfo=timezone.utc)
        if when.tzinfo is None:
            when = when.replace(tzinfo=timezone.utc)
        age = now - when
        if age > STALE_AFTER:
            self.F("MED", "ALL", "inventory", "L15", f"inventory is {age.total_seconds() / 3600:.0f} h old (limit 24 h)")

    def _urls(self):
        for u in sorted(self.urls):
            status = check_url(u, self.fetch)
            if status == 200:
                continue
            if status in (403, 429):
                self.F("MED", "ALL", u, "L5", f"HTTP {status} (IXL refused the check; WARN, not a failure)")
            elif status is None:
                self.F("MED", "ALL", u, "L5", "unreachable after retry (network); could not verify")
            else:
                self.F("HIGH", "ALL", u, "L5", f"HTTP {status}")

    # ---- output
    def report(self) -> dict:
        fs = sorted(self.findings, key=lambda f: (SEVERITY_ORDER[f["severity"]], f["check"], f["section"], f["title"]))
        counts = collections.Counter(f["severity"] for f in fs)
        by_check = collections.Counter(f["check"] for f in fs)
        blocking = {}
        for sec in self.sections:
            blocking[sec] = [f for f in fs if f["severity"] == "HIGH" and f["section"] in (sec, "ALL")]
        return {
            "ok": counts.get("HIGH", 0) == 0,
            "mode": "makeup-lint",
            "capturedAt": self.inv.get("capturedAt"),
            "sectionsChecked": self.sections,
            "counts": {k: counts.get(k, 0) for k in ("HIGH", "MED", "LOW", "INFO")},
            "byCheck": dict(sorted(by_check.items())),
            "blockingSections": sorted(s for s, v in blocking.items() if v),
            "blockingCount": {s: len(v) for s, v in blocking.items()},
            "urlsChecked": len(self.urls) if self.check_urls else 0,
            "findings": fs,
            "templateDiffs": self.diffs,
        }


def text_summary(rep: dict, limit: int = 10) -> str:
    c = rep["counts"]
    lines = [f"HIGH {c['HIGH']} / MED {c['MED']} / LOW {c['LOW']}" + (f" / INFO {c['INFO']}" if c["INFO"] else "")]
    for f in rep["findings"][:limit]:
        lines.append(f"{f['section']} | {f['title']} | {f['check']} | {f['message']}")
    if len(rep["findings"]) > limit:
        lines.append(f"... {len(rep['findings']) - limit} more")
    return "\n".join(lines)


def run_lint(*, inventory_path: Optional[str] = None, inventory: Optional[dict] = None,
             ledger_path: Optional[str] = None, ledger: Optional[dict] = None,
             snapshot_path: Optional[str] = None, materials_tree_path: Optional[str] = None,
             rules_path: Optional[str] = None, lesson_skills_path: Optional[str] = None,
             repo_root: str = REPO_ROOT, sections=SECTIONS, check_urls: bool = True,
             fetch=None, now: Optional[datetime] = None, captured_at: Optional[str] = None,
             catalog_path: Optional[str] = None) -> dict:
    """Load inputs and run. Raises InputError when a required input cannot be read."""
    import schoology_sync_lib as lib
    rules = gr.load_rules(rules_path)
    picks = gr.load_quiz_makeup(lesson_skills_path)
    for les, pick in picks.items():
        probs = gr.validate_pick(les, pick, rules)
        if probs:
            raise InputError("invalid quizMakeup record: " + "; ".join(probs))
    catalog = _load_json(catalog_path) if catalog_path else lib.load_ixl_skill_catalog(repo_root)
    if inventory is None:
        if not inventory_path:
            inventory_path = latest_file(os.path.join(LINT_DIR, "inventory-*.json"))
        if not inventory_path or not os.path.exists(inventory_path):
            raise InputError("no inventory file (run the inventory op first)")
        raw = _load_json(inventory_path)
        inventory = normalize_inventory(raw, captured_at=captured_at, mtime=os.path.getmtime(inventory_path))
    else:
        inventory = normalize_inventory(inventory, captured_at=captured_at)
    if ledger is None and ledger_path and os.path.exists(ledger_path):
        ledger = _load_json(ledger_path)
    snapshot = _load_json(snapshot_path) if snapshot_path else None
    extra = tree_pages(_load_json(materials_tree_path)) if materials_tree_path else None
    return Lint(inventory=inventory, rules=rules, picks=picks, catalog=catalog, ledger=ledger,
                snapshot=snapshot, extra_pages=extra, now=now, check_urls=check_urls, fetch=fetch,
                sections=sections).run()


def write_report(rep: dict, lint_dir: str = LINT_DIR) -> str:
    os.makedirs(lint_dir, exist_ok=True)
    stamp = datetime.now().strftime("%Y-%m-%d")
    path = os.path.join(lint_dir, f"makeup-lint-{stamp}.json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump(rep, f, indent=2)
    return path


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="READ-ONLY IXL make-up links lint (L1-L15).")
    p.add_argument("--inventory", default=None, help="inventory JSON (default: latest roster-local/gradebook/lint/inventory-*.json)")
    p.add_argument("--captured-at", default=None, help="capture time for an inventory file without one (ISO)")
    p.add_argument("--ledger", default=os.path.join(GRADEBOOK_DIR, "ledger.json"))
    p.add_argument("--snapshot", default=None, help="snapshot-ALL JSON (default: latest in roster-local/gradebook)")
    p.add_argument("--no-snapshot", action="store_true")
    p.add_argument("--materials-tree", default=None)
    p.add_argument("--rules", default=None)
    p.add_argument("--lesson-skills", default=None)
    p.add_argument("--catalog", default=None, help="IXL catalog JSON {code: {name, url}} (default: repo catalog)")
    p.add_argument("--section", default="ALL")
    p.add_argument("--no-url-check", action="store_true")
    p.add_argument("--json", action="store_true", help="print the JSON report instead of the text summary")
    p.add_argument("--write-report", action="store_true", help="also write roster-local/gradebook/lint/makeup-lint-<date>.json")
    p.add_argument("--now", default=None)
    a = p.parse_args(argv)
    sec = str(a.section).upper()
    sections = SECTIONS if sec == "ALL" else (sec,)
    snap = None if a.no_snapshot else (a.snapshot or latest_file(os.path.join(GRADEBOOK_DIR, "snapshot-ALL-*.json")))
    try:
        rep = run_lint(inventory_path=a.inventory, ledger_path=a.ledger, snapshot_path=snap,
                       materials_tree_path=a.materials_tree, rules_path=a.rules, lesson_skills_path=a.lesson_skills,
                       sections=sections, check_urls=not a.no_url_check,
                       now=datetime.fromisoformat(a.now) if a.now else None, captured_at=a.captured_at,
                       catalog_path=a.catalog)
    except (InputError, gr.RulesError, KeyError) as e:
        out = {"ok": False, "mode": "makeup-lint", "error": "inputs_unreadable", "detail": str(e)}
        print(json.dumps(out) if a.json else f"could not read inputs: {e}")
        return 2
    if a.write_report:
        rep["reportPath"] = write_report(rep)
    print(json.dumps(rep, indent=2) if a.json else text_summary(rep))
    return 0 if rep["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
