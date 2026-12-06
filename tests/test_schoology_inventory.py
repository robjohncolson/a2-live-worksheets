"""Inventory builder with a fake in-page evaluator (no Edge)."""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import schoology_inventory as si  # noqa: E402

SNAP = {"G": {"columns": [{"nid": "11", "title": "9-1 Lesson Quiz"}, {"nid": "12", "title": "Broken"}], "cells": {"x": 1}}}
PAGE_DESC = '<p>See <a href="https://lynnschools.schoology.com/page/900001">page</a></p>'


def fake_ev(js, url):
    if js is si.FORM_JS:
        assert url.startswith("/assignment/edit/")
        if "/11/" in url:
            return {"status": 200, "form": True, "title": "9-1 Lesson Quiz", "pts": "20", "cat": "Assessments",
                    "period": "MP2", "due": "11/19/26", "published": True, "hasBox": True, "desc": PAGE_DESC}
        return {"status": 403}
    if js is si.PAGE_JS:
        return {"status": 200, "title": "Make-up: 9-1", "body": "<p>body</p>", "links": ["https://www.ixl.com/math/algebra-2/x"]}
    if js is si.FOLDER_JS:
        if url.endswith("?f=77"):
            return {"status": 200, "folders": [], "items": [{"kind": "page", "nid": "900002", "title": "Make-up: Jam"},
                                                             {"kind": "page", "nid": "5", "title": "Notes"}]}
        return {"status": 200, "folders": [{"id": "77", "title": "Q2 Nov-Jan"}, {"id": "78", "title": "Q1"}], "items": []}
    raise AssertionError(url)


def test_build_inventory_reads_forms_pages_and_tree():
    inv = si.build_inventory(fake_ev, SNAP, ["G"], now="2026-12-05T21:00:00-05:00")
    assert inv["kind"] == "a2-makeup-inventory" and inv["capturedAt"].startswith("2026-12-05")
    g = inv["sections"]["G"]
    assert list(g) == ["11"] and g["11"]["hrefs"] == ["https://lynnschools.schoology.com/page/900001"]
    assert set(inv["pages"]) == {"900001", "900002"} and inv["pages"]["900001"]["sections"] == ["G"]
    assert inv["errors"] == [{"section": "G", "nid": "12", "error": "form_status_403"}]


def test_inventory_never_carries_gradebook_cells():
    inv = si.build_inventory(fake_ev, SNAP, ["G"], tree=False)
    assert "cells" not in str(inv.keys()) and "900002" not in inv["pages"]
    s = si.summary(inv, "x.json")
    assert set(s) >= {"sections", "pagesCount", "pagesWithIxlLinkCount", "errorsCount"}
    assert s["sections"]["G"] == {"assignmentsCount": 1, "withIxlLinkCount": 0} and s["errorsCount"] == 1
    assert "desc" not in str(s) and "title" not in str(s)


def test_parsers_are_pure_and_reads_are_schoology_get_only():
    for js in (si.FORM_JS, si.PAGE_JS, si.FOLDER_JS):
        low = js.lower()
        for bad in ("fetch(", ".submit(", ".click(", "location", "xmlhttprequest", ".value ="):
            assert bad not in low, bad
    r = object.__new__(si.CdpReader)
    import pytest
    with pytest.raises(si.InventoryError) as e:
        r.get("https://example.com/x")
    assert e.value.code == "bad_url"
