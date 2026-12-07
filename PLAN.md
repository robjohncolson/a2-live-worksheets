# Algebra 2 Schoology Grading Pipeline — Long-Horizon Build Plan (`PLAN.md`)

> **STATUS: ALL PHASES (0–6) COMPLETE & UPDATED TO OPTION A (`100-pt Engagement IXL`) + GROK BOT CROSS-CHECK (2026-12-02).**
> You do **NOT** need to run OpenCode / DeepSeek Flash v4.1 to build this pipeline — Phases 0–6 are already implemented, tested, and committed. Any agent reading this file should follow `.grok/skills/grading-pipeline/SKILL.md` (or `.agents/` / `.claude/`) to *run* the pipeline, not rebuild it.

---

## 1. Agent Handoff & Boot Protocol (Read First)

Before writing any code, execute this 5-step startup checklist:

1. **Check repo & phase history:** Run `git log -n 15 --oneline` and `git status --short`. Look for commits prefixed with `grading-pipeline(pN):` to see which phases have already landed.
2. **Read repo guardrails:** Read `CLAUDE.md` and `AGENTS.md` for classroom rules, Class Log rules, and deployment constraints.
3. **Locate the active phase:** Find the first unchecked milestone (`- [ ]`) in Section 4 below. Read its **Owned files**, **Reference files**, and the matching **Canonical File Contracts** in Section 3 before editing.
4. **Enforce critical safety rules:**
   - **Public repo / Privacy:** NEVER commit, print, or log student names, scores, screenshots, or anything inside `roster-local/`. All real student rosters, aliases, raw IXL pulls, cropped work PNGs, and `roster-local/gradebook/` stay strictly in gitignored `roster-local/`. Tests must use synthetic fictional names only.
   - **Shared dirty tree:** NEVER run `git stash`, `git reset --hard`, or `git add -A`. Stage only the files you created or edited for your phase, and inspect `git diff --cached` before committing.
   - **Push / Deploy gate:** NEVER run `git push` or deploy to Railway without explicit teacher sign-off in the active conversation, and NEVER during a Period C, D, or G class block.
   - **Never lower a grade automatically:** No automated sync, import, or re-run may lower an existing student score unless the teacher explicitly passes `--force-lower` (CLI) or overrides it in the review UI.
   - **Verification baseline:** Run `npx vitest run` at repo root (6 named inherited failures are documented in `A2_FORK_BASELINE.md`), `npm test` inside `roster-server/` (must stay green), and `pytest tests/` at root (must stay green). Add focused unit tests for every phase.
5. **Close out your phase cleanly:** Update the Progress Log table and check off `[x]` in `PLAN.md`, verify your tests pass, and commit only your owned files with the message format:
   `grading-pipeline(pN): <concise summary>`

---

## 2. Locked-In Grading Policy & Classroom Constants (Periods C, D, G)

### Sections, Schedules, & Schoology Courses
From `tools/schoology_sync_section.py` and `roster-server/grade-config.js`:

| Section | Schoology Course ID | Meeting Days (`getDay()` 0=Sun..6=Sat) |
|---|---|---|
| `PeriodC` | `8537065947` | Mon, Tue, Thu (`[1, 2, 4]`) |
| `PeriodD` | `8537065922` | Mon, Wed, Fri (`[1, 3, 5]`) |
| `PeriodG` | `8537065934` | Tue, Wed, Thu, Fri (`[2, 3, 4, 5]`) |

*Early-release Wednesdays remain meeting days. Always evaluate dates in `America/New_York`.*

### District 50 / 40 / 10 Policy & Column Rules

