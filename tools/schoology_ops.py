"""schoology_ops.py -- importable live-ops layer for Schoology grade sync.

Extracted from tools/schoology-sync.py (P1b verified, 2026-05-29) so that
higher-level batch-sync code (P2+) can import these without re-implementing
the proven CDP mechanics.

All functions take an EdgeCDP instance as their first argument and perform
I/O against the live page. None of them navigate unless documented.

ASCII only. LF line endings.
"""
from __future__ import annotations

import json
import math
import os
import re
import time
from typing import Optional

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))

# Insert the cdp dir so `from edge import EdgeCDP` resolves the same way
# schoology-sync.py does (tools/cdp/edge.py).
import sys
sys.path.insert(0, os.path.join(SCRIPT_DIR, "cdp"))
from edge import EdgeCDP, DEFAULT_PORT  # type: ignore

SCHOOLOGY_BASE = "https://lynnschools.schoology.com"
HELPERS_PATH   = os.path.join(SCRIPT_DIR, "schoology-dom-helpers.js")


def connect(reuse: bool = True, port: int = DEFAULT_PORT) -> EdgeCDP:
    """Launch/attach the Edge CDP rig for Schoology and return the client.

    reuse=True attaches to an already-running debug session if present (keeps
    the warm Schoology cookie); otherwise it launches Edge. Mirrors how
    schoology-sync.py boots the rig, so P2 orchestration shares one entry point.
    """
    cdp = EdgeCDP(port=port)
    cdp.launch(SCHOOLOGY_BASE, reuse=reuse)
    return cdp


def navigate(cdp, url: str, wait_ms: int = 3500) -> None:
    """Navigate the attached page to `url` and wait for load (thin wrapper)."""
    cdp.attach_url(url, wait_ms=wait_ms)


# --------------------------------------------------------------------------- #
# URLs                                                                         #
# --------------------------------------------------------------------------- #

def gradebook_url(course_id: str) -> str:
    """Return the gradebook URL for a Schoology course id."""
    return f"{SCHOOLOGY_BASE}/course/{course_id}/grades"


def add_assignment_url(course_id: str, is_test: bool = False) -> str:
    """Return the Add Assignment popup form URL for a course.

    is_test=True uses the add_assessment variant (Test/Quiz form); both
    forms share the same field schema (Q4 in P0 discovery).
    """
    suffix = "add_assessment" if is_test else "add"
    return f"{SCHOOLOGY_BASE}/course/{course_id}/materials/assignments/{suffix}?is_popup=1"


# --------------------------------------------------------------------------- #
# Helper injection                                                             #
# --------------------------------------------------------------------------- #

def inject_helpers(cdp: EdgeCDP) -> None:
    """Eval tools/schoology-dom-helpers.js in the live page.

    Attaches window.SchoologyDomHelpers. Safe to call multiple times --
    the IIFE overwrites the existing binding.
    """
    with open(HELPERS_PATH, "r", encoding="utf-8") as f:
        src = f.read()
    cdp.eval_js(src)


def helper_call(cdp: EdgeCDP, expression: str):
    """Eval JSON.stringify(<expression>) and JSON-decode the result.

    Returns a plain Python object. Returns None if the page returns
    undefined or the JSON is empty.
    """
    wrapped = f"JSON.stringify({expression})"
    raw = cdp.eval_js(wrapped)
    if raw is None:
        return None
    return json.loads(raw)


# --------------------------------------------------------------------------- #
# Login                                                                        #
# --------------------------------------------------------------------------- #

def detect_login_state(cdp: EdgeCDP) -> str:
    """Return 'authenticated' | 'login_required' | 'unknown'.

    Requires helpers already injected (call inject_helpers first).
    """
    state = helper_call(cdp, "window.SchoologyDomHelpers.detectLoginState(document)")
    return state or "unknown"


# --------------------------------------------------------------------------- #
# Gradebook readers                                                            #
# --------------------------------------------------------------------------- #

def list_students(cdp: EdgeCDP) -> list:
    """Return [{studentId, rowIndex, name}] from the live gradebook.

    Requires helpers already injected and the gradebook page loaded.
    """
    return helper_call(cdp, "window.SchoologyDomHelpers.listStudents(document)") or []


def list_assignments(cdp: EdgeCDP) -> list:
    """Return [{columnKey, isAggregate}] from the live gradebook.

    Filters out AngularJS placeholder columns (grader-grid-cell-type-none).
    Requires helpers already injected and the gradebook page loaded.
    """
    return helper_call(cdp, "window.SchoologyDomHelpers.listAssignments(document)") or []


def find_cell_selector(cdp: EdgeCDP, column_key: str, row_index: int) -> Optional[str]:
    """Return the CSS selector for a specific grade cell, or None.

    The selector is '#grader-grid-cell-<col>-<row>' -- stable, id-based.
    Requires helpers already injected.
    """
    expr = (
        f"window.SchoologyDomHelpers.findCellSelector("
        f"{{ columnKey: {json.dumps(column_key)}, rowIndex: {int(row_index)} }})"
    )
    return helper_call(cdp, expr)


# --------------------------------------------------------------------------- #
# Grade write                                                                  #
# --------------------------------------------------------------------------- #

def read_grade_from_cell(cdp: EdgeCDP, column_key: str, row_index: int) -> float | None:
    """Read the persistent grade input without focus, typing, or navigation."""
    selector = find_cell_selector(cdp, column_key, row_index)
    if not selector:
        return None
    input_selector = selector + " input.grader-edit-input"
    raw = cdp.eval_js(
        f"document.querySelector({json.dumps(input_selector)})?.value ?? null"
    )
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return None
    return value if math.isfinite(value) else None


