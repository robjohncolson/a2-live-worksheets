"""Column-meta parsing + title normalisation (no browser, no live Schoology).

Pins the 2026-12-05 gradebook-ledger fixes: a row-0 cell aria-label such as
"<student>, <title>, 0 out of 3 points, Missing" used to leak ", 0 out of N points" into
column titles and lose N (so the ledger defaulted to 100 points).
"""
from __future__ import annotations

import os
import sys
import types
import unittest
from unittest import mock

TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(TESTS_DIR)
sys.path.insert(0, os.path.join(REPO_ROOT, "tools"))
sys.path.insert(0, os.path.join(REPO_ROOT, "tools", "cdp"))
sys.modules.setdefault(
    "websocket",
    types.SimpleNamespace(WebSocketTimeoutException=TimeoutError, create_connection=None),
)

import schoology_ops as ops  # noqa: E402
import schoology_push_ledger as push  # noqa: E402


class TestParseCellAriaLabel(unittest.TestCase):
    def test_missing_cell_tail_is_removed_and_points_recovered(self):
        r = ops.parse_cell_aria_label("Jane Q Doe, Web Jam KQL + URV: Vertex form (2-1), Nov 16, 0 out of 3 points, Missing")
        self.assertEqual(r, {"title": "Web Jam KQL + URV: Vertex form (2-1), Nov 16", "points": 3})

    def test_plain_graded_cell(self):
        self.assertEqual(ops.parse_cell_aria_label("Jane Q Doe, 2-1 Lesson Quiz, 17 out of 20 points"),
                         {"title": "2-1 Lesson Quiz", "points": 20})

    def test_decimal_grade_and_decimal_points(self):
        r = ops.parse_cell_aria_label("Jane Q Doe, FOIL (2-2), Nov 24, 3.5 out of 4.5 points")
        self.assertEqual(r, {"title": "FOIL (2-2), Nov 24", "points": 4.5})

    def test_blank_cell_keeps_comma_titles_whole(self):
        r = ops.parse_cell_aria_label("Jane Q Doe, Web Jam KQL (2-1), Nov 16")
        self.assertEqual(r, {"title": "Web Jam KQL (2-1), Nov 16", "points": None})

    def test_status_before_tail(self):
        r = ops.parse_cell_aria_label("Jane Q Doe, Quiz, Missing, 0 out of 20 points")
        self.assertEqual(r, {"title": "Quiz", "points": 20})

    def test_garbage(self):
        self.assertEqual(ops.parse_cell_aria_label(""), {"title": None, "points": None})
        self.assertEqual(ops.parse_cell_aria_label("OnlyOnePart"), {"title": None, "points": None})


class TestTitleNormalisation(unittest.TestCase):
    def test_strip_and_normalise(self):
        self.assertEqual(ops.strip_grade_tail("2-1 Lesson Quiz, 0 out of 20 points"), "2-1 Lesson Quiz")
        self.assertEqual(ops.normalize_column_title("  2-1 Lesson Quiz, 0 out of 20 points, Missing "), "2-1 lesson quiz")
        self.assertEqual(ops.normalize_column_title("Web Jam, Nov 16"), "web jam, nov 16")


class FakeMetaCDP:
    def __init__(self, raw):
        self.raw = raw

    def eval_js(self, _expr):
        return self.raw


class TestReadColumnMeta(unittest.TestCase):
    def test_prefers_header_title_and_reads_points_and_nid(self):
        cdp = FakeMetaCDP({
            "0": {"aria": "Jane Q Doe, Web Jam (2-1), Nov 16, 0 out of 3 points, Missing", "category": None,
                  "headerTitle": "Web Jam (2-1), Nov 16", "nid": "8653424577"},
            "1": {"aria": "Jane Q Doe, 2-1 Lesson Quiz, 0 out of 20 points, Missing", "category": None,
                  "headerTitle": None, "nid": None},
        })
        meta = ops._read_column_meta(cdp)
        self.assertEqual(meta["0"]["title"], "Web Jam (2-1), Nov 16")
        self.assertEqual(meta["0"]["points"], 3)
        self.assertEqual(meta["0"]["nid"], "8653424577")
        self.assertEqual(meta["1"]["title"], "2-1 Lesson Quiz")   # parsed fallback, no leaked tail
        self.assertEqual(meta["1"]["points"], 20)


class TestPushTitleMatching(unittest.TestCase):
    def test_leaked_live_title_still_reuses_the_unbound_column(self):
        ledger = {
            "schemaVersion": "a2-gradebook-ledger/v1",
            "columns": {"C/TI:2-1:5": {
                "section": "C", "columnKey": "TI:2-1:5", "title": "2-1 Try It 5", "category": "Assignments",
                "kind": "try_it", "maxPoints": 10, "dueDate": "2026-12-04", "lesson": "2-1", "tryIt": 5,
                "schoologyAssignmentId": None,
            }},
            "cells": {},
        }
        live = {"columns": [{"columnKey": "3", "title": "2-1 Try It 5, 0 out of 10 points", "points": None}], "cells": {}}
        plan = push.plan_ledger_push(ledger, "C", live_snapshot=live)
        self.assertEqual(plan["createColumns"], [])
        self.assertEqual(plan["reuseColumns"], {"TI:2-1:5": "3"})