| Schoology Category | Weight & Qtr Min | Item Kind | Points | Due Date & Missing Rule | Make-Up / Replacement Rule |
|---|---|---|---|---|---|
| `Engagement` | **10%** (min **10**/qtr) | Daily IXL (`ixl_engagement`: Group Jam, Web Jam, or skill practice) | **100 pts** | Same class day. Missed or unsatisfactory → **Missing flag immediately** (Schoology orange hexagon = 0). | Live Group Jam = `100 + 1` per correct. Missed Group Jam make-up: **SmartScore ≥ 60 → 90/100 (90% of maxPoints, rounded)**. Skill-practice homework make-up: **SmartScore ≥ 60 → 100/100**. Verified on IXL by teacher/agent before updating; clears Missing flag. |
| `Assignments` | **40%** (min **10**/qtr) | Packet **Try-It** (`try_it`: **1 column per Try-It**, 2–4 per packet) | **10 pts** each | Section's **quiz date** (when teacher collects packets). Blank/unturned-in → **Missing flag immediately**. | Graded on accuracy + depth of work. Always improvable/resubmittable; **never lowers** an existing grade. |
| `Assignments` | *(same)* | **Promoted IXL** (`ixl_assignment`: **only** when teacher explicitly promotes a low-skill IXL out of Engagement) | **10 pts** | Section's chosen due date. Missed → **Missing flag immediately**. | **SmartScore ≥ 70 → 10/10 (100%)**. Never auto-promote without explicit teacher instruction. |
| `Assessments` | **50%** (min **4**/qtr) | **Lesson Quiz** (`quiz`: after each lesson packet) | **20 pts** | Section's quiz date. | Mapped IXL make-up skill(s) + screenshot submission → verified on IXL → **full replacement** up to 100% (20/20). Never lowers existing grade. |
| `Assessments` | *(same)* | **Unit / Topic Assessment** (`topic_assessment`: every ~5 packets) | **100 pts** | Section's test date. | Mapped unit IXL make-up set + screenshot submission → verified on IXL → **full replacement** up to 100%. Never lowers existing grade. |

### Auto-Embedded Self-Serve Descriptions
Every Schoology column created by the pipeline MUST populate its assignment description with clear student self-serve make-up instructions:
- **Engagement IXL (skill practice / Web Jam):** Include IXL 3-letter code + skill name + *"Absent or marked Missing? Reach **SmartScore 60** on IXL `<CODE>` and send a screenshot via Schoology message so I can verify on IXL and update your grade to 100/100."*
- **Group Jam:** Same link and SmartScore 60 path, but a missed live Jam made up later is **90/100** (90% of maxPoints, rounded), not full credit. The canonical description uses that 90/100 wording.
- **Promoted Assignment IXL:** Include IXL code + skill name + *"Reach **SmartScore 70** on IXL `<CODE>` for full credit (10/10), and message a screenshot if completed late."*
- **Packet Try-It:** Include Lesson + Try-It number + *"Graded on accuracy and depth of work. Redo or finish this Try-It in your packet and turn it in anytime to raise your score."*
- **Lesson Quiz / Unit Assessment:** Include mapped make-up IXL code(s) + *"To make up or improve this assessment, complete the listed IXL skill(s) and send a screenshot via Schoology message for verification (full replacement)."*

### Granular Nudge Cadence
- **Engagement IXL Missing:** Nudge **after the next class meeting** for that section (using C/D/G meeting schedules above) if still Missing.
- **Packet Try-It Missing:** Nudge **7 days after the quiz/due date**, consolidated into **one** clean bulleted Schoology message per student (listing missing Try-Its and missing IXL codes together).
- **Suppression:** Never send another automated nudge for the same student within 7 days unless explicitly forced. Always display a preview list for teacher approval before sending via Edge CDP.