def write_grade_to_cell(
    cdp: EdgeCDP,
    column_key: str,
    row_index: int,
    value: float,
) -> dict:
    """Write a grade into one gradebook cell.  P1b-VERIFIED mechanism.

    The grade cell (#grader-grid-cell-<col>-<row>) holds a PERSISTENT
    <input class="grade grader-edit-input"> (always in DOM, no ng-model).
    Schoology saves ONLY on a real keystroke sequence committed with Enter.
    Synthetic value setters, insertText, and blur all fail to persist.

    Steps:
      1. Resolve the cell selector via find_cell_selector.
      2. Verify the input exists in the DOM.
      3. Focus via JS .focus() with a retry loop that also tries a
         trusted coordinate-click on the input rect center (Angular init
         is flaky). Up to 6 attempts, re-querying the input each time.
      4. Backspace-clear the existing value.
      5. Type each char via Input.dispatchKeyEvent (keyDown/keyUp with
         text) -- Angular's save handler requires real keystrokes.
      6. Commit with a real Enter key event.

    Returns {'ok': bool, 'typed': <input value after typing>, 'focused': bool}.

    This function is a byte-for-byte extraction of the working p1_write()
    body in schoology-sync.py -- do not change the mechanism without
    updating the P1b record in SCHOOLOGY_SYNC_V1_BUILD.md.
    """
    selector = find_cell_selector(cdp, column_key, row_index)
    if not selector:
        return {"ok": False, "typed": None, "focused": False}

    input_sel = selector + " input.grader-edit-input"
    if not cdp.eval_js(f"!!document.querySelector({json.dumps(input_sel)})"):
        return {"ok": False, "typed": None, "focused": False}

    def _focused() -> bool:
        return bool(cdp.eval_js(
            f"document.activeElement===document.querySelector({json.dumps(input_sel)})"
        ))

    # 2026-09-09 (first live daily run): Chromium DROPS Input.dispatchKeyEvent on a page whose
    # visibilityState is 'hidden' -- the scheduled task launches the rig Edge behind other
    # windows, so every keystroke was silently lost (focus + Enter "succeeded", nothing typed,
    # nothing saved). Bring the page to front and emulate focus first; both are idempotent.
    try:
        cdp.send("Page.bringToFront", {})
        cdp.send("Emulation.setFocusEmulationEnabled", {"enabled": True})
    except Exception:  # noqa: BLE001 -- best effort; the verification below is the real gate
        pass

    # Focus the input. Angular's first-render timing is flaky, so retry a few
    # times, trying BOTH JS .focus() and a trusted coordinate-click, re-querying
    # the input fresh each attempt (the grid can re-render between CDP calls).
    focused = False
    for _ in range(6):
        cdp.eval_js(
            f"(function(){{var a=document.querySelector({json.dumps(input_sel)});"
            "if(a){a.scrollIntoView({block:'center',inline:'center'});a.focus();}})()"
        )
        time.sleep(0.35)
        if _focused():
            focused = True
            break
        rect = cdp.eval_js(
            f"(function(){{var a=document.querySelector({json.dumps(input_sel)});if(!a)return null;"
            "var r=a.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};}})()"
        )
        if rect:
            cdp.click(int(rect["x"]), int(rect["y"]))
            time.sleep(0.45)
            if _focused():
                focused = True
                break

    if not focused:
        return {"ok": False, "typed": None, "focused": False}

    def _key(vk: int, key: str, code: str, text: Optional[str] = None) -> None:
        down = {"type": "keyDown", "key": key, "code": code,
                "windowsVirtualKeyCode": vk, "nativeVirtualKeyCode": vk}
        if text is not None:
            down["text"] = text
            down["unmodifiedText"] = text
        cdp.send("Input.dispatchKeyEvent", down)
        cdp.send("Input.dispatchKeyEvent", {
            "type": "keyUp", "key": key, "code": code,
            "windowsVirtualKeyCode": vk, "nativeVirtualKeyCode": vk,
        })

    # Clear any existing value first so a re-sync overwrites cleanly.
    existing = cdp.eval_js(
        f"(function(){{var a=document.querySelector({json.dumps(input_sel)});return a?a.value:'';}})()"
    ) or ""
    for _ in range(len(str(existing)) + 1):
        _key(8, "Backspace", "Backspace")

    # Format the value: drop trailing ".0" so a whole number types as "95".
    val_str = str(int(value)) if float(value).is_integer() else str(value)

    # Type each character via a real key event so Angular's save handler fires.
    code_for = {
        "0": "Digit0", "1": "Digit1", "2": "Digit2", "3": "Digit3", "4": "Digit4",
        "5": "Digit5", "6": "Digit6", "7": "Digit7", "8": "Digit8", "9": "Digit9",
        ".": "Period", "-": "Minus",
    }
    vk_for = {
        "0": 48, "1": 49, "2": 50, "3": 51, "4": 52, "5": 53, "6": 54, "7": 55,
        "8": 56, "9": 57, ".": 190, "-": 189,
    }
    for ch in val_str:
        _key(vk_for.get(ch, 0), ch, code_for.get(ch, ""), text=ch)
    time.sleep(0.3)

    typed = cdp.eval_js(
        f"(function(){{var a=document.querySelector({json.dumps(input_sel)});return a?a.value:null;}})()"
    )

    # Commit with a real Enter key event (triggers Schoology's save).
    _key(13, "Enter", "Enter", text="\r")
    time.sleep(2.0)

    # VERIFY the save instead of trusting the keystrokes: the cell's aria-label carries the
    # persisted grade ('<student>, <title>, <grade> out of <pts>'); the input value is the
    # fallback for cells without that phrasing (overrides). Poll briefly -- the save is async.
    persisted = False
    for _ in range(6):
        state = cdp.eval_js(
            f"(function(){{var c=document.querySelector({json.dumps(selector)});var a=c?c.querySelector('input'):null;"
            f"return {{aria:c?c.getAttribute('aria-label'):null,val:a?a.value:null}};}})()"
        ) or {}
        aria = str(state.get("aria") or "")
        val = str(state.get("val") or "").strip()
        if f", {val_str} out of" in aria or (val and _same_number(val, val_str)):
            persisted = True
            break
        time.sleep(0.5)

    return {"ok": persisted, "typed": typed, "focused": True,
            **({} if persisted else {"error": f"grade {val_str} did not persist (typed={typed!r})"})}


def _same_number(a: str, b: str) -> bool:
    try:
        return abs(float(a) - float(b)) < 0.05
    except ValueError:
        return a == b


def write_override(cdp: EdgeCDP, row_index: int, value: float, *, gp: bool = True) -> dict:
    """Write the computed quarter grade into the gradebook OVERRIDE column (v3.3).

    The override cell holds the SAME persistent <input class="grade
    grader-edit-input"> as a normal grade cell -- verified live 2026-05-30:
    #grader-grid-cell-gp_override-<row> (and overall_override-<row>), type=text,
    not read-only -- so this reuses the P1b-verified write_grade_to_cell
    mechanism unchanged (focus + Backspace-clear + real key events + Enter).

    gp=True  -> gp_override: the grading-PERIOD (quarter) override. This is the
                official grade that flows to PowerSchool SIS -- the v3 delivery
                target (the computed quarter_grade(pc, work) per student, MP).
    gp=False -> overall_override: the year/overall column.

    Returns write_grade_to_cell's {'ok', 'typed', 'focused'}.

    NOT yet live-smoke-tested (the mechanism is identical to the verified grade
    write, and a test override on a student is not cleanly revertible via this
    path); do a single-shot live verify when there is a real value to write.
    """
    column_key = "gp_override" if gp else "overall_override"
    return write_grade_to_cell(cdp, column_key, row_index, value)


# --------------------------------------------------------------------------- #
# Assignment lookup                                                            #
# --------------------------------------------------------------------------- #

def find_assignment_id_by_title(cdp: EdgeCDP, title: str) -> Optional[str]:
    """Scan gradebook column headers for an assignment whose title matches.

    Returns the data-x columnKey string, or None if not found.
    Requires the gradebook page to be loaded and helpers injected.

    Used as a lookup-by-title pre-flight for P2 auto-create to avoid
    creating duplicate assignments (P1b gotcha: 3 duplicate Sync Test 1
    columns appeared when the Add Assignment form was resubmitted).
    """
    # Robust mapping (P2b RE, 2026-05-29): the row-0 grade cells carry
    #   aria-label="<student>, <assignment title>[, <grade> out of <pts> points]"
    # so we scan [role=gridcell][data-y="0"] and match the ", <title>" segment.
    # A header-title scan fails -- the title elements are ng-binding spans NOT
    # inside a [data-x] ancestor, and [role=columnheader] textContent carries
    # menu cruft.
    found = cdp.eval_js(
        "(function(){"
        "var title = " + json.dumps(title) + ";"
        "var needle = ', ' + title;"
        "var cells = document.querySelectorAll('[role=\"gridcell\"][data-y=\"0\"]');"
        "for (var i = 0; i < cells.length; i++) {"
        "  var al = cells[i].getAttribute('aria-label') || '';"
        "  var idx = al.indexOf(needle);"
        "  if (idx >= 0) {"
        "    var after = al.substring(idx + needle.length);"
        "    if (after === '' || after.charAt(0) === ',') {"
        "      return cells[i].getAttribute('data-x');"
        "    }"
        "  }"
        "}"
        "return null;"
        "})()"
    )
    return found or None


