"""grading_rules.py -- load Robert's decided grading rules (data/grading-rules.json).

Every rule Robert has decided is a record with an id, decidedOn, decidedBy, reason and
machine-checkable params. Code reads the params from here instead of hard-coding them,
and tests pin them so a decided rule cannot drift back silently.

ASCII only. LF line endings.
"""
from __future__ import annotations

import json
import os
import re
from datetime import datetime
from typing import Optional

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(SCRIPT_DIR)
DEFAULT_RULES_PATH = os.path.join(REPO_ROOT, "data", "grading-rules.json")
DEFAULT_LESSON_SKILLS_PATH = os.path.join(REPO_ROOT, "data", "a2-lesson-skills.json")

REQUIRED_RULE_KEYS = ("id", "title", "decidedOn", "decidedBy", "reason", "params")
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_HHMM_RE = re.compile(r"^\d{2}:\d{2}$")


class RulesError(ValueError):
    pass


def load_rules(path: Optional[str] = None) -> dict:
    with open(path or DEFAULT_RULES_PATH, "r", encoding="utf-8") as f:
        doc = json.load(f)
    validate_rules(doc)
    return doc


def validate_rules(doc: dict) -> None:
    if not isinstance(doc, dict) or not isinstance(doc.get("rules"), list):
        raise RulesError("rules file must be an object with a rules list")
    if not isinstance(doc.get("version"), int):
        raise RulesError("rules file needs an integer version")
    seen = set()
    for r in doc["rules"]:
        for k in REQUIRED_RULE_KEYS:
            if k not in r or r[k] in (None, ""):
                raise RulesError(f"rule {r.get('id')!r} is missing {k}")
        if r["id"] in seen:
            raise RulesError(f"duplicate rule id {r['id']}")
        seen.add(r["id"])
        if not _DATE_RE.match(str(r["decidedOn"])):
            raise RulesError(f"rule {r['id']}: decidedOn must be YYYY-MM-DD")
        if not isinstance(r["params"], dict):
            raise RulesError(f"rule {r['id']}: params must be an object")


def rule(doc: dict, rule_id: str) -> dict:
    for r in doc.get("rules") or []:
        if r.get("id") == rule_id:
            return r
    raise KeyError(f"no rule {rule_id!r} in grading rules")


def params(doc: dict, rule_id: str) -> dict:
    return rule(doc, rule_id)["params"]


def group_jam_makeup_fraction(rules_doc: dict) -> float:
    """Share of maxPoints for a missed Group Jam later made up at the SmartScore threshold."""
    makeup = params(rules_doc, "group-jam").get("makeup") or {}
    if makeup.get("fraction") is not None:
        return float(makeup["fraction"])
    if makeup.get("credit") == "full":
        return 1.0
    raise RulesError("group-jam makeup needs params.makeup.fraction or credit='full'")


def group_jam_makeup_points(rules_doc: dict, max_points: Optional[int] = None) -> int:
    p = params(rules_doc, "group-jam")
    mp = int(max_points if max_points is not None else p["maxPoints"])
    return round(group_jam_makeup_fraction(rules_doc) * mp)


def group_jam_makeup_label(rules_doc: dict, max_points: Optional[int] = None) -> str:
    p = params(rules_doc, "group-jam")
    mp = int(max_points if max_points is not None else p["maxPoints"])
    return f"{group_jam_makeup_points(rules_doc, mp)}/{mp}"


def load_quiz_makeup(path: Optional[str] = None) -> dict:
    """Return {lesson: pick} from data/a2-lesson-skills.json quizMakeup (no 'about')."""
    with open(path or DEFAULT_LESSON_SKILLS_PATH, "r", encoding="utf-8") as f:
        doc = json.load(f)
    raw = doc.get("quizMakeup") or {}
    return {k: v for k, v in raw.items() if k != "about" and isinstance(v, dict)}


def validate_pick(lesson: str, pick: dict, rules_doc: dict) -> list[str]:
    """Problems with one recorded pick against rule quiz-makeup (empty list = ok)."""
    qp = params(rules_doc, "quiz-makeup")
    problems = []
    codes = [str(c).upper() for c in pick.get("codes") or []]
    if not (qp["minSkills"] <= len(codes) <= qp["maxSkills"]):
        problems.append(f"{lesson}: {len(codes)} skills (allowed {qp['minSkills']}-{qp['maxSkills']})")
    if len(set(codes)) != len(codes):
        problems.append(f"{lesson}: duplicate codes")
    if int(pick.get("threshold") or 0) != int(qp["threshold"]):
        problems.append(f"{lesson}: threshold {pick.get('threshold')} != {qp['threshold']}")
    if qp.get("partialCredit") and pick.get("partialCredit") is False:
        problems.append(f"{lesson}: pick still has partialCredit false; rule quiz-makeup is average / raise-only")
    want_rule = "average" if qp.get("credit") == "average" or qp.get("partialCredit") else "all"
    if pick.get("rule") != want_rule:
        problems.append(f"{lesson}: credit rule must be {want_rule!r}")
    for k in ("decidedOn", "decidedBy", "reason"):
        if not pick.get(k):
            problems.append(f"{lesson}: pick record missing {k}")
    return problems


def _to_minutes(hhmm: str) -> int:
    h, m = hhmm.split(":")
    return int(h) * 60 + int(m)


def blocks_now(rules_doc: dict, now: datetime) -> list[str]:
    """Sections from rule apply-window whose weekly block contains `now` (New York wall clock).

    `now` must already be New York local time (naive or aware). Overrides and days off
    are not consulted (see the rule's TODO_overrides).
    """
    ap = params(rules_doc, "apply-window")
    wd = str(now.isoweekday())  # 1 = Monday
    mins = now.hour * 60 + now.minute
    out = []
    for sec in ap["noApplyDuringBlocks"]:
        times = (ap["blockTimes"].get(sec) or {}).get(wd)
        if times and _to_minutes(times[0]) <= mins < _to_minutes(times[1]):
            out.append(sec)
    return out


def now_new_york() -> datetime:
    try:
        from zoneinfo import ZoneInfo
        return datetime.now(ZoneInfo("America/New_York"))
    except Exception:  # pragma: no cover - zoneinfo missing
        return datetime.now()