### Book of Record, Cross-Check, & Multi-Workflow Capture
- **Book of Record:** **Schoology** is the primary book of record. `roster-local/gradebook/ledger.json` is the local authoritative backup + evidence store from which Schoology can be snapshotted (preserving manual/Grok Bot edits) or fully rehydrated if anything breaks.
- **Dual-Entry Cross-Check (Grok Bot ↔ Scripts):** Run `python tools/schoology_push_ledger.py --section C --snapshot ...` followed by `node scripts/a2-gradebook.mjs cross-check --section C --snapshot ... [--absorb]` to verify Grok Bot's visual Schoology writes match the local ledger and flag any mismatches or point-scale drift (`10` vs `100`).
- **Supported Capture Workflows:**
  1. **Phone → Google Photos → Gemini Web App** (`docs/GEMINI_WEBAPP_TRYIT_PROMPT.md`) → `a2-tryit-vision/v1` JSON → local Review UI → ledger → Schoology.
  2. **Bulk PDF Packet Scan → LaTeX Packet Map → Cropped PNGs** (`roster-local/grading/evidence/`) → In-IDE Vision **or** anonymized Gemini Web App export (`S01_TI5.png`) → same `a2-tryit-vision/v1` JSON → Review UI → ledger → Schoology.
  3. **Pasted IXL Text / CSV / Analytics JSON** → Extensive IXL Digest + Promotion Watch + Test-Impact Readout → ledger → Schoology.
  4. **Student Make-Up Screenshots** (Schoology Messages / Make-Up Inbox) → verified against pasted/pulled IXL data before updating quiz/test/engagement grades.

---

## 3. Canonical File Contracts & JSON Schemas

All tools and agents MUST produce and consume these exact schemas. Do not invent ad-hoc field names.

### 3.1 Local Gradebook & Rehydration Store (`roster-local/gradebook/ledger.json`)
```json
{
  "schemaVersion": "a2-gradebook-ledger/v1",
  "updatedAt": "2026-12-01T20:30:00-05:00",
  "sections": {
    "C": { "courseId": "8537065947", "meetingDays": [1, 2, 4] },
    "D": { "courseId": "8537065922", "meetingDays": [1, 3, 5] },
    "G": { "courseId": "8537065934", "meetingDays": [2, 3, 4, 5] }
  },
  "columns": {
    "C/TI:2-1:5": {
      "section": "C",
      "columnKey": "TI:2-1:5",
      "title": "2-1 Try It 5",
      "category": "Assignments",
      "kind": "try_it",
      "maxPoints": 10,
      "dueDate": "2026-12-04",
      "lesson": "2-1",
      "ixlCodes": ["KQL", "URV"],
      "description": "Lesson 2-1 Try It 5. Graded on accuracy and depth of work...",
      "schoologyAssignmentId": null
    }
  },
  "cells": {
    "C/TI:2-1:5/sample_student_01": {
      "section": "C",
      "columnKey": "TI:2-1:5",
      "username": "sample_student_01",
      "score": 8,
      "missing": false,
      "source": "tryit-vision",
      "updatedAt": "2026-12-04T16:10:00-05:00",
      "syncedScore": null,
      "syncedMissing": null,
      "evidence": [
        { "type": "photo", "ref": "IMG_4021.jpg", "rationale": "Correct vertex, minor sign slip in a." }
      ],
      "history": []
    }
  },
  "nudges": [],
  "makeupInbox": []
}
```
*Note: `columnKey` convention: `IXL:<YYYY-MM-DD>:<CODE>` (engagement or promoted assignment), `TI:<lesson>:<n>` (Try-It), `QZ:<lesson>` (lesson quiz), `TA:<topic>` (unit/topic assessment).*

### 3.2 IXL Ingest (`a2-ixl-ingest/v1`)
The IXL digest parser MUST accept **both**:
1. Existing `tools/ixl/ixl_skill_status.py` analytics JSON:
   ```json
   { "rows": { "KQL": [{ "fn": "Sample", "ln": "Student", "s": 74, "q": 18 }] } }
   ```
2. Canonical agent-parsed / CSV-normalized ingest (`a2-ixl-ingest/v1`):
   ```json
   {
     "schemaVersion": "a2-ixl-ingest/v1",
     "code": "KQL",
     "section": "C",
     "date": "2026-12-02",
     "mode": "engagement",
     "rows": [
       { "rawName": "Student, Sample", "smartScore": 74, "questions": 18, "timeMin": 11 }
     ]
   }
   ```
   (`mode` is `"engagement"` [threshold 60], `"assignment"` [threshold 70], or `"verify"`).