# --------------------------------------------------------------------------- #
# Add Assignment form                                                          #
# --------------------------------------------------------------------------- #

def _wait_for_select_options(cdp: EdgeCDP, wanted: dict, timeout_s: float = 10.0) -> bool:
    """Poll until every select[name] in `wanted` has an <option> whose value matches."""
    checks = " && ".join(
        "(function(){var el=document.querySelector('select[name=\"%s\"]');"
        "return !!el && [].some.call(el.options,function(o){return o.value===%s;});})()"
        % (name, json.dumps(str(value)))
        for name, value in wanted.items()
    )
    deadline = time.time() + timeout_s
    while True:
        if cdp.eval_js("(" + checks + ")"):
            return True
        if time.time() >= deadline:
            return False
        time.sleep(0.25)


def _form_mismatch(cdp: EdgeCDP, expected: dict) -> Optional[str]:
    """Return 'selector=got (wanted x)' for the first field whose live value differs, else None."""
    for selector, value in expected.items():
        got = cdp.eval_js(
            "(function(){var el=document.querySelector(%s);return el ? String(el.value) : null;})()"
            % json.dumps(selector)
        )
        if got != str(value):
            return "%s=%r (wanted %r)" % (selector, got, str(value))
    return None


def add_assignment(
    cdp: EdgeCDP,
    course_id: str,
    *,
    title: str,
    points: int = 100,
    category_id: str,
    grading_period_id: str,
    due_date: Optional[str] = None,
    description: Optional[str] = None,
    publish_scores: bool = True,
    sync_to_sis: bool = True,
) -> dict:
    """Navigate to the Add Assignment form and submit it.

    Fills form id s-grade-item-add-form per the P0 Q4 schema:
      - title (text, required)
      - max_points (default 100)
      - grading_category_id (select-one)
      - grading_period_id (select-one)
      - due_date[date] (optional, YYYY-MM-DD)
      - publish_scores (checkbox, checked when publish_scores=True)
      - sync_to_sis_wrapper[sync_to_sis_option] (checkbox, checked when sync_to_sis=True)

    Sets <select>/<input> values via JS + dispatches change/input events,
    then submits by clicking input#edit-submit (op=Create).

    Returns {'ok': bool, 'assignment_id': str|None, 'error': str|None}.
    assignment_id is captured from the post-submit URL or DOM if possible;
    if not capturable, returns None with ok=True (caller falls back to
    find_assignment_id_by_title).

    s121 teacher decision: sync_to_sis ALWAYS True, publish_scores ALWAYS True.
    """
    cdp.attach_url(add_assignment_url(course_id), wait_ms=3000)

    # Verify the form is present.
    form_present = cdp.eval_js("!!document.querySelector('form#s-grade-item-add-form')")
    if not form_present:
        return {"ok": False, "assignment_id": None, "error": "Add Assignment form not found"}

    # Wait for the category/period <select>s to carry the options we are about to pick.
    # A cold form can render before its dropdown options are available.
    # Setting select.value with no matching option leaves it blank and the submit never
    # completes, so poll for the options (~10 s) instead of filling a half-rendered form.
    ready = _wait_for_select_options(cdp, {
        "grading_category_id": str(category_id),
        "grading_period_id": str(grading_period_id),
    })
    if not ready:
        return {"ok": False, "assignment_id": None,
                "error": "Add Assignment form did not load its category/period options"}

    def _set_input(name: str, val: str) -> None:
        js = (
            "(function(){"
            f"  var el = document.querySelector('input[name=\"{name}\"], textarea[name=\"{name}\"]');"
            "  if (!el) return;"
            f"  el.value = {json.dumps(val)};"
            "  el.dispatchEvent(new Event('input',  {bubbles:true}));"
            "  el.dispatchEvent(new Event('change', {bubbles:true}));"
            "})()"
        )
        cdp.eval_js(js)

    def _set_select(name: str, val: str) -> None:
        js = (
            "(function(){"
            f"  var el = document.querySelector('select[name=\"{name}\"]');"
            "  if (!el) return;"
            f"  el.value = {json.dumps(val)};"
            "  el.dispatchEvent(new Event('change', {bubbles:true}));"
            "})()"
        )
        cdp.eval_js(js)

    def _set_checkbox(name: str, checked: bool) -> None:
        js = (
            "(function(){"
            f"  var el = document.querySelector('input[name=\"{name}\"]');"
            "  if (!el) return;"
            f"  el.checked = {json.dumps(checked)};"
            "  el.dispatchEvent(new Event('change', {bubbles:true}));"
            "})()"
        )
        cdp.eval_js(js)

    _set_input("title", title)
    _set_input("max_points", str(points))
    _set_select("grading_category_id", category_id)
    _set_select("grading_period_id", grading_period_id)
    if description is not None:
        _set_input("description", description)
        cdp.eval_js(
            "(function(){"
            "  if (window.tinyMCE && typeof window.tinyMCE.get === 'function') {"
            "    var ed = window.tinyMCE.get('edit-description');"
            f"    if (ed) {{ ed.setContent({json.dumps(description)}); if (ed.save) ed.save(); }}"
            "    if (window.tinyMCE.triggerSave) window.tinyMCE.triggerSave();"
            "  }"
            "})()"
        )
    if due_date:
        # Schoology's datepicker expects m/dd/y (e.g. 5/15/26), NOT ISO --
        # submitting an ISO YYYY-MM-DD value yields "Field Due date is invalid".
        due_fmt = due_date
        try:
            y, mo, d = due_date.split("-")
            due_fmt = f"{int(mo)}/{d}/{y[2:]}"
        except (ValueError, AttributeError):
            pass
        _set_input("due_date[date]", due_fmt)
        # A date with no time fails validation ("A time is required to enable
        # submissions"), so default to end-of-day.
        _set_input("due_date[time]", "11:59pm")
    _set_checkbox("publish_scores", publish_scores)
    _set_checkbox("sync_to_sis_wrapper[sync_to_sis_option]", sync_to_sis)

    time.sleep(0.5)

    # Read the form back before submitting: a silently-rejected select value must be a
    # clear error, not a create that never confirms.
    mismatch = _form_mismatch(cdp, {
        "input[name=\"title\"]": title,
        "select[name=\"grading_category_id\"]": str(category_id),
        "select[name=\"grading_period_id\"]": str(grading_period_id),
    })
    if mismatch:
        return {"ok": False, "assignment_id": None, "error": "Add Assignment form rejected " + mismatch}

    # Submit with a JS click on input#edit-submit (op=Create). Live smoke
    # 2026-05-30: a coordinate-click MISSED -- the long form put the button below
    # the fold and the create never fired -- while a JS .click() fired reliably
    # and includes the button's name/value, so Drupal still gets op=Create. Click
    # ONCE (re-clicking could double-create if the submit is slow); detection of
    # the result is handled below.
    clicked = cdp.eval_js(
        "(function(){var el=document.querySelector('input#edit-submit');"
        "if(!el)return false;el.click();return true;})()"
    )
    if not clicked:
        return {"ok": False, "assignment_id": None, "error": "Submit button not found"}

    # Detection is BEST-EFFORT. A successful submit returns a TRANSIENT JSON blob
    #   {"assignment_nid":"<id>","path":"assignment-creation-complete",...}
    # that the page redirects away from quickly, so it is easy to miss -- and
    # Schoology's gradebook/materials lists are eventually-consistent, so they
    # don't reflect a brand-new create synchronously either. We therefore poll
    # Network response bodies first, then the DOM JSON (and validation errors),
    # but do NOT re-click (re-clicking could double-create). The network
    # fast-path is immune to gradebook DOM lag; live verification is still gated
    # to the single-host Schoology rig. The RELIABILITY mechanism remains the
    # idempotent sync: a re-run reconciles via find_assignment_id_by_title once
    # the column has rendered. So `ok`/`assignment_id` here are a fast-path, not
    # a guarantee.
    import re
    assignment_id = None
    created = False

    # The create POSTs to /course/<id>/materials/assignments/add?is_popup=1, so
    # match THAT url. "assignment-creation-complete" is a token in the JSON
    # response BODY, not the url. Live-verified 2026-05-30: with a reliable
    # submit, this filter matches that one response (out of ~100) and
    # getResponseBody returns the JSON (status 200, assignment_nid present) --
    # the is_popup form yields a normal capturable response, not an evicted
    # navigation, so the fast-path fires. The DOM poll below + find-by-title
    # reconciliation stay as fallback / safety net.
    if hasattr(cdp, "wait_for_response"):
        try:
            captured = cdp.wait_for_response("materials/assignments/add", timeout=8.0)
        except Exception:
            captured = None
        if captured:
            try:
                payload = json.loads(captured.get("body") or "{}")
                nid = payload.get("assignment_nid")
                if nid:
                    assignment_id = str(nid)
                    created = True
            except (TypeError, ValueError):
                pass

    if not created:
        for _ in range(16):  # poll ~5s
            time.sleep(0.3)
            body = cdp.eval_js("(document.body && document.body.textContent) || ''") or ""
            m = re.search(r'"assignment_nid"\s*:\s*"?(\d+)"?', body)
            if m:
                assignment_id = m.group(1)
            if assignment_id or ("assignment-creation-complete" in body):
                created = True
                break
            error_text = cdp.eval_js(
                "(function(){var el=document.querySelector('.messages.error, "
                ".error-messages, .form-item--error-message');"
                "return el ? el.textContent.trim() : null;})()"
            )
            if error_text:
                return {"ok": False, "assignment_id": None, "error": error_text}

    return {"ok": created, "assignment_id": assignment_id,
            "error": None if created else "create not confirmed (best-effort; reconcile via re-sync)"}


