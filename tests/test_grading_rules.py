"""One test (or more) per decided rule in data/grading-rules.json, so a rule cannot drift back silently."""
import json
import re
import subprocess
import sys
from datetime import datetime
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
sys.path.insert(0, str(ROOT / "tests"))
import grading_rules as gr  # noqa: E402
import schoology_sync_lib as lib  # noqa: E402
from schoology_raises_only import validate_raises_only  # noqa: E402

RULES = gr.load_rules()
EXPECTED_IDS = ["group-jam", "try-it", "quiz-test", "no-naked-missing", "incomplete-is-missing",
                "never-lower", "apply-window", "quiz-makeup", "no-roster-commit"]


def test_rules_file_schema_and_ids():
    assert [r["id"] for r in RULES["rules"]] == EXPECTED_IDS
    for r in RULES["rules"]:
        for k in gr.REQUIRED_RULE_KEYS:
            assert r[k], (r["id"], k)
        assert re.fullmatch(r"\d{4}-\d{2}-\d{2}", r["decidedOn"])
    assert gr.rule(RULES, "incomplete-is-missing")["decidedOn"] == "2026-12-01"
    assert gr.rule(RULES, "group-jam")["decidedOn"] == "2026-12-07"
    assert all(r["decidedOn"] == "2026-12-05" for r in RULES["rules"] if r["id"] not in ("incomplete-is-missing", "group-jam"))


def test_validate_rejects_missing_fields():
    bad = json.loads(json.dumps(RULES))
    del bad["rules"][0]["reason"]
    with pytest.raises(gr.RulesError):
        gr.validate_rules(bad)


# --- group-jam
def test_group_jam_engagement_100_and_code_constants_agree():
    p = gr.params(RULES, "group-jam")
    assert (p["category"], p["maxPoints"]) == ("Engagement", 100)
    assert p["score"] == {"base": 100, "perCorrect": 1}
    assert p["nonStarter"] == {"status": "missing", "score": 0}
    assert p["makeup"] == {"smartScore": 60, "credit": "fraction", "fraction": 0.9}
    assert gr.group_jam_makeup_fraction(RULES) == 0.9
    assert gr.group_jam_makeup_points(RULES, 100) == 90
    assert gr.group_jam_makeup_points(RULES, 10) == 9
    assert gr.group_jam_makeup_label(RULES) == "90/100"
    assert lib.A2_LEDGER_KIND_POINTS[p["kind"]] == p["maxPoints"]
    assert lib.A2_LEDGER_KIND_TO_CATEGORY[p["kind"]] == p["category"]


def test_group_jam_description_generator_says_smartscore_60_ninety_percent():
    d = lib.assignment_description("ixl_engagement", ixl_codes=["ED9"], mode="group-jam")
    assert "SmartScore 60" in d and "Missing (0)" in d and "90/100" in d and "100/100" not in d
    assert "https://www.ixl.com/" in d
    skill = lib.assignment_description("ixl_engagement", ixl_codes=["ED9"])
    assert "100/100" in skill and "90/100" not in skill


# --- try-it
def test_try_it_10_points_assignments():
    p = gr.params(RULES, "try-it")
    assert (p["category"], p["maxPoints"]) == ("Assignments", 10)
    assert lib.A2_LEDGER_KIND_POINTS["try_it"] == 10 and lib.A2_LEDGER_KIND_TO_CATEGORY["try_it"] == "Assignments"


# --- quiz-test
def test_quiz_20_test_100_assessments_average_raise_only():
    p = gr.params(RULES, "quiz-test")
    assert (p["quiz"]["category"], p["quiz"]["maxPoints"]) == ("Assessments", 20)
    assert (p["test"]["category"], p["test"]["maxPoints"]) == ("Assessments", 100)
    assert p["ixlMakeup"] == "average_raise_only"
    for kind in ("quiz", "topic_assessment"):
        rp = p["quiz"] if kind == "quiz" else p["test"]
        assert lib.A2_LEDGER_KIND_POINTS[kind] == rp["maxPoints"]
        assert lib.A2_LEDGER_KIND_TO_CATEGORY[kind] == rp["category"]
    quiz_desc = lib.assignment_description("quiz", ixl_codes=["ED9"])
    assert "average of those skills' SmartScores, out of 60, up to 100%" in quiz_desc
    assert "only if it's higher" in quiz_desc


# --- no-naked-missing
def test_no_naked_missing_lint_enforces_link_code_and_phrase():
    import makeup_links_lint as L
    import makeup_templates as tpl
    from makeup_fixtures import CATALOG, PICKS, clean_inventory, mutate
    inv = clean_inventory(tpl, RULES)
    inv = mutate(inv, "C", "IXL Group Jam", desc="<p>Daily Jam</p>", title="IXL Group Jam (12/03)")
    rep = L.Lint(inventory=inv, rules=RULES, picks=PICKS, catalog=CATALOG, check_urls=False).run()
    got = {(f["check"], f["message"].split(":")[0]) for f in rep["findings"] if f["section"] == "C"}
    assert ("L1", "no ixl.com link in description") in got
    assert ("RULE", "rule no-naked-missing") in got
    p = gr.params(RULES, "no-naked-missing")
    assert p["requires"]["phrase"] == "SmartScore 60" and p["requires"]["fullAssignment"] is True
    assert p["legacyTitleSuffix"] == " \u2014 Make-up: IXL {CODES} SS 60"


