# Schoology DOM Selector Notes (Periods C, D, G)

Verified against `tests/fixtures/schoology-add-assignment-form.html` and `tests/fixtures/schoology-gradebook-apstats-sec1.html`. Run `--discover-dom` on a live signed-in Edge session before the first live `--apply` to confirm exception-popover trigger classes on the live Schoology release.

## 1. Add Assignment Form (`/course/<id>/materials/assignments/add?is_popup=1`)

- **Form:** `form#s-grade-item-add-form`
- **Description textarea:** `textarea#edit-description[name="description"]`
- **TinyMCE visual editor:** `window.tinyMCE && window.tinyMCE.get('edit-description')`
  - Toggle buttons exist (`#tinymce-toggle-html`, `#tinymce-toggle-visual`), and TinyMCE binds to `edit-description`.
  - When setting `description`, update BOTH `tinyMCE.get('edit-description').setContent(html)` + `tinyMCE.triggerSave()` (if TinyMCE is initialized) AND `textarea[name="description"].value` + `input`/`change` events so both visual and HTML modes persist on submit.

## 2. Gradebook Grid (`/course/<id>/grades`)

- **Cell root:** `#grader-grid-cell-<column_key>-<row_index>` (`[role="gridcell"][data-x="<col>"][data-y="<row>"]`)
- **Grade input:** `input.grader-edit-input` inside the cell root.
- **Missing state signals (from fixture CSS/DOM):**
  - Cell class `.missing` (and `.missing.missingNull` when ungraded+missing).
  - Exception popover container: `.exception-popover`
  - Exception option buttons: `.exception-popover__reason-button` (button text contains `"Missing"`, `"Excused"`, or `"Incomplete"`).
  - *Live confirmation command (10 seconds, read-only):*
    ```powershell
    python tools/schoology_push_ledger.py --section C --discover-dom
    ```

## 3. Student Messaging (`/course/<id>/grades` -> `/course/<id>/message_user/<uid>`)

- **Row trigger:** `[role="button"][aria-label="Send message"]` inside `[data-uid="<student_uid>"]`, carrying `path="/course/<course_id>/message_user/<student_uid>"`.
- **Direct popup/form URL:** `https://lynnschools.schoology.com/course/<course_id>/message_user/<student_uid>`