def _bring_page_to_front(cdp) -> None:
    """Foreground the page + emulate focus (idempotent, best effort).

    Chromium drops trusted input (coordinate clicks, key events) on a page whose visibilityState is
    'hidden'. The scheduled rig launches Edge behind other windows, so the delete-confirm Delete click
    silently did nothing until the window was brought to the front (found live 2026-12-05 during the
    MP2 grade-only -> assignment conversion). Same remedy as write_grade_to_cell / set_cell_missing.
    """
    try:
        cdp.send("Page.bringToFront", {})
        cdp.send("Emulation.setFocusEmulationEnabled", {"enabled": True})
    except Exception:  # noqa: BLE001 -- best effort; delete verification below is the real gate
        pass


def delete_assignment(cdp: EdgeCDP, nid: str, *, course_id: Optional[str] = None,
                      title: Optional[str] = None) -> dict:
    """Delete an assignment by its node id (P2b RE, 2026-05-30).

    GET /assignment/delete/<nid> renders a Drupal confirm form
    (id s-grade-item-delete-form) with a single "Delete" submit
    (input#edit-submit, op=Delete). Clicking it confirms -- and deletes ALL
    grades for the assignment. Returns {'ok': bool, 'error': str|None}.

    Verification: pass course_id + title to verify against GRADEBOOK TRUTH --
    the column is gone iff find_assignment_id_by_title returns None. The
    confirm-form-on-reload check is a FALSE-NEGATIVE: live smoke 2026-05-30
    showed the "Are you sure" form re-renders/caches even after a successful
    delete (the action URL does NOT redirect), so it is only the fallback when
    course_id/title are absent. The submit is a real COORDINATE click: the Drupal
    delete-confirm form does NOT submit on a JS .click() (verified 2026-05-31) --
    unlike the long add form (which needs JS click to dodge a below-the-fold
    miss), the short delete form needs the trusted gesture. It retries (the
    coordinate click is occasionally flaky), and deleting an already-gone
    assignment is a no-op, so the retry is safe.
    """
    for _ in range(3):
        # Foreground BEFORE navigating (proven order in Gradebook's working a2-convert.py
        # do_delete_nid) and again once the confirm form has loaded.
        _bring_page_to_front(cdp)
        cdp.attach_url(f"{SCHOOLOGY_BASE}/assignment/delete/{nid}", wait_ms=3500)
        if not cdp.eval_js("!!document.querySelector('form#s-grade-item-delete-form')"):
            return {"ok": True, "error": None}  # gone (deleted, or never existed)
        _bring_page_to_front(cdp)
        # Coordinate click (NOT a JS .click()): the Drupal delete-confirm form
        # does not submit on el.click() (verified 2026-05-31), unlike the add
        # form. The button is short / in view, so no below-the-fold miss here.
        cdp.eval_js(
            "(function(){var el=document.querySelector('input#edit-submit');"
            "if(el)el.scrollIntoView({block:'center',inline:'center'});})()"
        )
        time.sleep(0.5)
        rect = cdp.eval_js(
            "(function(){var el=document.querySelector('input#edit-submit');"
            "if(!el)return null;var r=el.getBoundingClientRect();"
            "return {x:r.left+r.width/2,y:r.top+r.height/2};})()"
        )
        if rect:
            # Hover first: without a real mouseMoved over the button the confirm click is dropped
            # (Gradebook's working do_delete_nid does the same, then waits 0.3 s before clicking).
            try:
                cdp.send("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": rect["x"], "y": rect["y"]})
            except Exception:  # noqa: BLE001 -- best effort; verification below is the real gate
                pass
            time.sleep(0.3)
            cdp.click(int(rect["x"]), int(rect["y"]))
            time.sleep(3.0)

    # Final verify. Prefer gradebook truth when we have the course: the column is gone iff its NID
    # no longer appears in a column header (nid is exact -- a same-titled replacement column, as in
    # the grade-only -> assignment conversion, must not read as "still present"). If no nids can be
    # read, fall back to the title (find_assignment_id_by_title). The confirm-form check below is a
    # known false-negative -- see the docstring.
    if course_id and (title or nid):
        for _ in range(3):
            cdp.attach_url(gradebook_url(course_id), wait_ms=4000)
            inject_helpers(cdp)
            live_nids = {str(m.get("nid")) for m in (_read_column_meta(cdp) or {}).values() if m.get("nid")}
            if live_nids:
                if str(nid) not in live_nids:
                    return {"ok": True, "error": None}
            elif not title or find_assignment_id_by_title(cdp, title) is None:
                return {"ok": True, "error": None}
            time.sleep(0.5)
        return {"ok": False, "error": "assignment still present in gradebook after delete retries"}

    cdp.attach_url(f"{SCHOOLOGY_BASE}/assignment/delete/{nid}", wait_ms=2500)
    gone = not cdp.eval_js("!!document.querySelector('form#s-grade-item-delete-form')")
    return {"ok": gone, "error": None if gone else "assignment still present after delete retries"}


# --------------------------------------------------------------------------- #
# Grade setup readers                                                          #
# --------------------------------------------------------------------------- #

