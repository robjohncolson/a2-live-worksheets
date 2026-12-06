"""Hard gate: an --apply refuses on make-up lint HIGHs, an unreadable lint, or a class block in session."""
import json
import sys
from datetime import datetime
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import grading_rules as gr  # noqa: E402
import schoology_push_ledger as push  # noqa: E402

RULES = gr.load_rules()
SAT = datetime(2026, 12, 5, 15, 30)
TUE_C = datetime(2026, 12, 8, 11, 30)
LINT_C_BAD = {"available": True, "ok": False, "blockingSections": ["C"], "counts": {"HIGH": 1}}
LINT_OK = {"available": True, "ok": True, "blockingSections": []}


def test_gate_blocks_only_failing_section():
    g = push.apply_gates(["C", "D", "G"], rules=RULES, lint=LINT_C_BAD, now_ny=SAT)
    assert g["refuseAll"] is None and g["blocked"] == {"C": "makeup_lint_blocked"} and g["exit"] == 3


def test_gate_passes_clean_lint():
    g = push.apply_gates(["C"], rules=RULES, lint=LINT_OK, now_ny=SAT)
    assert g == {"refuseAll": None, "exit": None, "blocked": {}, "classBlocks": []}


def test_gate_fails_closed_when_lint_unavailable():
    g = push.apply_gates(["C"], rules=RULES, lint={"available": False}, now_ny=SAT)
    assert g["refuseAll"] == "makeup_lint_unavailable" and g["exit"] == 3


def test_class_block_refuses_everything_first():
    g = push.apply_gates(["D"], rules=RULES, lint=LINT_OK, now_ny=TUE_C)
    assert g["refuseAll"] == "class_block_in_progress" and g["exit"] == 4 and g["classBlocks"] == ["C"]


def test_overrides_are_explicit():
    assert push.apply_gates(["C"], rules=RULES, lint=LINT_C_BAD, now_ny=SAT, skip_makeup_lint=True)["blocked"] == {}
    g = push.apply_gates(["C"], rules=RULES, lint=LINT_OK, now_ny=TUE_C, allow_during_class=True)
    assert g["refuseAll"] is None


def test_preflight_never_raises_without_inventory(tmp_path):
    out = push.makeup_preflight(["C"], ledger={}, snapshot_path=str(tmp_path / "none.json"),
                                inventory_path=str(tmp_path / "missing.json"))
    assert out["available"] is False and out["error"] == "makeup_lint_unavailable"


def _bad_inventory(tmp_path):
    inv = {"capturedAt": "2026-12-05T15:00:00-05:00", "pages": {},
           "sections": {"C": {"1": {"title": "9-1 Lesson Quiz", "pts": "20", "cat": "Assessments",
                                    "due": "11/17/26", "published": True, "hasBox": True,
                                    "desc": "<p>no links</p>", "hrefs": []}}, "D": {}, "G": {}}}
    p = tmp_path / "inv.json"
    p.write_text(json.dumps(inv), encoding="utf-8")
    return p


def test_preflight_reports_counts_and_titles_only(tmp_path):
    out = push.makeup_preflight(["C"], ledger={}, snapshot_path=str(tmp_path / "none.json"),
                                inventory_path=str(_bad_inventory(tmp_path)),
                                now=datetime.fromisoformat("2026-12-05T21:00:00+00:00"))
    assert out["available"] and out["blockingSections"] == ["C"]
    assert "L1 9-1 Lesson Quiz" in out["blockingTitles"]["C"]
    assert set(out) == {"available", "ok", "counts", "byCheck", "blockingSections", "blockingTitles",
                        "capturedAt", "urlsChecked"}


@pytest.fixture
def no_edge(monkeypatch):
    def boom(*a, **k):
        raise AssertionError("must not attach to Edge when the gate refuses")
    monkeypatch.setattr(push.ops, "connect", boom)


def _ledger(tmp_path):
    p = tmp_path / "ledger.json"
    p.write_text(json.dumps({"columns": {}, "cells": {}}), encoding="utf-8")
    return p


def test_apply_refused_by_lint_never_touches_edge_or_ledger(tmp_path, monkeypatch, capsys, no_edge):
    monkeypatch.setattr(push.gr, "now_new_york", lambda: SAT)
    led = _ledger(tmp_path)
    before = led.read_bytes()
    code = push.main(["--apply", "--section", "C", "--ledger", str(led), "--makeup-inventory", str(_bad_inventory(tmp_path)),
                      "--makeup-lint-no-urls", "--from-snapshot", str(tmp_path / "none.json")])
    out = json.loads(capsys.readouterr().out)
    assert code == 3 and out["results"]["C"]["error"] == "makeup_lint_blocked"
    assert led.read_bytes() == before


def test_apply_refused_during_class(tmp_path, monkeypatch, capsys, no_edge):
    monkeypatch.setattr(push.gr, "now_new_york", lambda: TUE_C)
    code = push.main(["--apply", "--section", "D", "--ledger", str(_ledger(tmp_path)),
                      "--makeup-inventory", str(_bad_inventory(tmp_path)), "--makeup-lint-no-urls"])
    assert code == 4 and json.loads(capsys.readouterr().out)["error"] == "class_block_in_progress"


def test_apply_refused_when_lint_cannot_run(tmp_path, monkeypatch, capsys, no_edge):
    monkeypatch.setattr(push.gr, "now_new_york", lambda: SAT)
    code = push.main(["--apply", "--section", "C", "--ledger", str(_ledger(tmp_path)),
                      "--makeup-inventory", str(tmp_path / "missing.json"), "--makeup-lint-no-urls"])
    assert code == 3 and json.loads(capsys.readouterr().out)["error"] == "makeup_lint_unavailable"


def test_dry_run_reports_lint_but_never_blocks(tmp_path, capsys):
    snap = tmp_path / "snap.json"
    snap.write_text(json.dumps({"C": {"columns": [], "cells": {}}}), encoding="utf-8")
    code = push.main(["--dry-run", "--section", "C", "--ledger", str(_ledger(tmp_path)), "--from-snapshot", str(snap),
                      "--makeup-inventory", str(_bad_inventory(tmp_path))])
    out = json.loads(capsys.readouterr().out)
    assert code == 0 and out["makeupLint"]["blockingSections"] == ["C"]