# --- incomplete-is-missing
def test_incomplete_is_missing_zero_since_2026_12_01():
    r = gr.rule(RULES, "incomplete-is-missing")
    assert r["params"]["incomplete"] == {"status": "missing", "score": 0}
    assert r["decidedOn"] == "2026-12-01"


# --- never-lower
def test_never_lower_without_force_flag_and_pins_win():
    p = gr.params(RULES, "never-lower")
    assert p["lowerRequiresFlag"] == "--force-lower" and p["teacherPinnedAuthoritative"] is True
    src = (ROOT / "tools" / "schoology_push_ledger.py").read_text(encoding="utf-8")
    assert 'add_argument("--force-lower"' in src
    lower = {"targetScore": 60, "targetMissing": False, "prevScore": 90, "prevMissing": False, "teacherPinned": False}
    v = validate_raises_only({"createColumns": [], "cellActions": [lower], "blockedLower": []})
    assert v["ok"] is False
    pinned = validate_raises_only({"createColumns": [], "cellActions": [], "blockedLower": [],
                                   "teacherPinnedSkipped": [{"columnKey": "X"}]})
    assert pinned["ok"] is True and pinned["teacherPinnedSkippedCount"] == 1


# --- apply-window
def _weekly_from_js():
    js = (ROOT / "lib" / "class-log-health.js").read_text(encoding="utf-8")
    out = {}
    for sec, body in re.findall(r"^\s*([BCDEG]):\s*\{([^}]*)\}", js, re.M):
        out[sec] = {d: [a, b] for d, a, b in re.findall(r"(\d):\s*\['(\d\d:\d\d)',\s*'(\d\d:\d\d)'\]", body)}
    return out


def test_apply_window_block_times_match_the_repo_bell_table():
    p = gr.params(RULES, "apply-window")
    weekly = _weekly_from_js()
    for sec in p["noApplyDuringBlocks"]:
        assert p["blockTimes"][sec] == weekly[sec], sec
    assert p["noApplyDuringBlocks"] == ["C", "D", "G"]
    assert p["scheduled"] == {"time": "15:30", "timezone": "America/New_York", "mode": "raises_only", "automatic": True}
    assert p["manualApply"]["requires"] == ["robert_yes_in_chat", "apply_token"]


def test_blocks_now():
    assert gr.blocks_now(RULES, datetime(2026, 12, 8, 11, 30)) == ["C"]          # Tue C block
    assert gr.blocks_now(RULES, datetime(2026, 12, 8, 13, 20)) == ["G"]          # Tue G starts
    assert gr.blocks_now(RULES, datetime(2026, 12, 8, 13, 14)) == []             # Tue C just ended
    assert gr.blocks_now(RULES, datetime(2026, 12, 5, 11, 30)) == []             # Saturday
    for day in range(7, 12):  # the 3:30 run is never inside a block
        assert gr.blocks_now(RULES, datetime(2026, 12, day, 15, 30)) == []


# --- quiz-makeup
def test_quiz_makeup_rule_and_2_1_pick():
    p = gr.params(RULES, "quiz-makeup")
    assert (p["minSkills"], p["maxSkills"], p["threshold"]) == (1, 3, 60)
    assert p["partialCredit"] is True and p["sameSkillsAllSections"] is True and p["makeupPageMirrorsDescription"] is True
    assert p["credit"] == "average" and p["unpracticed"] == 0 and p["apply"] == "raise_only"
    assert p["capValue"] == 100 and "avg(fullSmartScores" in p["formula"]
    assert p["selectionOrder"] == ["quiz_coverage", "closeness"]
    picks = gr.load_quiz_makeup()
    assert picks["2-1"]["codes"] == ["KQL", "URV", "L8C"]
    assert picks["2-1"]["partialCredit"] is True and picks["2-1"]["rule"] == "average" and picks["2-1"]["threshold"] == 60
    for les, pick in picks.items():
        assert gr.validate_pick(les, pick, RULES) == [], les


def test_validate_pick_rejects_four_skills_and_old_all_or_nothing_rule():
    bad = {"codes": ["A", "B", "C", "D"], "threshold": 60, "rule": "all", "partialCredit": False,
           "decidedOn": "x", "decidedBy": "x", "reason": "x"}
    probs = gr.validate_pick("x", bad, RULES)
    assert any("4 skills" in s for s in probs)
    assert any("average" in s for s in probs)
    assert any("partialCredit false" in s for s in probs)


def test_lesson_skills_build_ignores_quiz_makeup():
    # quizMakeup sits beside lessons, so the generated lesson-skills stay unchanged.
    doc = json.loads((ROOT / "data" / "a2-lesson-skills.json").read_text(encoding="utf-8"))
    assert set(doc) == {"about", "lessons", "quizMakeup"}
    assert "quizMakeup" not in doc["lessons"]


# --- no-roster-commit
def test_no_roster_data_is_tracked():
    p = gr.params(RULES, "no-roster-commit")
    gi = (ROOT / ".gitignore").read_text(encoding="utf-8")
    assert re.search(r"^roster-local/?$", gi, re.M)
    try:
        files = subprocess.run(["git", "ls-files"], cwd=ROOT, capture_output=True, text=True, timeout=30).stdout.splitlines()
    except (OSError, subprocess.TimeoutExpired):
        pytest.skip("git not available")
    if not files:
        pytest.skip("not a git checkout")
    bad = [f for f in files if any(f.startswith(px) for px in p["forbiddenPathPrefixes"]) or f.endswith("_roster.pdf")]
    assert bad == []