def list_categories(cdp: EdgeCDP, course_id: str) -> dict:
    """Navigate to grade setup and return {category_name: category_id}.

    The weight inputs are named categories[<id>][weight]; each category
    row also carries the category name in its title input or row text.
    Returns an empty dict on parse failure.
    """
    cdp.attach_url(f"{SCHOOLOGY_BASE}/course/{course_id}/gradesetup", wait_ms=3000)

    result = cdp.eval_js(
        "(function(){"
        "  var out = {};"
        # Weight inputs: name="categories[<id>][weight]"
        "  var inputs = document.querySelectorAll('input[name*=\"categories[\"]');"
        "  for (var i = 0; i < inputs.length; i++) {"
        "    var inp = inputs[i];"
        "    var m = inp.name.match(/categories\\[(\\d+)\\]/);"
        "    if (!m) continue;"
        "    var id = m[1];"
        # Walk up to the row container and look for the title input or text.
        "    var row = inp.closest('tr, .category-row, li, .form-item');"
        "    if (!row) row = inp.parentElement;"
        "    var nameEl = row.querySelector('input[name*=\"[title]\"], "
        "input[name*=\"[name]\"]');"
        "    var name = nameEl ? nameEl.value.trim() : '';"
        "    if (!name) {"
        "      var spans = row.querySelectorAll('.title, .category-title, td, th');"
        "      for (var j = 0; j < spans.length; j++) {"
        "        var t = spans[j].textContent.trim();"
        "        if (t && t.length < 80) { name = t; break; }"
        "      }"
        "    }"
        "    if (name && id) out[name] = id;"
        "  }"
        "  return out;"
        "})()"
    )
    return result or {}


def list_marking_periods(cdp: EdgeCDP, course_id: str) -> dict:
    """Navigate to the Add Assignment form and read the grading_period_id select.

    Returns { grading_period_id(str): {'start':'YYYY-MM-DD','end':'YYYY-MM-DD'} }.

    First tries to read Drupal.settings grading_period_dates (a JSON map
    { id: {start: ISO8601, end: ISO8601} }). Falls back to parsing the
    select option text (format 'MP N: M/D/YY - M/D/YY').

    The IDs are per-section and differ between Algebra 2 Sec 1 and Sec 2;
    call this once per course_id at the start of a sync run.
    """
    cdp.attach_url(add_assignment_url(course_id), wait_ms=3000)

    # First try Drupal.settings (if the page exposes it).
    drupal_result = cdp.eval_js(
        "(function(){"
        "  try {"
        "    var s = Drupal.settings;"
        "    if (!s) return null;"
        "    var gp = s.grading_period_dates || (s.s_common && s.s_common.grading_period_dates);"
        "    if (!gp) return null;"
        "    var out = {};"
        "    for (var id in gp) {"
        "      var e = gp[id];"
        "      if (!e) continue;"
        "      var start = e.start || e.start_date || '';"
        "      var end   = e.end   || e.end_date   || '';"
        "      if (start && end) {"
        "        out[String(id)] = {"
        "          start: start.substring(0, 10),"
        "          end:   end.substring(0, 10)"
        "        };"
        "      }"
        "    }"
        "    return Object.keys(out).length ? out : null;"
        "  } catch(_) { return null; }"
        "})()"
    )
    if drupal_result:
        return drupal_result

    # Fallback: parse the <select name="grading_period_id"> options.
    # Option text format: "MP N: M/D/YY - M/D/YY"
    select_result = cdp.eval_js(
        "(function(){"
        "  var sel = document.querySelector('select[name=\"grading_period_id\"]');"
        "  if (!sel) return null;"
        "  var out = {};"
        "  var opts = sel.querySelectorAll('option');"
        "  for (var i = 0; i < opts.length; i++) {"
        "    var val = opts[i].value;"
        "    if (!val) continue;"
        "    var text = opts[i].textContent || '';"
        "    var m = text.match(/(\\d+)\\/(\\d+)\\/(\\d{2,4})\\s*-\\s*(\\d+)\\/(\\d+)\\/(\\d{2,4})/);"
        "    if (!m) continue;"
        "    function twoDigitYear(y) { return y < 100 ? 2000 + y : y; }"
        "    function pad(n) { return String(n).padStart(2,'0'); }"
        "    var sy = twoDigitYear(parseInt(m[3],10));"
        "    var ey = twoDigitYear(parseInt(m[6],10));"
        "    var start = sy+'-'+pad(m[1])+'-'+pad(m[2]);"
        "    var end   = ey+'-'+pad(m[4])+'-'+pad(m[5]);"
        "    out[String(val)] = {start: start, end: end};"
        "  }"
        "  return Object.keys(out).length ? out : null;"
        "})()"
    )
    return select_result or {}

# --------------------------------------------------------------------------- #
# Materials folders (2026-09-16: every synced assignment lives in "Assignments")
# --------------------------------------------------------------------------- #

ASSIGNMENTS_FOLDER_TITLE = "Assignments"

# One row per material at one folder level. Assignment rows carry a Move link
# /materials/move/<nid>; folder rows carry /materials/folder/<nid>/move. Titles come
# from the item's own link, skipping Schoology's "Next"/"Prev" item-to-item links
# (which point at neighbouring materials and would otherwise be read as titles).
_LIST_MATERIALS_JS = r"""(function(){
  var out = [], seen = {};
  function title(sel) {
    var best = '';
    document.querySelectorAll(sel).forEach(function (a) {
      var t = (a.textContent || '').replace(/\s+/g, ' ').trim().replace(/^Folder\./, '');
      if (!t || /^(Next|Prev)$/.test(t)) return;
      if (t.length > best.length) best = t;
    });
    return best;
  }
  document.querySelectorAll('a.move-material').forEach(function (a) {
    var m = (a.getAttribute('href') || '').match(/materials\/move\/(\d+)/);
    if (!m || seen[m[1]]) return;
    seen[m[1]] = 1;
    // The item's own link ends in /assignment/<nid>; action-menu links (…/library_save) do not.
    var isAssignment = !!document.querySelector('a[href$="/assignment/' + m[1] + '"]');
    out.push({ nid: m[1], kind: isAssignment ? 'assignment' : 'other',
               title: isAssignment ? title('a[href$="/assignment/' + m[1] + '"]') : '' });
  });
  document.querySelectorAll('a[href*="/materials/folder/"][href$="/move"]').forEach(function (a) {
    var m = (a.getAttribute('href') || '').match(/materials\/folder\/(\d+)\/move/);
    if (!m || seen[m[1]]) return;
    seen[m[1]] = 1;
    out.push({ nid: m[1], kind: 'folder', title: title('a[href*="/materials?f=' + m[1] + '"]') });
  });
  return out;
})()"""


def materials_url(course_id: str, folder_id: str | None = None) -> str:
    url = f"{SCHOOLOGY_BASE}/course/{course_id}/materials"
    return url + (f"?f={folder_id}" if folder_id else "")


def list_materials(cdp: EdgeCDP, course_id: str, folder_id: str | None = None) -> list:
    """Return [{nid, title, kind}] ('assignment' | 'folder' | 'other') at one materials level."""
    cdp.attach_url(materials_url(course_id, folder_id), wait_ms=3000)
    return cdp.eval_js(_LIST_MATERIALS_JS) or []


def find_folder_id(cdp: EdgeCDP, course_id: str, title: str = ASSIGNMENTS_FOLDER_TITLE) -> Optional[str]:
    for item in list_materials(cdp, course_id):
        if item.get("kind") == "folder" and item.get("title") == title:
            return item["nid"]
    return None


