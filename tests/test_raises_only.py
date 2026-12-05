"""Raises-only guard tests. Fake plans only; no ledger, no Schoology."""
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
from schoology_raises_only import is_score_raise, validate_raises_only, load_section_snapshot


def _raise(**kw):
    base = {"targetScore": 100, "targetMissing": False, "prevScore": 0, "prevMissing": True, "teacherPinned": False}
    base.update(kw)
    return base


def test_is_raise_from_missing():
    assert is_score_raise(_raise()) is True


def test_is_raise_numeric():
    assert is_score_raise(_raise(prevMissing=False, prevScore=60, targetScore=100)) is True
    assert is_score_raise(_raise(prevMissing=False, prevScore=100, targetScore=100)) is False
    assert is_score_raise(_raise(prevMissing=False, prevScore=80, targetScore=70)) is False


def test_missing_flag_is_not_a_raise():
    assert is_score_raise(_raise(targetMissing=True, targetScore=0)) is False


def test_validate_ok_raises_only():
    plan = {"createColumns": [], "cellActions": [_raise()], "blockedLower": [], "teacherPinnedSkipped": [{"columnKey": "X"}]}
    v = validate_raises_only(plan)
    assert v["ok"] is True
    assert v["reasons"] == []
    assert v["raiseActions"] == 1
    assert v["teacherPinnedSkippedCount"] == 1


def test_refuse_create():
    v = validate_raises_only({"createColumns": [{"columnKey": "NEW"}], "cellActions": [_raise()], "blockedLower": []})
    assert v["ok"] is False
    assert "creates" in v["reasons"]


def test_refuse_lower_and_blocked():
    v = validate_raises_only({
        "createColumns": [],
        "cellActions": [_raise(prevMissing=False, prevScore=90, targetScore=80)],
        "blockedLower": [{"columnKey": "Q"}],
    })
    assert v["ok"] is False
    assert "non_raise" in v["reasons"]
    assert "blockedLower" in v["reasons"]


def test_refuse_pinned_in_actions():
    v = validate_raises_only({"createColumns": [], "cellActions": [_raise(teacherPinned=True)], "blockedLower": []})
    assert v["ok"] is False
    assert "pinned_not_skipped" in v["reasons"]


def test_refuse_deletes():
    v = validate_raises_only({"createColumns": [], "deleteActions": [{"nid": "1"}], "cellActions": [_raise()]})
    assert v["ok"] is False
    assert "deletes" in v["reasons"]


def test_empty_actions_ok():
    v = validate_raises_only({"createColumns": [], "cellActions": [], "blockedLower": []})
    assert v["ok"] is True


def test_load_all_wrapper():
    data = {"C": {"cells": {}, "columns": []}, "D": {"cells": {"x": 1}, "columns": []}}
    assert load_section_snapshot(data, "C")["columns"] == []
    assert "x" in load_section_snapshot(data, "d")["cells"]


if __name__ == "__main__":
    failed = 0
    for name, fn in list(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
                print(f"ok  {name}")
            except Exception as e:
                failed += 1
                print(f"FAIL {name}: {e}")
    raise SystemExit(failed)
