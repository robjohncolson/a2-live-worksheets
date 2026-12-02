"""Unit tests for tools/schoology_push_ledger.py (mocked/pure only; no browser)."""
from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest

TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(TESTS_DIR)
sys.path.insert(0, os.path.join(REPO_ROOT, "tools"))

import schoology_push_ledger as push  # noqa: E402


def _sample_ledger():
    return {
        "schemaVersion": "a2-gradebook-ledger/v1",
        "columns": {
            "C/IXL:2026-12-02:KQL": {
                "section": "C",
                "columnKey": "IXL:2026-12-02:KQL",
                "title": "2026-12-02 IXL KQL",
                "category": "Engagement",
                "kind": "ixl_engagement",
                "maxPoints": 10,
                "dueDate": "2026-12-02",
                "ixlCodes": ["KQL"],
                "description": None,
                "schoologyAssignmentId": None,
            },
            "C/TI:2-1:5": {
                "section": "C",
                "columnKey": "TI:2-1:5",
                "title": "2-1 Try It 5",
                "category": "Assignments",
                "kind": "try_it",
                "maxPoints": 10,
                "dueDate": "2026-12-04",
                "lesson": "2-1",
                "tryIt": 5,
                "schoologyAssignmentId": "555001",
            },
        },
        "cells": {
            "C/IXL:2026-12-02:KQL/u_s1": {
                "section": "C",
                "columnKey": "IXL:2026-12-02:KQL",
                "username": "u_s1",
                "score": 0,
                "missing": True,
                "syncedScore": None,
                "syncedMissing": None,
            },
            "C/TI:2-1:5/u_s1": {
                "section": "C",
                "columnKey": "TI:2-1:5",
                "username": "u_s1",
                "score": 10,
                "missing": False,
                "syncedScore": 0,
                "syncedMissing": True,
            },
            "C/TI:2-1:5/u_s2": {
                "section": "C",
                "columnKey": "TI:2-1:5",
                "username": "u_s2",
                "score": 6,
                "missing": False,
                "syncedScore": 9,
                "syncedMissing": False,
            },
            "C/TI:2-1:5/u_s3": {
                "section": "C",
                "columnKey": "TI:2-1:5",
                "username": "u_s3",
                "score": 8,
                "missing": False,
                "syncedScore": 8,
                "syncedMissing": False,
            },
        },
    }