def create_folder(cdp: EdgeCDP, course_id: str, title: str = ASSIGNMENTS_FOLDER_TITLE) -> Optional[str]:
    """Create a published top-level materials folder; return its nid (via a re-list) or None."""
    cdp.attach_url(f"{SCHOOLOGY_BASE}/course/{course_id}/materials/folder/create", wait_ms=3000)
    present = cdp.eval_js("!!document.querySelector('form#s-course-materials-folder-create-form')")
    if not present:
        return None
    cdp.eval_js(
        "(function(){var el=document.querySelector('form#s-course-materials-folder-create-form input[name=\"title\"]');"
        "if(!el)return;el.value=" + json.dumps(title) + ";"
        "el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));})()"
    )
    time.sleep(0.3)
    cdp.eval_js("(function(){var el=document.querySelector('form#s-course-materials-folder-create-form input[type=submit]');if(el)el.click();})()")
    time.sleep(3)
    return find_folder_id(cdp, course_id, title)


def move_material(cdp: EdgeCDP, course_id: str, nid: str, folder_id: str, attempts: int = 2) -> dict:
    """Move one top-level material into a folder via its Move form and VERIFY it left the root.

    2026-09-16: a submitted Move form occasionally did not take (2 of 14 in the first pass),
    so the move is confirmed by re-listing the root and retried once.
    """
    error = None
    for _ in range(attempts):
        cdp.attach_url(f"{SCHOOLOGY_BASE}/course/{course_id}/materials/move/{nid}", wait_ms=3000)
        if not _wait_for_select_options(cdp, {"destination_folder": str(folder_id)}, timeout_s=8.0):
            return {"ok": False, "error": f"Move form for {nid} has no folder option {folder_id}"}
        cdp.eval_js(
            "(function(){var el=document.querySelector('select[name=\"destination_folder\"]');"
            "el.value=" + json.dumps(str(folder_id)) + ";el.dispatchEvent(new Event('change',{bubbles:true}));})()"
        )
        time.sleep(0.3)
        mismatch = _form_mismatch(cdp, {"select[name=\"destination_folder\"]": str(folder_id)})
        if mismatch:
            return {"ok": False, "error": "Move form rejected " + mismatch}
        cdp.eval_js("(function(){var el=document.querySelector('form#s-course-materials-folders-move-item-form input[type=submit]');if(el)el.click();})()")
        time.sleep(3)
        if not any(item["nid"] == str(nid) for item in list_materials(cdp, course_id)):
            return {"ok": True, "error": None}
        error = f"{nid} still at the materials root after Move"
    return {"ok": False, "error": error}


def move_assignments_into_folder(cdp: EdgeCDP, course_id: str, title: str = ASSIGNMENTS_FOLDER_TITLE,
                                 only_nids: Optional[set] = None) -> dict:
    """Ensure the folder exists and move every top-level assignment (or just only_nids) into it."""
    folder_id = find_folder_id(cdp, course_id, title) or create_folder(cdp, course_id, title)
    if not folder_id:
        return {"ok": False, "folder_id": None, "moved": [], "errors": [f"Could not find or create folder {title!r}"]}
    moved, errors = [], []
    for item in list_materials(cdp, course_id):
        if item.get("kind") != "assignment":
            continue
        if only_nids is not None and item["nid"] not in only_nids:
            continue
        result = move_material(cdp, course_id, item["nid"], folder_id)
        if result["ok"]:
            moved.append(item)
        else:
            errors.append(result["error"])
    return {"ok": not errors, "folder_id": folder_id, "moved": moved, "errors": errors}


# --------------------------------------------------------------------------- #
# Missing-flag & gradebook snapshot (Phase 4 A2 ledger support)               #
# --------------------------------------------------------------------------- #

def read_cell_state(cdp: EdgeCDP, column_key: str, row_index: int) -> dict:
    """Read both numeric score and Schoology Missing exception state for one cell."""
    selector = find_cell_selector(cdp, column_key, row_index)
    if not selector:
        return {"score": None, "missing": False}
    raw = cdp.eval_js(
        "(function(){"
        f"  var c = document.querySelector({json.dumps(selector)});"
        "  if (!c) return null;"
        "  var inp = c.querySelector('input.grader-edit-input');"
        "  var aria = c.getAttribute('aria-label') || '';"
        "  var cls = c.className || '';"
        "  var hasMissingNode = !!c.querySelector('.missing, .exception-icon-missing');"
        "  return { val: inp ? inp.value : null, aria: aria, cls: cls, hasMissingNode: hasMissingNode };"
        "})()"
    )
    if not isinstance(raw, dict):
        return {"score": None, "missing": False}
    score = None
    try:
        v = float(raw.get("val"))
        if math.isfinite(v):
            score = v
    except (TypeError, ValueError):
        score = None
    cls_str = str(raw.get("cls") or "").lower()
    aria_str = str(raw.get("aria") or "").lower()
    is_missing = (
        "missing" in cls_str
        or "missing" in aria_str
        or bool(raw.get("hasMissingNode"))
    )
    return {"score": score, "missing": is_missing}


def set_cell_missing(
    cdp: EdgeCDP,
    column_key: str,
    row_index: int,
    missing: bool = True,
) -> dict:
    """Toggle Schoology's native Missing exception flag on one gradebook cell."""
    selector = find_cell_selector(cdp, column_key, row_index)
    if not selector:
        return {"ok": False, "missing": False, "changed": False, "error": "invalid cell selector"}

    current = read_cell_state(cdp, column_key, row_index)
    if current["missing"] == bool(missing):
        return {"ok": True, "missing": bool(missing), "changed": False, "error": None}

    try:
        cdp.send("Page.bringToFront", {})
        cdp.send("Emulation.setFocusEmulationEnabled", {"enabled": True})
    except Exception:  # noqa: BLE001
        pass

    cell_rect = cdp.eval_js(
        "(function(){"
        f"  var c = document.querySelector({json.dumps(selector)});"
        "  if (!c) return null;"
        "  c.scrollIntoView({block:'center', inline:'center'});"
        "  var r = c.getBoundingClientRect();"
        "  return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };"
        "})()"
    )
    if isinstance(cell_rect, dict) and (cell_rect.get("w") or 0) > 0 and hasattr(cdp, "send"):
        try:
            cdp.send("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": cell_rect["x"], "y": cell_rect["y"]})
            time.sleep(0.25)
        except Exception:  # noqa: BLE001
            pass

    ex_rect = cdp.eval_js(
        "(function(){"
        f"  var ex = document.querySelector({json.dumps(selector)} + ' .s-js-grade-exception');"
        "  if (!ex) return null;"
        "  var r = ex.getBoundingClientRect();"
        "  return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };"
        "})()"
    )
    if isinstance(ex_rect, dict) and (ex_rect.get("w") or 0) > 0 and (ex_rect.get("h") or 0) > 0 and hasattr(cdp, "click"):
        cdp.click(ex_rect["x"], ex_rect["y"])
        opened = True
    else:
        opened = cdp.eval_js(
            "(function(){"
            f"  var c = document.querySelector({json.dumps(selector)});"
            "  if (!c) return false;"
            "  c.scrollIntoView({block:'center', inline:'center'});"
            "  var trig = c.querySelector('.s-js-grade-exception, .exception, .exception-trigger, button[aria-label*=\"exception\" i], [class*=\"exception\"]');"
            "  if (trig) { trig.click(); return true; }"
            "  var inp = c.querySelector('input.grader-edit-input');"
            "  if (inp) { inp.focus(); return true; }"
            "  return false;"
            "})()"
        )
    if not opened:
        return {"ok": False, "missing": current["missing"], "changed": False, "error": "could not open cell exception menu"}

    time.sleep(0.4)
    reason_info = cdp.eval_js(
        "(function(){"
        "  var btns = document.querySelectorAll('.exception-popover__reason-button, .exception-popover button');"
        "  var fallbackBtn = null;"
        "  for (var i = 0; i < btns.length; i++) {"
        "    var txt = (btns[i].textContent || '').trim().toLowerCase();"
        "    if (txt.indexOf('missing') !== -1) {"
        "      var r = btns[i].getBoundingClientRect();"
        "      if (r && r.width > 0 && r.height > 0) {"
        "        return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };"
        "      }"
        "      if (!fallbackBtn) fallbackBtn = btns[i];"
        "    }"
        "  }"
        "  if (fallbackBtn) { fallbackBtn.click(); return { clickedJs: true }; }"
        "  return null;"
        "})()"
    )
    if isinstance(reason_info, dict) and (reason_info.get("w") or 0) > 0 and hasattr(cdp, "click"):
        if hasattr(cdp, "send"):
            try:
                cdp.send("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": reason_info["x"], "y": reason_info["y"]})
            except Exception:  # noqa: BLE001
                pass
        cdp.click(reason_info["x"], reason_info["y"])
        clicked_reason = True
    else:
        clicked_reason = bool(reason_info)
    if not clicked_reason:
        return {"ok": False, "missing": current["missing"], "changed": False, "error": "Missing exception button not found in popover"}

    for _ in range(8):
        time.sleep(0.4)
        after = read_cell_state(cdp, column_key, row_index)
        if after["missing"] == bool(missing):
            return {"ok": True, "missing": bool(missing), "changed": True, "error": None}

    return {"ok": False, "missing": current["missing"], "changed": False, "error": "Missing state did not persist"}