### 3.3 Try-It Vision Output (`a2-tryit-vision/v1`)
Shared identically by **Gemini Web App (Google Photos)**, **In-IDE Vision**, and **PDF Crop Export**:
```json
{
  "schemaVersion": "a2-tryit-vision/v1",
  "captureMode": "google-photos",
  "section": "C",
  "lesson": "2-1",
  "quizDate": "2026-12-04",
  "tryIts": [5],
  "entries": [
    {
      "photoRef": "IMG_4021.jpg",
      "rawName": "Sample Student",
      "tryIt": 5,
      "score": 8,
      "missing": false,
      "accuracy": "minor-error",
      "workDepth": "full",
      "confidence": "high",
      "flags": [],
      "rationale": "Used vertex form y=a(x-h)^2+k and substituted (1,4) correctly; dropped negative sign solving for a.",
      "misconception": "sign-error-solving-a",
      "studentFeedback": "Check the sign of a when substituting the second point."
    }
  ]
}
```
Allowed enums:
- `captureMode`: `"google-photos" | "pdf-crop" | "in-ide"`
- `accuracy`: `"correct" | "minor-error" | "incorrect" | "blank"`
- `workDepth`: `"full" | "partial" | "minimal" | "none"`
- `confidence`: `"high" | "medium" | "low"`
- `flags` examples: `"illegible-name"`, `"cropped-off"`, `"copied-no-work"`, `"multiple-photos"`, `"needs-teacher-look"`
- If blank/unattempted: `score: 0`, `missing: true`, `accuracy: "blank"`, `workDepth: "none"`.

### 3.4 LaTeX Packet Map (`data/packet-maps/<lesson>.json`, `a2-packet-map/v1`)
```json
{
  "schemaVersion": "a2-packet-map/v1",
  "lesson": "2-1",
  "texPath": "../Lesson_planning/a2_2-1_fast.tex",
  "pdfPath": "../Lesson_planning/a2_2-1_fast.pdf",
  "pageCount": 4,
  "nameHeaderBox": { "page": 1, "x0": 0.45, "y0": 0.02, "x1": 0.98, "y1": 0.11 },
  "tryIts": [
    {
      "n": 5,
      "title": "Write the equation of a transformed function",
      "page": 3,
      "bbox": { "x0": 0.04, "y0": 0.05, "x1": 0.96, "y1": 0.48 },
      "answerKey": "y = -2(x - 1)^2 + 4",
      "rubricNotes": "Must show vertex substitution and solving for a using the second point."
    }
  ],
  "ixlSkills": [
    { "code": "KQL", "title": "Transformations of quadratic functions", "starred": true },
    { "code": "URV", "title": "Write a quadratic function in vertex form from its vertex and another point", "starred": true }
  ]
}
```

---

## 4. Progress Log & Phased Milestones