def _ledger_with_nid(grid_index="2", nid="8664408808", title="2-1 Lesson Quiz"):
    return {
        "schemaVersion": "a2-gradebook-ledger/v1",
        "columns": {"C/SCH:2": {
            "section": "C", "columnKey": "SCH:2", "title": title, "category": "Assessments",
            "kind": "quiz", "maxPoints": 20, "dueDate": "2026-12-04",
            "schoologyAssignmentId": grid_index, "schoologyNid": nid,
        }},
        "cells": {"C/SCH:2/u1": {
            "section": "C", "columnKey": "SCH:2", "username": "u1", "score": 17, "missing": False,
            "syncedScore": None, "syncedMissing": None,
        }},
    }


class TestPushResolvesIndexByNid(unittest.TestCase):
    def test_stale_stored_index_is_replaced_by_the_live_index_for_the_same_nid(self):
        ledger = _ledger_with_nid(grid_index="2")
        live = {"columns": [
            {"columnKey": "2", "title": "Other thing", "points": 10, "nid": "111"},
            {"columnKey": "5", "title": "2-1 Lesson Quiz", "points": 20, "nid": "8664408808"},
        ], "cells": {}}
        plan = push.plan_ledger_push(ledger, "C", live_snapshot=live, uid_map={"u1": "901"})
        self.assertEqual(plan["reuseColumns"], {"SCH:2": "5"})
        self.assertEqual(plan["cellActions"][0]["schoologyColumnId"], "5")

    def test_without_a_live_snapshot_the_stored_index_is_used(self):
        plan = push.plan_ledger_push(_ledger_with_nid(grid_index="2"), "C", uid_map={"u1": "901"})
        self.assertEqual(plan["reuseColumns"], {"SCH:2": "2"})


class TestApplyStoresNidAndIndexSeparately(unittest.TestCase):
    def test_created_column_gets_nid_in_schoologyNid_and_live_index_in_schoologyAssignmentId(self):
        ledger = {
            "schemaVersion": "a2-gradebook-ledger/v1",
            "columns": {"C/TI:2-1:5": {
                "section": "C", "columnKey": "TI:2-1:5", "title": "2-1 Try It 5", "category": "Assignments",
                "kind": "try_it", "maxPoints": 10, "dueDate": "2026-12-04", "lesson": "2-1", "tryIt": 5,
                "schoologyAssignmentId": None,
            }},
            "cells": {"C/TI:2-1:5/u1": {
                "section": "C", "columnKey": "TI:2-1:5", "username": "u1", "score": 8, "missing": False,
                "syncedScore": None, "syncedMissing": None,
            }},
        }
        snap = {"courseId": "8537065947", "students": [{"studentId": "901", "rowIndex": 0}], "columns": [], "cells": {}}
        writes = []
        with mock.patch.object(ops, "snapshot_gradebook", return_value=snap), \
             mock.patch.object(ops, "list_categories", return_value={"Assignments": "c1"}), \
             mock.patch.object(ops, "list_marking_periods", return_value=[{"id": "mp2", "start": "2026-11-01", "end": "2027-01-31"}]), \
             mock.patch.object(push.lib, "marking_period_for_date", return_value="mp2"), \
             mock.patch.object(ops, "add_assignment", return_value={"ok": True, "assignment_id": "8690000001", "error": None}), \
             mock.patch.object(ops, "move_assignments_into_folder", return_value={}), \
             mock.patch.object(ops, "gradebook_url", return_value="about:blank"), \
             mock.patch.object(ops, "inject_helpers"), \
             mock.patch.object(ops, "_read_column_meta", return_value={"11": {"title": "2-1 Try It 5", "points": 10, "nid": "8690000001"}}), \
             mock.patch.object(ops, "write_grade_to_cell", side_effect=lambda cdp, col, row, val: writes.append((col, row, val)) or {"ok": True}):
            cdp = mock.MagicMock()
            res = push.apply_ledger_push(cdp, ledger, "C", uid_map={"u1": "901"})
        col = ledger["columns"]["C/TI:2-1:5"]
        self.assertTrue(res["ok"], res)
        self.assertEqual(col["schoologyNid"], "8690000001")
        self.assertEqual(col["schoologyAssignmentId"], "11")      # grid index, NOT the nid
        self.assertEqual(writes, [("11", 0, 8.0)])                # cell written by index


class TestSnapshotCarriesNid(unittest.TestCase):
    def test_snapshot_gradebook_columns_include_nid(self):
        meta = {"0": {"title": "Quiz", "points": 20, "category": None, "nid": "123"}}
        with mock.patch.object(ops, "gradebook_url", return_value="about:blank"), \
             mock.patch.object(ops, "inject_helpers"), \
             mock.patch.object(ops, "list_students", return_value=[]), \
             mock.patch.object(ops, "list_assignments", return_value=[{"columnKey": "0", "isAggregate": False}]), \
             mock.patch.object(ops, "_read_column_meta", return_value=meta):
            snap = ops.snapshot_gradebook(mock.MagicMock(), "8537065947")
        self.assertEqual(snap["columns"], [{"columnKey": "0", "title": "Quiz", "points": 20, "category": None, "nid": "123"}])


if __name__ == "__main__":
    unittest.main()