def _read_column_titles(cdp: EdgeCDP) -> dict:
    """Return {columnKey: title} from row-0 aria-labels."""
    meta = _read_column_meta(cdp)
    return {k: v["title"] for k, v in meta.items() if v.get("title")}


_GRADE_TAIL_RE = re.compile(r"^\s*(?:[0-9]+(?:\.[0-9]+)?|--|\u2014)?\s*out of\s+([0-9]+(?:\.[0-9]+)?)\s+points?\s*$", re.IGNORECASE)
_STATUS_SEGMENTS = {"missing", "excused", "incomplete", "exempt", "late"}


_TITLE_GRADE_TAIL_RE = re.compile(r",\s*(?:[0-9]+(?:\.[0-9]+)?|--|\u2014)?\s*out of\s+[0-9]+(?:\.[0-9]+)?\s+points?(?:\s*,\s*(?:missing|excused|incomplete|exempt|late))*\s*$", re.IGNORECASE)


def strip_grade_tail(title) -> str:
    """Drop a leaked ', <grade> out of <N> points' (+ status) tail from a column title."""
    return _TITLE_GRADE_TAIL_RE.sub("", str(title or "")).strip()


def normalize_column_title(title) -> str:
    """Matching key for column titles: grade tail stripped, trimmed, lower-cased."""
    return strip_grade_tail(title).strip().lower()


def parse_cell_aria_label(aria: str) -> dict:
    """Split a row-0 grid cell aria-label into {title, points}.

    Format: "<student>, <title>[, <grade> out of <pts> points][, <status>]" where status
    is e.g. "Missing". The old positional parse (drop the LAST segment when there are 3+)
    leaked ", 0 out of N points" into titles and lost the points whenever a trailing
    status segment followed the tail (Missing cells), and it truncated comma titles on
    blank cells. Here the "out of N points" segment is located by pattern; everything
    from it onward is dropped, then any stray trailing status segments are stripped.
    The student prefix is assumed to have no comma (true for the roster display names).
    """
    parts = str(aria or "").split(", ")
    if len(parts) < 2:
        return {"title": None, "points": None}
    points = None
    cut = len(parts)
    for j in range(len(parts) - 1, 0, -1):
        m = _GRADE_TAIL_RE.match(parts[j])
        if m:
            points = float(m.group(1))
            points = int(points) if points.is_integer() else points
            cut = j
            break
    title_parts = parts[1:cut]
    while title_parts and title_parts[-1].strip().lower() in _STATUS_SEGMENTS:
        title_parts.pop()
    title = ", ".join(title_parts).strip()
    return {"title": title or None, "points": points}


def _read_column_meta(cdp: EdgeCDP) -> dict:
    """Return {columnKey: {title, points, category, nid}} for the live gradebook.

    columnKey is the grid data-x (a 0-based column INDEX, not the assignment nid).
    Titles come from the column HEADER aria-label when available (clean, no grade tail);
    the row-0 cell aria-label is parsed with parse_cell_aria_label for points and as a
    title fallback. nid is read from the header action-menu link "/assignment/<nid>"
    and joined to cells by aria-colindex (verified live 2026-12-05: data-x = colindex - 4).
    """
    res = cdp.eval_js(
        "(function(){"
        "  var out = {};"
        "  var ciToX = {};"
        "  var cells = document.querySelectorAll('[role=\"gridcell\"][data-y=\"0\"][data-x]');"
        "  for (var i = 0; i < cells.length; i++) {"
        "    var k = cells[i].getAttribute('data-x') || '';"
        "    if (!k) continue;"
        "    out[k] = { aria: cells[i].getAttribute('aria-label') || '', category: null, headerTitle: null, nid: null };"
        "    var ci = cells[i].getAttribute('aria-colindex');"
        "    if (ci) ciToX[ci] = k;"
        "  }"
        "  var hdrs = document.querySelectorAll('[role=\"columnheader\"]');"
        "  for (var j = 0; j < hdrs.length; j++) {"
        "    var h = hdrs[j];"
        "    var hk = ciToX[h.getAttribute('aria-colindex')] || h.getAttribute('data-x') || h.getAttribute('data-col-id') || '';"
        "    if (!hk) continue;"
        "    if (!out[hk]) out[hk] = { aria: '', category: null, headerTitle: null, nid: null };"
        "    var links = h.querySelectorAll('a[href]');"
        "    for (var l = 0; l < links.length; l++) {"
        "      var mm = (links[l].getAttribute('href') || '').match(/^\\/assignment\\/(\\d+)$/);"
        "      if (mm) { out[hk].nid = mm[1]; out[hk].headerTitle = h.getAttribute('aria-label') || null; break; }"
        "    }"
        "    var ptsEl = h.querySelector('.max-points, [data-max-points]');"
        "    if (ptsEl && out[hk].hdrPoints === undefined) {"
        "      var pTxt = ptsEl.getAttribute('data-max-points') || ptsEl.textContent || '';"
        "      var mp = pTxt.match(/(\\d+(?:\\.\\d+)?)/);"
        "      if (mp) out[hk].hdrPoints = parseFloat(mp[1]);"
        "    }"
        "    var catEl = h.querySelector('.category-title, [data-category]');"
        "    if (catEl && !out[hk].category) {"
        "      out[hk].category = (catEl.getAttribute('data-category') || catEl.textContent || '').trim() || null;"
        "    }"
        "  }"
        "  return out;"
        "})()"
    ) or {}
    if not isinstance(res, dict):
        res = {}
    meta = {}
    for k, raw in res.items():
        parsed = parse_cell_aria_label(raw.get("aria"))
        title = raw.get("headerTitle") or parsed["title"] or k
        points = parsed["points"] if parsed["points"] is not None else raw.get("hdrPoints")
        meta[k] = {"title": title, "points": points, "category": raw.get("category"), "nid": raw.get("nid")}
    return meta