### Progress Log
| Phase | Title | Status | Commit | Notes |
|---|---|---|---|---|
| Phase 0 | Plan & Gemini Web App Try-It Prompt | `[x]` Done | `0eda830` | Created `PLAN.md` and `docs/GEMINI_WEBAPP_TRYIT_PROMPT.md` |
| Phase 1 | Policy Sync, Grok Skill, & Local Rehydration Ledger | `[x]` Done | `7f0bfa8` | Created `.grok/skills/grading-pipeline/SKILL.md`, `lib/a2-gradebook-store.mjs`, `scripts/a2-gradebook.mjs`, `tests/a2-gradebook-store.test.js` (`AGENTS.md`/`CLAUDE.md` kept untouched per dirty-tree rule) |
| Phase 2 | Extensive IXL Digest & Make-Up Verification Engine | `[x]` Done | `f32095e` | Created `lib/a2-ixl-digest.mjs`, `scripts/ixl-digest.mjs`, `tests/a2-ixl-digest.test.js` |
| Phase 3 | Try-It Vision Import (Google Photos) & Local Review UI | `[x]` Done | `4bb584a` | Created `lib/a2-tryit-import.mjs`, `scripts/build-tryit-prompt.mjs`, `scripts/import-tryit-grades.mjs`, `tests/a2-tryit-import.test.js` |
| Phase 4 | Schoology Ops Upgrade (Missing Flag, Descriptions, Rehydrate) | `[x]` Done | `542d2d2` | Created `docs/SCHOOLOGY_DOM_NOTES.md`, `tools/schoology_push_ledger.py`, `tests/test_schoology_push_ledger.py`; upgraded `tools/schoology_sync_lib.py` & `tools/schoology_ops.py` (run `--discover-dom` before first live `--apply`) |
| Phase 5 | LaTeX Packet Map + Bulk PDF Scan Cropper & Anonymized Export | `[x]` Done | `b331c22` | Created `tools/build_packet_map.py`, `tools/split_packet_scan.py`, `data/packet-maps/.gitkeep`, `tests/test_packet_map.py` |
| Phase 6 | Granular Schoology Nudge & Screenshot Make-Up Triage Loop | `[x]` Done | *(commit below)* | Created `lib/a2-nudge-queue.mjs`, `scripts/schoology-nudges.mjs`, `tools/schoology_messages.py`, `tests/a2-nudge-queue.test.js`, `tests/test_schoology_messages.py` |

---

### Milestones

- [x] **Phase 0 — Plan & Gemini Web App Prompt**
  - Deliverables: `PLAN.md`, `docs/GEMINI_WEBAPP_TRYIT_PROMPT.md`.

- [x] **Phase 1 — Policy Sync, Multi-Agent Skill, & Local Rehydration Ledger**
  - **Owned files:** `AGENTS.md`, `CLAUDE.md`, `.grok/skills/grading-pipeline/SKILL.md`, `lib/a2-gradebook-store.mjs`, `scripts/a2-gradebook.mjs`, `tests/a2-gradebook-store.test.js`.
  - **Tasks:**
    1. Sync `AGENTS.md` and `CLAUDE.md` policy text with Section 2 above (Try-It = 1 column per Try-It @ 10 pts, Promoted IXL = 70% only on explicit promotion, Missing immediately, Schoology primary + local rehydration, never lower grades).
    2. Author `.grok/skills/grading-pipeline/SKILL.md` summarizing the boot protocol, schemas, privacy guardrails, and CLI entrypoints.
    3. Build pure store module `lib/a2-gradebook-store.mjs` + CLI `scripts/a2-gradebook.mjs` supporting:
       - `init` (creates `roster-local/gradebook/ledger.json` with C/D/G metadata)
       - `upsert-column` (generates auto-embedded self-serve descriptions per item kind)
       - `set-score` (enforces never-lower-grade guard unless `--force-lower`, appends to cell `history[]`, attaches `evidence[]`)
       - `audit-minimums` (reports per-section column counts vs. `4 / 10 / 10` district minimums per quarter)
       - `export-plan` (computes dry-run diff vs. `syncedScore`/`syncedMissing`)
    4. Use `America/New_York` for all dates; keep all paths configurable via CLI args/temp dirs in tests so real `roster-local/` is never touched.
  - **Verification:** `npx vitest run tests/a2-gradebook-store.test.js` passes; `npm test` in `roster-server/` stays green.