class TestPlanLedgerPush(unittest.TestCase):
    def test_plans_creations_missing_clearing_and_blocks_lower(self):
        ledger = _sample_ledger()
        plan = push.plan_ledger_push(ledger, "C", uid_map={"u_s1": "901", "u_s2": "902", "u_s3": "903"})

        self.assertEqual(len(plan["createColumns"]), 1)
        col = plan["createColumns"][0]
        self.assertEqual(col["columnKey"], "IXL:2026-12-02:KQL")
        self.assertEqual(col["category"], "Engagement")
        self.assertIn("SmartScore 60", col["description"])

        # u_s3 unchanged -> skipped
        self.assertEqual(plan["skippedCount"], 1)
        # u_s2 9 -> 6 blocked unless force_lower=True
        self.assertEqual(len(plan["blockedLower"]), 1)
        self.assertEqual(plan["blockedLower"][0]["username"], "u_s2")

        actions = {(a["columnKey"], a["username"]): a for a in plan["cellActions"]}
        self.assertTrue(actions[("IXL:2026-12-02:KQL", "u_s1")]["targetMissing"])
        self.assertTrue(actions[("TI:2-1:5", "u_s1")]["clearMissingFirst"])
        self.assertEqual(actions[("TI:2-1:5", "u_s1")]["targetScore"], 10.0)

    def test_rehydrate_and_force_lower(self):
        ledger = _sample_ledger()
        live_snap = {
            "columns": [{"columnKey": "555001", "title": "2-1 Try It 5"}],
            "cells": {
                "901/555001": {"score": None, "missing": False},
                "902/555001": {"score": 9.0, "missing": False},
                "903/555001": {"score": 8.0, "missing": False},
            },
        }
        plan = push.plan_ledger_push(
            ledger, "C", live_snapshot=live_snap,
            uid_map={"u_s1": "901", "u_s2": "902", "u_s3": "903"},
            force_lower=True, rehydrate=True,
        )
        actions = {(a["columnKey"], a["username"]): a for a in plan["cellActions"]}
        self.assertIn(("TI:2-1:5", "u_s2"), actions)
        self.assertEqual(actions[("TI:2-1:5", "u_s2")]["targetScore"], 6.0)
        self.assertNotIn(("TI:2-1:5", "u_s3"), actions)

    def test_flags_naked_missing_ixl_columns(self):
        ledger = _sample_ledger()
        ledger["columns"]["C/IXL:2026-12-02:KQL"]["ixlCodes"] = []
        ledger["columns"]["C/IXL:2026-12-02:KQL"]["description"] = "No link here"
        plan = push.plan_ledger_push(ledger, "C")
        self.assertEqual(len(plan["missingLinkWarnings"]), 1)
        self.assertEqual(plan["missingLinkWarnings"][0]["columnKey"], "IXL:2026-12-02:KQL")

    def test_dry_run_cli(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "ledger.json")
            with open(path, "w", encoding="utf-8") as f:
                json.dump(_sample_ledger(), f)
            rc = push.main(["--section", "C", "--ledger", path, "--dry-run"])
            self.assertEqual(rc, 0)

    def test_live_override_guard_and_teacher_pinned_skip(self):
        ledger = _sample_ledger()
        # u_s1 previously synced as Missing (0); teacher cleared it live in Schoology to blank
        ledger["cells"]["C/IXL:2026-12-02:KQL/u_s1"]["syncedScore"] = 0
        ledger["cells"]["C/IXL:2026-12-02:KQL/u_s1"]["syncedMissing"] = True
        ledger["columns"]["C/IXL:2026-12-02:KQL"]["schoologyAssignmentId"] = "555009"
        # u_s4 is pinned by teacher after a manual edit
        ledger["cells"]["C/TI:2-1:5/u_s4"] = {
            "section": "C",
            "columnKey": "TI:2-1:5",
            "username": "u_s4",
            "score": 10,
            "missing": False,
            "syncedScore": 8,
            "syncedMissing": False,
            "teacherPinned": True,
        }
        # u_s5 was explicitly cleared to blank
        ledger["cells"]["C/TI:2-1:5/u_s5"] = {
            "section": "C",
            "columnKey": "TI:2-1:5",
            "username": "u_s5",
            "score": None,
            "missing": False,
            "cleared": True,
            "syncedScore": None,
            "syncedMissing": False,
        }
        live_snap = {
            "columns": [
                {"columnKey": "555001", "title": "2-1 Try It 5"},
                {"columnKey": "555009", "title": "2026-12-02 IXL KQL"},
            ],
            "cells": {
                "901/555009": {"score": None, "missing": False},
                "901/555001": {"score": 0, "missing": True},
                "902/555001": {"score": 9.0, "missing": False},
                "903/555001": {"score": 8.0, "missing": False},
                "904/555001": {"score": 10.0, "missing": False},
                "905/555001": {"score": None, "missing": False},
            },
        }
        plan = push.plan_ledger_push(
            ledger, "C", live_snapshot=live_snap,
            uid_map={"u_s1": "901", "u_s2": "902", "u_s3": "903", "u_s4": "904", "u_s5": "905"},
        )
        actions = {(a["columnKey"], a["username"]): a for a in plan["cellActions"]}
        self.assertNotIn(("IXL:2026-12-02:KQL", "u_s1"), actions)
        self.assertEqual(len(plan["teacherOverrides"]), 1)
        self.assertEqual(plan["teacherOverrides"][0]["username"], "u_s1")
        self.assertNotIn(("TI:2-1:5", "u_s4"), actions)
        self.assertEqual(len(plan["teacherPinnedSkipped"]), 1)
        self.assertNotIn(("TI:2-1:5", "u_s5"), actions)

    def test_learned_preferences_honored_for_new_columns(self):
        ledger = _sample_ledger()
        ledger["columns"]["C/IXL:2026-12-02:KQL"]["category"] = None
        ledger["columns"]["C/IXL:2026-12-02:KQL"]["maxPoints"] = None
        ledger["preferences"] = {
            "byKind": {"ixl_engagement": {"category": "Assignments", "maxPoints": 15}},
            "bySection": {},
        }
        plan = push.plan_ledger_push(ledger, "C")
        created = {c["columnKey"]: c for c in plan["createColumns"]}
        self.assertEqual(created["IXL:2026-12-02:KQL"]["category"], "Assignments")
        self.assertEqual(created["IXL:2026-12-02:KQL"]["points"], 15)


if __name__ == "__main__":
    unittest.main()
