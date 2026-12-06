"""schoology_push_ledger.py -- Push or rehydrate local gradebook ledger to Schoology.

Defaults strictly to --dry-run. Live writes require --apply.
ASCII only. LF line endings.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from datetime import datetime, timedelta
from typing import Optional

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(SCRIPT_DIR)
DEFAULT_LEDGER_PATH = os.path.join(REPO_ROOT, "roster-local", "gradebook", "ledger.json")

sys.path.insert(0, SCRIPT_DIR)
import schoology_sync_lib as lib  # noqa: E402
import schoology_ops as ops  # noqa: E402
from schoology_raises_only import (  # noqa: E402
    is_score_raise,
    load_section_snapshot as _load_section_snapshot_data,
    plan_summary,
    validate_raises_only,
)

import grading_rules as gr  # noqa: E402

# Exit codes added for the make-up gate (0/1/2 keep their old meaning).
EXIT_MAKEUP_LINT_BLOCKED = 3
EXIT_CLASS_BLOCK = 4

SECTION_TO_COURSE_ID = {
    "C": "8537065947",
    "D": "8537065922",
    "G": "8537065934",
}


def _eastern_offset_hours(utc_dt: datetime) -> int:
    def nth_sunday(month: int, n: int) -> datetime:
        first = datetime(utc_dt.year, month, 1)
        first_sun = first + timedelta(days=(6 - first.weekday()) % 7)
        return first_sun + timedelta(days=7 * (n - 1))
    start = nth_sunday(3, 2).replace(hour=7)
    end = nth_sunday(11, 1).replace(hour=6)
    return -4 if start <= utc_dt < end else -5


def now_ny_iso() -> str:
    now_utc = datetime.utcnow()
    off = _eastern_offset_hours(now_utc)
    local_dt = now_utc + timedelta(hours=off)
    return f"{local_dt.strftime('%Y-%m-%dT%H:%M:%S')}{off:+03d}:00"


def normalize_section(raw: str) -> str:
    sec = str(raw or "").strip().upper().replace("PERIOD", "").strip()
    if sec not in SECTION_TO_COURSE_ID:
        raise ValueError(f"Invalid section {raw!r}; expected C, D, or G")
    return sec


def effective_kind_rules(ledger: dict, kind: str, section: str) -> dict:
    """Overlay active learned preferences on top of built-in category/maxPoints defaults."""
    eff = {
        "category": lib.ledger_assignment_category(kind),
        "maxPoints": int(lib.ledger_assignment_points(kind)),
    }
    prefs = ledger.get("preferences") or {}
    kind_patch = (prefs.get("byKind") or {}).get(kind)
    if isinstance(kind_patch, dict):
        if kind_patch.get("category"):
            eff["category"] = kind_patch["category"]
        if kind_patch.get("maxPoints") is not None:
            eff["maxPoints"] = int(kind_patch["maxPoints"])
    sec_patch = ((prefs.get("bySection") or {}).get(section) or {}).get(kind)
    if isinstance(sec_patch, dict):
        if sec_patch.get("category"):
            eff["category"] = sec_patch["category"]
        if sec_patch.get("maxPoints") is not None:
            eff["maxPoints"] = int(sec_patch["maxPoints"])
    return eff


def plan_ledger_push(
    ledger: dict,
    section: str,
    *,
    live_snapshot: Optional[dict] = None,
    uid_map: Optional[dict] = None,
    force_lower: bool = False,
    rehydrate: bool = False,
) -> dict:
    """Compute idempotent Schoology column creations and cell grade/missing actions."""
    sec = normalize_section(section)
    uid_map = uid_map or {}
    columns = [
        c for c in (ledger.get("columns") or {}).values()
        if c.get("section") == sec
    ]
    columns.sort(key=lambda c: (c.get("dueDate") or "", c.get("columnKey") or ""))

    live_by_title = {}
    live_by_nid = {}
    live_cells = {}
    if live_snapshot:
        for lc in live_snapshot.get("columns") or []:
            if lc.get("nid"):
                live_by_nid[str(lc["nid"])] = lc.get("columnKey")
            # Normalised key: a leaked ", N out of M points" tail must not break matching.
            live_by_title[ops.normalize_column_title(lc.get("title"))] = lc.get("columnKey")
        live_cells = live_snapshot.get("cells") or {}

    create_columns = []
    reuse_columns = {}
    col_by_key = {c["columnKey"]: c for c in columns}
    catalog = lib.load_ixl_skill_catalog()
    planned_desc = {}
    for col in columns:
        ck = col["columnKey"]
        # Resolve the CURRENT grid index (what cells are read/written by): stable nid first, then
        # normalised title, then the stored index (may be stale; only trusted without a live read).
        nid = col.get("schoologyNid")
        existing_id = (
            (live_by_nid.get(str(nid)) if nid else None)
            or live_by_title.get(ops.normalize_column_title(col.get("title")))
            or col.get("schoologyAssignmentId")
        )
        desc = col.get("description") or lib.assignment_description(
            col.get("kind", "try_it"),
            title=col.get("title", ""),
            lesson=col.get("lesson") or "",
            try_it=col.get("tryIt"),
            ixl_codes=col.get("ixlCodes"),
            ixl_urls=col.get("ixlUrls"),
            catalog=catalog,
        )
        planned_desc[ck] = desc
        eff = effective_kind_rules(ledger, col.get("kind", "try_it"), sec)
        if existing_id:
            reuse_columns[ck] = str(existing_id)
        else:
            create_columns.append({
                "columnKey": ck,
                "title": col.get("title") or ck,
                "category": col.get("category") or eff["category"],
                "points": int(col.get("maxPoints") or eff["maxPoints"]),
                "dueDate": col.get("dueDate"),
                "description": desc,
            })

    cell_actions = []
    skipped = []
    blocked_lower = []
    teacher_overrides = []
    teacher_pinned_skipped = []

    for cell in sorted((ledger.get("cells") or {}).values(), key=lambda x: (x.get("columnKey", ""), x.get("username", ""))):
        if cell.get("section") != sec:
            continue
        ck = cell["columnKey"]
        username = cell["username"]

        if cell.get("cleared") and not rehydrate:
            skipped.append({"columnKey": ck, "username": username})
            continue
        if cell.get("teacherPinned") and not force_lower and not rehydrate:
            teacher_pinned_skipped.append({"columnKey": ck, "username": username})
            continue

        uid = str(uid_map.get(username) or username)
        target_missing = bool(cell.get("missing"))
        target_score = 0 if target_missing else float(cell.get("score") or 0)

        schoology_col_id = reuse_columns.get(ck)
        live_state = live_cells.get(f"{uid}/{schoology_col_id}") if (live_snapshot and schoology_col_id) else None

        # 3-way live drift guard: never clobber a manual teacher edit made in Schoology after last sync
        if live_state is not None and not rehydrate:
            synced_score = cell.get("syncedScore")
            synced_missing = cell.get("syncedMissing")
            if synced_score is not None or synced_missing is not None:
                live_score = live_state.get("score")
                live_missing = bool(live_state.get("missing"))
                synced_missing_bool = bool(synced_missing)

                if live_missing != synced_missing_bool:
                    live_matches_synced = False
                elif live_missing and synced_missing_bool:
                    live_matches_synced = True
                elif live_score is None and synced_score is None:
                    live_matches_synced = True
                elif live_score is not None and synced_score is not None:
                    live_matches_synced = abs(float(live_score) - float(synced_score)) < 1e-6
                else:
                    live_matches_synced = False

                if target_missing != synced_missing_bool:
                    ledger_matches_synced = False
                elif target_missing and synced_missing_bool:
                    ledger_matches_synced = True
                elif synced_score is None:
                    ledger_matches_synced = False
                else:
                    ledger_matches_synced = abs(float(target_score) - float(synced_score)) < 1e-6

                if not live_matches_synced and ledger_matches_synced:
                    teacher_overrides.append({
                        "columnKey": ck,
                        "username": username,
                        "syncedScore": synced_score,
                        "syncedMissing": synced_missing_bool,
                        "liveScore": live_score,
                        "liveMissing": live_missing,
                    })
                    continue

        if live_state is not None:
            prev_score = live_state.get("score")
            prev_missing = bool(live_state.get("missing"))
        elif rehydrate:
            prev_score = None
            prev_missing = None
        else:
            prev_score = cell.get("syncedScore")
            prev_missing = cell.get("syncedMissing")

        if (live_state is not None or not rehydrate) and prev_score == target_score and prev_missing == target_missing:
            skipped.append({"columnKey": ck, "username": username})
            continue

        # Never-lower-grade guard against live/synced numeric scores
        if not force_lower and prev_score is not None and not prev_missing:
            if (target_missing and float(prev_score) > 0) or (not target_missing and target_score < float(prev_score)):
                blocked_lower.append({
                    "columnKey": ck,
                    "username": username,
                    "existingScore": prev_score,
                    "targetScore": target_score,
                    "targetMissing": target_missing,
                })
                continue

        cell_actions.append({
            "columnKey": ck,
            "username": username,
            "schoologyUid": uid,
            "schoologyColumnId": schoology_col_id,
            "targetScore": target_score,
            "targetMissing": target_missing,
            "clearMissingFirst": bool(prev_missing) and not target_missing,
            "prevScore": prev_score,
            "prevMissing": bool(prev_missing) if prev_missing is not None else prev_missing,
            "teacherPinned": bool(cell.get("teacherPinned")),
        })

    # "No Naked Missing" check: any IXL column receiving Missing (0) actions
    # must carry an IXL code and a clickable https://www.ixl.com/ link in its description.
    missing_cols = {a["columnKey"] for a in cell_actions if a["targetMissing"]}
    missing_link_warnings = []
    for ck in sorted(missing_cols):
        col = col_by_key.get(ck) or {}
        if col.get("kind") not in ("ixl_engagement", "ixl_assignment"):
            continue
        has_codes = bool(col.get("ixlCodes"))
        desc_str = str(planned_desc.get(ck) or col.get("description") or "")
        has_url = "https://www.ixl.com/" in desc_str
        if not has_codes or not has_url:
            missing_link_warnings.append({
                "columnKey": ck,
                "title": col.get("title") or ck,
                "hasIxlCodes": has_codes,
                "hasIxlUrl": has_url,
            })

    return {
        "section": sec,
        "courseId": SECTION_TO_COURSE_ID[sec],
        "createColumns": create_columns,
        "reuseColumns": reuse_columns,
        "cellActions": cell_actions,
        "skippedCount": len(skipped),
        "blockedLower": blocked_lower,
        "teacherOverrides": teacher_overrides,
        "teacherPinnedSkipped": teacher_pinned_skipped,
        "missingLinkWarnings": missing_link_warnings,
    }




def is_score_raise(action: dict) -> bool:
    """True iff the action raises a grade: not missing, and target > current (or filling a blank/missing)."""
    if action.get("targetMissing"):
        return False
    if action.get("teacherPinned"):
        return False
    try:
        target = float(action.get("targetScore"))
    except (TypeError, ValueError):
        return False
    prev_missing = action.get("prevMissing")
    prev_score = action.get("prevScore")
    if prev_missing or prev_score is None:
        return target > 0
    try:
        return target > float(prev_score)
    except (TypeError, ValueError):
        return False


def validate_raises_only(plan: dict) -> dict:
    """Fail closed unless the plan is raises-only: no creates, no deletes, no lowers, pinned skipped, every action a raise."""
    reasons: list[str] = []
    creates = plan.get("createColumns") or []
    if creates:
        reasons.append("creates")
    deletes = plan.get("deleteColumns") or plan.get("deleteActions") or []
    if deletes:
        reasons.append("deletes")
    blocked = plan.get("blockedLower") or []
    if blocked:
        reasons.append("blockedLower")
    actions = plan.get("cellActions") or []
    if any(a.get("teacherPinned") for a in actions):
        reasons.append("pinned_not_skipped")
    non_raises = [a for a in actions if not is_score_raise(a)]
    if non_raises:
        reasons.append("non_raise")
    return {
        "ok": not reasons,
        "reasons": reasons,
        "createColumns": len(creates),
        "deleteActions": len(deletes),
        "blockedLowerCount": len(blocked),
        "cellActions": len(actions),
        "raiseActions": len(actions) - len(non_raises),
        "nonRaiseActions": len(non_raises),
        "teacherPinnedSkippedCount": len(plan.get("teacherPinnedSkipped") or []),
    }


def load_section_snapshot(path: str, section: str) -> dict:
    """Load a --snapshot JSON (single section or ALL wrapper) for one section."""
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    return _load_section_snapshot_data(data, section)


def plan_summary(plan: dict, validation: Optional[dict] = None) -> dict:
    out = {
        "createColumns": len(plan.get("createColumns") or []),
        "reuseColumns": len(plan.get("reuseColumns") or {}),
        "cellActions": len(plan.get("cellActions") or []),
        "skippedCount": plan.get("skippedCount") or 0,
        "blockedLowerCount": len(plan.get("blockedLower") or []),
        "teacherOverridesCount": len(plan.get("teacherOverrides") or []),
        "teacherPinnedSkippedCount": len(plan.get("teacherPinnedSkipped") or []),
        "missingLinkWarningsCount": len(plan.get("missingLinkWarnings") or []),
    }
    if validation is not None:
        out["raisesOnly"] = validation
    return out

def apply_ledger_push(cdp, ledger: dict, section: str, *, uid_map: Optional[dict] = None,
                      force_lower: bool = False, rehydrate: bool = False,
                      live_snapshot: Optional[dict] = None) -> dict:
    """Execute planned column creations, Missing toggles, and grade writes via Edge CDP."""
    sec = normalize_section(section)
    course_id = SECTION_TO_COURSE_ID[sec]
    snap = live_snapshot if live_snapshot is not None else ops.snapshot_gradebook(cdp, course_id)
    plan = plan_ledger_push(ledger, sec, live_snapshot=snap, uid_map=uid_map, force_lower=force_lower, rehydrate=rehydrate)

    cats = ops.list_categories(cdp, course_id)
    mps = ops.list_marking_periods(cdp, course_id)
    students_by_uid = {str(s.get("studentId")): s for s in snap.get("students") or []}

    created_nids = {}
    errors = []
    for col in plan["createColumns"]:
        cat_id = cats.get(col["category"])
        mp_id = lib.marking_period_for_date(col["dueDate"], mps) if col["dueDate"] else None
        if not cat_id or not mp_id:
            errors.append(f"Missing category or marking period for {col['columnKey']}")
            continue
        res = ops.add_assignment(
            cdp,
            course_id,
            title=col["title"],
            points=col["points"],
            category_id=cat_id,
            grading_period_id=mp_id,
            due_date=col["dueDate"],
            description=col["description"],
        )
        if not res.get("ok"):
            errors.append(f"Failed creating {col['columnKey']}: {res.get('error')}")
            continue
        aid = res.get("assignment_id")  # the assignment NODE id (nid), not a grid index
        if aid:
            created_nids[col["columnKey"]] = str(aid)
            col_rec = ledger["columns"][f"{sec}/{col['columnKey']}"]
            col_rec["schoologyNid"] = str(aid)
            col_rec["syncedTitle"] = col["title"]
            col_rec["syncedCategory"] = col["category"]
            col_rec["syncedMaxPoints"] = col["points"]
            ops.move_assignments_into_folder(cdp, course_id, only_nids={str(aid)})

    # Newly created columns: resolve their live grid index from the nid (the cell-addressing key).
    created_ids = {}
    if created_nids:
        cdp.attach_url(ops.gradebook_url(course_id), wait_ms=3500)
        ops.inject_helpers(cdp)
        nid_to_index = {str(m.get("nid")): k for k, m in (ops._read_column_meta(cdp) or {}).items() if m.get("nid")}
        for ck, nid in created_nids.items():
            col_rec = ledger["columns"][f"{sec}/{ck}"]
            idx = nid_to_index.get(nid) or ops.find_assignment_id_by_title(cdp, col_rec["title"])
            if idx is None:
                errors.append(f"Could not resolve grid index for new column {ck} (nid {nid})")
                continue
            created_ids[ck] = str(idx)
            col_rec["schoologyAssignmentId"] = str(idx)

    snap_col_by_id = {str(sc.get("columnKey")): sc for sc in (snap.get("columns") or [])}
    for ck, aid in plan["reuseColumns"].items():
        col_rec = ledger["columns"].get(f"{sec}/{ck}")
        if not col_rec:
            continue
        # aid is the live grid index resolved in plan_ledger_push; refresh the stored one and
        # stamp the stable nid from the live snapshot.
        col_rec["schoologyAssignmentId"] = str(aid)
        sc = snap_col_by_id.get(str(aid)) or {}
        if sc.get("nid"):
            col_rec["schoologyNid"] = str(sc["nid"])
        if col_rec.get("syncedTitle") is None:
            col_rec["syncedTitle"] = sc.get("title") or col_rec.get("title")
        if col_rec.get("syncedCategory") is None:
            col_rec["syncedCategory"] = sc.get("category") or col_rec.get("category")
        if col_rec.get("syncedMaxPoints") is None:
            col_rec["syncedMaxPoints"] = sc.get("points") if sc.get("points") is not None else col_rec.get("maxPoints")

    cdp.attach_url(ops.gradebook_url(course_id), wait_ms=3500)
    ops.inject_helpers(cdp)

    pushed = 0
    for act in plan["cellActions"]:
        col_id = act["schoologyColumnId"] or created_ids.get(act["columnKey"]) or ops.find_assignment_id_by_title(
            cdp, ledger["columns"][f"{sec}/{act['columnKey']}"]["title"]
        )
        stu = students_by_uid.get(act["schoologyUid"])
        if not col_id or not stu or stu.get("rowIndex") is None:
            errors.append(f"Unmapped cell {act['columnKey']} / {act['username']}")
            continue
        row_idx = int(stu["rowIndex"])
        if act["targetMissing"]:
            mres = ops.set_cell_missing(cdp, str(col_id), row_idx, missing=True)
            if not mres.get("ok"):
                errors.append(f"Missing failed for {act['columnKey']}: {mres.get('error')}")
                continue
        else:
            if act["clearMissingFirst"]:
                ops.set_cell_missing(cdp, str(col_id), row_idx, missing=False)
            wres = ops.write_grade_to_cell(cdp, str(col_id), row_idx, act["targetScore"])
            if not wres.get("ok"):
                errors.append(f"Write failed for {act['columnKey']}: {wres.get('error')}")
                continue

        cell_rec = ledger["cells"][f"{sec}/{act['columnKey']}/{act['username']}"]
        cell_rec["syncedScore"] = act["targetScore"]
        cell_rec["syncedMissing"] = act["targetMissing"]
        pushed += 1

    return {"ok": not errors, "pushed": pushed, "created": len(created_ids), "errors": errors, "timestamp": now_ny_iso()}


def makeup_preflight(sections, *, ledger: dict, snapshot_path: Optional[str] = None,
                     inventory_path: Optional[str] = None, check_urls: bool = False,
                     fetch=None, now=None) -> dict:
    """Run the read-only make-up links lint for `sections`. Never raises.

    Returns {available, ok, counts, byCheck, blockingSections, blockingTitles, error?}.
    available=False means the lint could not read its inputs (no inventory yet, bad picks file).
    """
    import makeup_links_lint as mll
    try:
        snap = snapshot_path or mll.latest_file(os.path.join(REPO_ROOT, "roster-local", "gradebook", "snapshot-ALL-*.json"))
        if snap and not os.path.exists(snap):
            snap = None  # no snapshot yet: skip the snapshot cross-check (L10/L11-from-snapshot) only
        rep = mll.run_lint(inventory_path=inventory_path, ledger=ledger, snapshot_path=snap,
                           sections=tuple(sections), check_urls=check_urls, fetch=fetch, now=now)
    except Exception as e:  # noqa: BLE001 - any failure to lint is "unavailable", reported, never a crash
        return {"available": False, "ok": False, "error": "makeup_lint_unavailable",
                "detail": f"{type(e).__name__}: {e}"[:300]}
    titles = {}
    for f in rep["findings"]:
        if f["severity"] == "HIGH":
            for sec in sections:
                if f["section"] in (sec, "ALL"):
                    titles.setdefault(sec, [])
                    label = f"{f['check']} {f['title']}"
                    if label not in titles[sec]:
                        titles[sec].append(label)
    return {"available": True, "ok": rep["ok"], "counts": rep["counts"], "byCheck": rep["byCheck"],
            "blockingSections": [s for s in rep["blockingSections"] if s in sections],
            "blockingTitles": titles, "capturedAt": rep.get("capturedAt"), "urlsChecked": rep["urlsChecked"]}


def apply_gates(sections, *, rules: dict, lint: dict, now_ny, skip_makeup_lint: bool = False,
                allow_during_class: bool = False) -> dict:
    """Decide what an --apply may do. Pure (no I/O) so it is unit-tested.

    Returns {refuseAll: error|None, exit: int|None, blocked: {sec: error}}.
    - rule apply-window: no applies while a C, D or G block is in session (weekly bell table).
    - make-up lint hard gate (Robert 2026-12-05): any HIGH finding for a section (or for ALL)
      refuses that section; a lint that cannot run refuses everything (fail closed).
    """
    in_class = gr.blocks_now(rules, now_ny)
    if in_class and not allow_during_class:
        return {"refuseAll": "class_block_in_progress", "exit": EXIT_CLASS_BLOCK, "blocked": {}, "classBlocks": in_class}
    if skip_makeup_lint:
        return {"refuseAll": None, "exit": None, "blocked": {}, "classBlocks": in_class}
    if not lint.get("available"):
        return {"refuseAll": "makeup_lint_unavailable", "exit": EXIT_MAKEUP_LINT_BLOCKED, "blocked": {}, "classBlocks": in_class}
    blocked = {sec: "makeup_lint_blocked" for sec in sections if sec in (lint.get("blockingSections") or [])}
    return {"refuseAll": None, "exit": EXIT_MAKEUP_LINT_BLOCKED if blocked else None, "blocked": blocked, "classBlocks": in_class}


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="Push or rehydrate A2 local ledger to Schoology.")
    p.add_argument("--section", default="C", help="C, D, G, or ALL")
    p.add_argument("--ledger", default=DEFAULT_LEDGER_PATH)
    p.add_argument("--uid-map", default=None, help="JSON {username: schoologyUid}")
    p.add_argument("--dry-run", action="store_true", help="Default mode: print plan without touching Schoology.")
    p.add_argument("--apply", action="store_true", help="Actually execute CDP writes against Schoology.")
    p.add_argument("--snapshot", default=None, help="Read live Schoology gradebook and save snapshot JSON.")
    p.add_argument("--rehydrate", action="store_true", help="Compare against live snapshot and rehydrate all differing cells.")
    p.add_argument("--force-lower", action="store_true", help="Allow lowering an existing Schoology score.")
    p.add_argument("--discover-dom", action="store_true", help="Read-only DOM selector check on live Edge.")
    p.add_argument("--from-snapshot", default=None,
                   help="Load a previously written snapshot JSON for planning (no Edge). ALL or single-section.")
    p.add_argument("--raises-only", action="store_true",
                   help="Refuse unless the live (or --from-snapshot) plan is raises-only; apply only those cells.")
    p.add_argument("--makeup-inventory", default=None,
                   help="Inventory JSON for the make-up lint (default: latest roster-local/gradebook/lint/inventory-*.json).")
    p.add_argument("--makeup-lint-no-urls", action="store_true",
                   help="Skip the IXL URL reachability check (L5) in the --apply preflight (offline only).")
    p.add_argument("--skip-makeup-lint", action="store_true",
                   help="OVERRIDE: apply even when the make-up lint fails or cannot run. Only with Robert's "
                        "explicit OK for this run; the output records makeupLintSkipped=true.")
    p.add_argument("--allow-during-class", action="store_true",
                   help="OVERRIDE: apply while a C, D or G block is in session (rule apply-window). "
                        "Only with Robert's explicit OK.")
    args = p.parse_args(argv)

    sections = ["C", "D", "G"] if str(args.section).upper() == "ALL" else [normalize_section(args.section)]
    uid_map = json.load(open(args.uid_map, encoding="utf-8")) if args.uid_map and os.path.exists(args.uid_map) else {}

    if args.discover_dom:
        cdp = ops.connect()
        for sec in sections:
            print(json.dumps(ops.discover_dom_selectors(cdp, SECTION_TO_COURSE_ID[sec]), indent=2))
        return 0

    if args.snapshot:
        cdp = ops.connect()
        out = {sec: ops.snapshot_gradebook(cdp, SECTION_TO_COURSE_ID[sec]) for sec in sections}
        os.makedirs(os.path.dirname(os.path.abspath(args.snapshot)), exist_ok=True)
        with open(args.snapshot, "w", encoding="utf-8") as f:
            json.dump(out, f, indent=2)
        print(json.dumps({"ok": True, "snapshot": args.snapshot, "sections": sections}))
        return 0

    if not os.path.exists(args.ledger):
        print(json.dumps({"ok": False, "error": f"Ledger not found: {args.ledger}"}))
        return 2

    with open(args.ledger, "r", encoding="utf-8") as f:
        ledger = json.load(f)

    from_snap_path = args.from_snapshot

    def _snap_for(sec: str, cdp=None):
        if from_snap_path:
            return load_section_snapshot(from_snap_path, sec)
        if cdp is not None:
            return ops.snapshot_gradebook(cdp, SECTION_TO_COURSE_ID[sec])
        return None

    lint_snapshot = from_snap_path

    if not args.apply:
        # Dry runs always report the make-up lint (no URL checks, never blocks).
        lint = makeup_preflight(sections, ledger=ledger, snapshot_path=lint_snapshot,
                                inventory_path=args.makeup_inventory, check_urls=False)
        summary = {}
        cdp = None
        # raises-only dry-run needs a live plan (snapshot file or Edge)
        if args.raises_only and not from_snap_path:
            cdp = ops.connect()
        refused = False
        for sec in sections:
            live_snapshot = _snap_for(sec, cdp)
            plan = plan_ledger_push(
                ledger, sec, live_snapshot=live_snapshot, uid_map=uid_map,
                force_lower=False if args.raises_only else args.force_lower,
                rehydrate=False if args.raises_only else args.rehydrate,
            )
            validation = validate_raises_only(plan) if args.raises_only else None
            if validation and not validation["ok"]:
                refused = True
            summary[sec] = plan_summary(plan, validation)
        mode = "raises-only-dry-run" if args.raises_only else "dry-run"
        out = {"mode": mode, "sections": summary, "makeupLint": lint}
        if args.raises_only:
            out["ok"] = not refused
            if refused:
                out["error"] = "raises_only_refused"
        print(json.dumps(out, indent=2))
        return 0 if not refused else 2

    if args.force_lower and args.raises_only:
        print(json.dumps({"ok": False, "error": "raises_only_forbids_force_lower"}))
        return 2

    rules = gr.load_rules()
    lint = makeup_preflight(sections, ledger=ledger, snapshot_path=lint_snapshot,
                            inventory_path=args.makeup_inventory, check_urls=not args.makeup_lint_no_urls)
    gates = apply_gates(sections, rules=rules, lint=lint, now_ny=gr.now_new_york(),
                        skip_makeup_lint=args.skip_makeup_lint, allow_during_class=args.allow_during_class)
    if gates["refuseAll"]:
        print(json.dumps({"ok": False, "mode": "apply", "error": gates["refuseAll"],
                          "classBlocks": gates.get("classBlocks"), "makeupLint": lint}, indent=2))
        return gates["exit"]

    runnable = [sec for sec in sections if sec not in gates["blocked"]]
    cdp = ops.connect() if runnable else None
    results = {}
    refused = False
    for sec in sections:
        if sec in gates["blocked"]:
            results[sec] = {"ok": False, "error": gates["blocked"][sec], "pushed": 0, "created": 0,
                            "blockingTitles": lint.get("blockingTitles", {}).get(sec, [])}
            continue
        live_snapshot = _snap_for(sec, cdp)
        plan = plan_ledger_push(
            ledger, sec, live_snapshot=live_snapshot, uid_map=uid_map,
            force_lower=False if args.raises_only else args.force_lower,
            rehydrate=False if args.raises_only else args.rehydrate,
        )
        if args.raises_only:
            validation = validate_raises_only(plan)
            if not validation["ok"]:
                refused = True
                results[sec] = {"ok": False, "error": "raises_only_refused", "raisesOnly": validation,
                                "pushed": 0, "created": 0}
                continue
        results[sec] = apply_ledger_push(
            cdp, ledger, sec, uid_map=uid_map,
            force_lower=False if args.raises_only else args.force_lower,
            rehydrate=False if args.raises_only else args.rehydrate,
            live_snapshot=live_snapshot,
        )
    if any(sec in results and results[sec].get("error") not in ("makeup_lint_blocked", "raises_only_refused")
           for sec in runnable):
        with open(args.ledger, "w", encoding="utf-8") as f:
            json.dump(ledger, f, indent=2)
    lint_out = dict(lint, makeupLintSkipped=bool(args.skip_makeup_lint))
    if args.raises_only:
        print(json.dumps({"mode": "apply-raises-only", "ok": not refused and not gates["blocked"] and all(r.get("ok") for r in results.values()),
                          "results": {s: {k: v for k, v in r.items() if k != "errors"} | {"errorsCount": len(r.get("errors") or [])}
                                      for s, r in results.items()},
                          "makeupLint": lint_out}, indent=2))
    else:
        # Keep legacy apply stdout, but Gradebook/live-ops must redact before returning it.
        print(json.dumps({"mode": "apply", "results": results, "makeupLint": lint_out}, indent=2))
    if gates["blocked"]:
        return EXIT_MAKEUP_LINT_BLOCKED
    if refused:
        return 2
    return 0 if all(r.get("ok") for r in results.values()) else 1


if __name__ == "__main__":
    raise SystemExit(main())