- [x] **Phase 2 — Extensive IXL Digest & Make-Up Verification Engine**
  - **Owned files:** `lib/a2-ixl-digest.mjs`, `scripts/ixl-digest.mjs`, `tests/a2-ixl-digest.test.js`.
  - **Reference assets to reuse:** `roster-server/names-match.js`, `data/ixl-algebra2-skills.json`, `data/a2-lesson-skills.json`, `data/a2-topic-assessments.json`, `tools/ixl/ixl_skill_status.py`.
  - **Tasks:**
    1. Parse raw pasted IXL text/CSV/TSV, `tools/ixl/ixl_skill_status.py` JSON, and `a2-ixl-ingest/v1` JSON.
    2. Match roster students from `roster-local/roster-view-Period{C,D,G}.csv` + `roster-local/ixl-aliases.json` using `namesMatch`/`nameMatchScore`. Never guess ambiguous or unmatched names; list them explicitly for aliasing.
    3. Compute student-level grading actions: `PASS (10/10)`, `MAKEUP_CLEARED (Missing -> 10/10)`, `MISSING`, and `NEAR_CUTOFF (50-59)` (or threshold `70` when `--mode assignment`).
    4. Detect **Promotion Watch** when class median SmartScore < 55 or >40% of active students are below 60 (recommends—never auto-executes—promoting to `Assignments`).
    5. Generate extensive digest output (Markdown + JSON in `roster-local/ixl/digests/`):
       - Score distribution (`Not started / 1-39 / 40-59 / 60-69 / 70+`)
       - Frustration/effort flags (high questions answered + low SmartScore)
       - Private small-group pull list (strictly in `roster-local/`)
       - **Curriculum & Test-Impact Readout** cross-referencing `data/a2-lesson-skills.json` and `data/a2-topic-assessments.json`
       - Zero-name summary snippet suitable for `scripts/plan-next-class.mjs` and walkthrough evidence
    6. Support `--verify-makeups <inbox.json>` to verify student screenshot claims against actual IXL SmartScores, and `--commit` to upsert the IXL column + scores/Missing flags into `roster-local/gradebook/ledger.json`.
  - **Verification:** `npx vitest run tests/a2-ixl-digest.test.js` with synthetic fixtures and temp dirs.

- [x] **Phase 3 — Try-It Vision Import (Google Photos + Gemini Web App) & Local Teacher Review UI**
  - **Owned files:** `scripts/build-tryit-prompt.mjs`, `lib/a2-tryit-import.mjs`, `scripts/import-tryit-grades.mjs`, `tests/a2-tryit-import.test.js`.
  - **Tasks:**
    1. Build `scripts/build-tryit-prompt.mjs --lesson <L> --section <C|D|G> --date <YYYY-MM-DD> [--album "..."]`: reads `../Lesson_planning/a2_<L>_fast.tex` (and `data/packet-maps/<L>.json` if present) to extract Try-It prompts + TE answers (`\ans{...}{...}`, `% Teacher note:`), fills the master prompt template from `docs/GEMINI_WEBAPP_TRYIT_PROMPT.md`, and saves a ready-to-paste file to `roster-local/grading/prompts/<date>-<section>-<lesson>.md`.
    2. Build `lib/a2-tryit-import.mjs` + `scripts/import-tryit-grades.mjs`:
       - Validates `a2-tryit-vision/v1` JSON (stripping code fences if pasted raw).
       - Matches `rawName` to `roster-local/roster-view-Period<X>.csv` + `roster-local/name-aliases.json` via `namesMatch`/`nameMatchScore`; flags unmatched/ambiguous names and duplicate student entries without guessing.
       - Generates a self-contained offline HTML review page (`roster-local/grading/review/<lesson>-<section>.html`) sorted **low-confidence / flagged / unmatched first**, showing `rawName` vs. matched student, `photoRef`, AI `score`, `accuracy`, `workDepth`, `rationale`, 1-tap `10 / 8 / 6 / 0 / Missing` buttons, student dropdown for unmatched names, and an **"Export Approved JSON"** button.
       - `--commit <approved.json>` writes approved Try-It scores (`TI:<lesson>:<n>`) and Missing flags into `roster-local/gradebook/ledger.json` (preserving `photoRef` in `evidence[]` and respecting the never-lower-grade guard).
  - **Verification:** `npx vitest run tests/a2-tryit-import.test.js`.