def snapshot_gradebook(cdp: EdgeCDP, course_id: str) -> dict:
    """Capture live students, assignment columns, and cell states from a Schoology course."""
    cdp.attach_url(gradebook_url(course_id), wait_ms=3500)
    inject_helpers(cdp)
    students = list_students(cdp)
    cols = [c for c in list_assignments(cdp) if not c.get("isAggregate")]
    meta = _read_column_meta(cdp)
    columns = [
        {
            "columnKey": c["columnKey"],
            "title": (meta.get(c["columnKey"]) or {}).get("title") or c["columnKey"],
            "points": (meta.get(c["columnKey"]) or {}).get("points"),
            "category": (meta.get(c["columnKey"]) or {}).get("category"),
            # Stable assignment node id (the grid columnKey is only a 0-based INDEX that shifts
            # when columns are added, deleted or reordered).
            "nid": (meta.get(c["columnKey"]) or {}).get("nid"),
        }
        for c in cols
    ]
    cells = {}
    for col in columns:
        ck = col["columnKey"]
        for stu in students:
            if stu.get("rowIndex") is None:
                continue
            cells[f"{stu['studentId']}/{ck}"] = read_cell_state(cdp, ck, int(stu["rowIndex"]))
    return {"courseId": str(course_id), "students": students, "columns": columns, "cells": cells}


def discover_dom_selectors(cdp: EdgeCDP, course_id: str) -> dict:
    """Read-only diagnostic probe for live Schoology Add Assignment & Gradebook selectors."""
    cdp.attach_url(add_assignment_url(course_id), wait_ms=3000)
    inject_helpers(cdp)
    add_probe = cdp.eval_js(
        "(function(){"
        "  return {"
        "    hasForm: !!document.querySelector('form#s-grade-item-add-form'),"
        "    hasDescTextarea: !!document.querySelector('textarea[name=\"description\"]'),"
        "    hasTinyMce: !!(window.tinyMCE && window.tinyMCE.get && window.tinyMCE.get('edit-description'))"
        "  };"
        "})()"
    ) or {}
    cdp.attach_url(gradebook_url(course_id), wait_ms=3500)
    inject_helpers(cdp)
    gb_probe = cdp.eval_js(
        "(function(){"
        "  var cell = document.querySelector('[role=\"gridcell\"][data-y=\"0\"][data-x]:not(.grader-grid-cell-type-none)');"
        "  return {"
        "    loginState: window.SchoologyDomHelpers.detectLoginState(document),"
        "    studentCount: window.SchoologyDomHelpers.listStudents(document).length,"
        "    hasExceptionTrigger: !!(cell && cell.querySelector('.exception, [class*=\"exception\"]')),"
        "    hasSendMsgButton: !!document.querySelector('[aria-label=\"Send message\"]')"
        "  };"
        "})()"
    ) or {}
    return {"courseId": str(course_id), "addForm": add_probe, "gradebook": gb_probe}


def edit_assignment_url(nid: str, course_id: Optional[str] = None) -> str:
    """Return the Edit Assignment form URL for an existing assignment node id."""
    if course_id:
        return f"{SCHOOLOGY_BASE}/assignment/edit/{course_id}/{nid}/basic?topic=true"
    return f"{SCHOOLOGY_BASE}/assignment/{nid}/edit"


def update_assignment(
    cdp: EdgeCDP,
    course_id: str,
    nid: str,
    *,
    title: Optional[str] = None,
    description: Optional[str] = None,
    category_id: Optional[str] = None,
) -> dict:
    """Update title, category, and/or description on an existing Schoology column/assignment."""
    if not nid or not course_id:
        return {"ok": False, "error": "course_id and nid are required"}
    cdp.attach_url(edit_assignment_url(str(nid), str(course_id)), wait_ms=2500)
    form_present = cdp.eval_js("!!document.querySelector('form#s-grade-item-add-form')")
    if not form_present:
        return {"ok": False, "error": f"Edit form not found for {course_id}/{nid}"}

    has_desc_box = bool(cdp.eval_js("!!document.querySelector('textarea[name=\"description\"]')"))

    js_lines = ["(function(){"]
    if title is not None:
        js_lines.extend([
            "  var tel = document.querySelector('input[name=\"title\"]');",
            f"  if (tel) {{ tel.value = {json.dumps(title)}; tel.dispatchEvent(new Event('input', {{bubbles:true}})); tel.dispatchEvent(new Event('change', {{bubbles:true}})); }}",
        ])
    if category_id is not None:
        js_lines.extend([
            "  var cel = document.querySelector('select[name=\"grading_category_id\"]');",
            f"  if (cel) {{ cel.value = {json.dumps(str(category_id))}; cel.dispatchEvent(new Event('change', {{bubbles:true}})); }}",
        ])
    if description is not None and has_desc_box:
        js_lines.extend([
            "  var del = document.querySelector('textarea[name=\"description\"]');",
            f"  if (del) {{ del.value = {json.dumps(description)}; del.dispatchEvent(new Event('input', {{bubbles:true}})); del.dispatchEvent(new Event('change', {{bubbles:true}})); }}",
            "  if (window.tinyMCE && typeof window.tinyMCE.get === 'function') {",
            "    var ed = window.tinyMCE.get('edit-description');",
            f"    if (ed) {{ ed.setContent({json.dumps(description)}); if (ed.save) ed.save(); }}",
            "    if (window.tinyMCE.triggerSave) window.tinyMCE.triggerSave();",
            "  }",
        ])
    js_lines.append("})()")
    cdp.eval_js("\n".join(js_lines))
    time.sleep(0.3)

    clicked = cdp.eval_js(
        "(function(){var el=document.querySelector('input#edit-submit');"
        "if(!el)return false;el.click();return true;})()"
    )
    if not clicked:
        return {"ok": False, "has_description_box": has_desc_box, "error": "Submit button not found on edit form"}
    time.sleep(2.0)
    return {"ok": True, "assignment_id": str(nid), "has_description_box": has_desc_box, "error": None}


def update_assignment_description(cdp: EdgeCDP, nid: str, description: str) -> dict:
    """Backfill/update the description box on an existing Schoology assignment without altering grades."""
    if not nid:
        return {"ok": False, "error": "assignment nid is required"}
    cdp.attach_url(edit_assignment_url(str(nid)), wait_ms=3000)
    form_present = cdp.eval_js("!!document.querySelector('form#s-grade-item-add-form, textarea[name=\"description\"]')")
    if not form_present:
        return {"ok": False, "error": f"Edit form or description field not found for assignment {nid}"}

    cdp.eval_js(
        "(function(){"
        "  var el = document.querySelector('textarea[name=\"description\"]');"
        "  if (el) {"
        f"    el.value = {json.dumps(description)};"
        "    el.dispatchEvent(new Event('input', {bubbles:true}));"
        "    el.dispatchEvent(new Event('change', {bubbles:true}));"
        "  }"
        "  if (window.tinyMCE && typeof window.tinyMCE.get === 'function') {"
        "    var ed = window.tinyMCE.get('edit-description');"
        f"    if (ed) {{ ed.setContent({json.dumps(description)}); if (ed.save) ed.save(); }}"
        "    if (window.tinyMCE.triggerSave) window.tinyMCE.triggerSave();"
        "  }"
        "})()"
    )
    time.sleep(0.3)
    clicked = cdp.eval_js(
        "(function(){var el=document.querySelector('input#edit-submit');"
        "if(!el)return false;el.click();return true;})()"
    )
    if not clicked:
        return {"ok": False, "error": "Submit button not found on edit form"}
    time.sleep(1.5)
    return {"ok": True, "assignment_id": str(nid), "error": None}