- [x] **Phase 4 — Schoology Ops Upgrade (Auto-Descriptions, Native Missing Flag, Snapshot & Rehydrate)**
  - **Live Prerequisite Gate (Do First):** Using a signed-in Edge CDP session (`tools/cdp/edge.py`), inspect live Schoology DOM selectors for:
    1. Add Assignment form description box (`textarea[name="description"]` vs. TinyMCE iframe).
    2. Gradebook cell **Missing** exception toggle (orange hexagon icon/button selector and ARIA/DOM persistence signal).
    3. Gradebook row `"Send message"` button & modal/form selectors.
    Document verified selectors in `docs/SCHOOLOGY_DOM_NOTES.md` before writing CDP mutations.
  - **Owned files:** `docs/SCHOOLOGY_DOM_NOTES.md`, `tools/schoology_sync_lib.py`, `tools/schoology_ops.py`, `tools/schoology_push_ledger.py`, `tests/test_schoology_sync_lib.py`, `tests/test_schoology_push_ledger.py`.
  - **Tasks:**
    1. Update `tools/schoology_sync_lib.py`: align `KIND_TO_CATEGORY` (`ixl_engagement` → `Engagement`, `ixl_assignment` → `Assignments`, `try_it` → `Assignments`, `quiz` → `Assessments`, `topic_assessment` → `Assessments`), update `assignment_points` (`try_it` = `10`, `ixl_engagement` = `10`, `ixl_assignment` = `10`, `quiz` = `20`, `topic_assessment` = `100`), and add deterministic `assignment_description(...)` builders.
    2. Upgrade `tools/schoology_ops.py`: support `description` in `add_assignment`, add `set_cell_missing(cdp, column_key, row_index, missing=True)` with readback verification, and add `snapshot_gradebook(cdp, course_id)` reading numeric values + Missing flags across all columns/students.
    3. Build `tools/schoology_push_ledger.py`:
       - `--section C|D|G` (or `--all`), `--dry-run` (default), `--apply`, `--snapshot`, `--rehydrate`, `--force-lower` (off by default).
       - Compares `ledger.json` against live Schoology snapshot; creates missing columns with auto-descriptions and places them in the `Assignments` materials folder; sets/clears Missing flags and pushes changed scores; updates `syncedScore`/`syncedMissing`/`schoologyAssignmentId` in `ledger.json` after verified persistence.
  - **Verification:** `pytest tests/test_schoology_sync_lib.py tests/test_schoology_push_ledger.py` (with mocked CDP); dry-run against one live Schoology course before `--apply`.

- [x] **Phase 5 — LaTeX Packet Map + Bulk PDF Scan Splitter & Anonymized Gemini Export**
  - **Owned files:** `tools/build_packet_map.py`, `tools/split_packet_scan.py`, `data/packet-maps/.gitkeep`, `tests/test_packet_map.py`.
  - **Tasks:**
    1. Build `tools/build_packet_map.py`: parses `../Lesson_planning/a2_<L>_fast.tex` (`\wspart{Try It ...}`, `\ans{...}{...}`, `% Teacher note:`, `\ixlrow`) and locates Try-It regions + page-1 Name box on compiled `a2_<L>_fast.pdf` (using `pypdf`/`pymupdf` or `pdftoppm` fallback — check installed Python PDF packages before choosing) to emit `data/packet-maps/<lesson>.json` (`a2-packet-map/v1`).
    2. Build `tools/split_packet_scan.py`: splits a bulk multi-student scanned PDF into per-student packets, crops the Name header + each Try-It box to PNGs under `roster-local/grading/evidence/<lesson>/<section>/`, and supports `--export-gemini-web` which creates an anonymized upload folder (`S01_TI5.png`, `S02_TI5.png`, ...) plus a local-only reverse map (`anonymize-map.json` in `roster-local/`) and `PROMPT.md` outputting `a2-tryit-vision/v1` JSON (so zero PII leaves the PC when using Gemini Web App).
    3. Wire `scripts/import-tryit-grades.mjs` to auto-resolve anonymized `S01..SNN` IDs back to real students via `anonymize-map.json` and embed local PNG crop paths in the Review UI.
  - **Verification:** `pytest tests/test_packet_map.py` and end-to-end test on `a2_1-1_fast.tex` / `a2_2-1_fast.tex`.

- [x] **Phase 6 — Granular Schoology Nudge & Screenshot Make-Up Triage Loop**
  - **Owned files:** `lib/a2-nudge-queue.mjs`, `scripts/schoology-nudges.mjs`, `tools/schoology_messages.py`, `tests/a2-nudge-queue.test.js`.
  - **Tasks:**
    1. Build `lib/a2-nudge-queue.mjs` + `scripts/schoology-nudges.mjs`:
       - Computes due-for-nudge items per section using C/D/G meeting days (`[1,2,4]`, `[1,3,5]`, `[2,3,4,5]`) and `America/New_York`:
         - Engagement IXL Missing after **≥ 1 subsequent class meeting** for that section.
         - Packet Try-It Missing **≥ 7 days after quiz/due date**.
       - Consolidates all nudgeable items for a student into **one** clear, polite Schoology message listing exact Try-Its and exact IXL codes + make-up instructions.
       - Suppresses repeat nudges within 7 days via `ledger.json -> nudges[]`.
       - Requires explicit teacher approval (`--preview` default; `--send` executes via CDP and logs timestamp).
    2. Build `tools/schoology_messages.py`: sends approved nudges via Edge CDP (`docs/SCHOOLOGY_DOM_NOTES.md` selectors) and reads recent Schoology inbox messages with make-up keywords/attachments into `roster-local/gradebook/makeup-inbox.json` so Phase 2 (`ixl-digest.mjs --verify-makeups`) can verify student claims against IXL in one pass.
  - **Verification:** `npx vitest run tests/a2-nudge-queue.test.js` (testing C/D/G meeting-day arithmetic, consolidation, and 7-day suppression) + mocked CDP send tests.

---

## 5. Repo Pitfalls & Existing Assets Reference

- **Reusable JS/Node modules:**
  - `roster-server/names-match.js` (`namesMatch`, `nameMatchScore` — handles diacritics, hyphenated names, 1-typo tolerance, one-to-one token matching).
  - `roster-server/district-grade.js` (`A2_CATEGORIES`, `A2_FEEDERS`, `quarterGradeDistrict`).
  - `scripts/plan-next-class.mjs` (Class Log daily Card/Deck publisher — Phase 2 emits zero-name summaries compatible with it).
- **Reusable curriculum & IXL data:**
  - `data/ixl-algebra2-skills.json` (395 Algebra 2 shortcut codes → skill names, strands, URLs).
  - `data/a2-lesson-skills.json` (lesson + example-level IXL mappings).
  - `data/a2-topic-assessments.json` (Savvas Topic Assessment item mappings).
  - `../Lesson_planning/a2_*_fast.tex` (uniform `\wspart{Try It ...}`, `\ans`, `% Teacher note:`, `\ixlrow` packet sources).
  - `tools/ixl/ixl_skill_status.py` (existing analytics JSON pull format `{"rows": {code: [{fn, ln, s, q}]}}`).
- **Known Windows & Schoology gotchas:**
  - **Timezone on Windows Python:** Windows CPython often lacks `tzdata` for `zoneinfo`. Reuse the `_eastern_offset_hours` fallback pattern from `tools/schoology_sync_section.py` for `America/New_York`.
  - **Hidden-window CDP typing:** Chromium drops `Input.dispatchKeyEvent` when the tab is hidden. `tools/schoology_ops.py` already calls `Page.bringToFront` + `Emulation.setFocusEmulationEnabled`; keep that pattern for any new Schoology write/message helper.
  - **Schoology datepicker format:** `add_assignment` expects `m/dd/yy`, not ISO `YYYY-MM-DD` (already handled in `schoology_ops.py`).
  - **Teacher secret precedence:** Always let `roster-server/.env` win over stale ambient `ROSTER_TEACHER_SECRET` environment variables (see `docs/a2-daily-engagement-spec.md`).
  - **Inherited test baseline:** Root `npx vitest run` has 6 known inherited failures listed in `A2_FORK_BASELINE.md`; `roster-server/` tests and `pytest tests/` at root must remain 100% green.
