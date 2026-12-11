---
name: grading-pipeline
description: Algebra 2 (Periods C, D, G) Schoology grading, IXL digest, Group Jam 100+1 scoring, Try-It vision import (Google Photos / Gemini Web App / PDF scans), Missing flags, rehydration & Grok Bot cross-check ledger, and Schoology nudges. Activate whenever the teacher pastes IXL scores, Gemini Web App JSON, packet scans, or asks about Schoology grades, missing work, cross-checking, or nudges.
---

# Algebra 2 Grading & Schoology Pipeline

Reference specs: `PLAN.md` (schemas & phases — **Phases 0–6 complete**), `docs/GEMINI_WEBAPP_TRYIT_PROMPT.md` (Google Photos prompt), `docs/SCHOOLOGY_DOM_NOTES.md` (live selectors), and `docs/grading-pipeline-guide.html` (teacher guide).

## Boot Checklist

1. Run `git log -n 10 --oneline` and `git status --short`.
2. Read `PLAN.md` if you need exact JSON field names (`a2-gradebook-ledger/v1`, `a2-ixl-ingest/v1`, `a2-tryit-vision/v1`, `a2-packet-map/v1`).
3. **Privacy:** Never commit, print, or log student names, scores, screenshots, or anything inside `roster-local/`.
4. **Safety gates:** Never lower an existing grade without `--force-lower`, and never run live Schoology `--apply` / `--send` or `git push` without explicit teacher sign-off in the current session (and never push/deploy during C, D, or G blocks).

## Locked-In Grading Policy (Periods C, D, G — Option A)

| Category (Weight / Qtr Min) | Item | Points | Due & Missing Rule | Make-Up / Replacement |
|---|---|---:|---|---|
| **Engagement** (10%, min 10) | Daily IXL (`ixl_engagement`: Web/Group Jam or skill) | **100** | Same class day. Missed/unsatisfactory -> **Missing immediately** (0). | Live Group Jam = `100 + 1/correct`. Missed Group Jam make-up: **SmartScore >= 60 -> 90/100** (90% of maxPoints, rounded) after verification on IXL; clears Missing. Skill-practice homework make-up: **SmartScore >= 60 -> 100/100**. Nudge after **next class meeting**. |
| **Assignments** (40%, min 10) | Packet **Try-It** (`try_it`: **1 column per Try-It**) | **10** | Section's **quiz date**. Unsubmitted/blank -> **Missing immediately** (0). | Graded on accuracy + depth of work. Always improvable; never lowers grade. Nudge **7 days** after quiz date. |
| **Assignments** (40%, min 10) | **Promoted IXL** (`ixl_assignment`: **only** on explicit teacher call) | **10** | Section's chosen due date. Missed -> **Missing immediately** (0). | **SmartScore >= 70 -> 10/10**. Never auto-promote from Engagement. |
| **Assessments** (50%, min 4) | **Lesson Quiz** (`quiz`) / **Unit Assessment** (`topic_assessment`) | **20 / 100** | Quiz / unit test date. | Mapped IXL skill(s) + screenshot -> verified on IXL -> **full replacement** up to 100%. |

- **Sections & Meeting Days:** `C` (`8537065947`, Mon/Tue/Thu `[1,2,4]`), `D` (`8537065922`, Mon/Wed/Fri `[1,3,5]`), `G` (`8537065934`, Tue/Wed/Thu/Fri `[2,3,4,5]`).
- **"No Naked Missing" Rule:** Every Engagement or Promoted IXL column (whether created by scripts or Grok Bot) MUST include the 3-letter IXL code in its title AND a direct clickable `<a href="https://www.ixl.com/...">` link + SmartScore make-up steps in its Schoology description (and in every nudge message). Never assign Missing (0) on an unlinked Group Jam column.
- **Book of Record:** **Schoology** is primary; `roster-local/gradebook/ledger.json` is the local backup, evidence store, and rehydration source. Manual edits you make in Schoology after a sync are preserved (`teacherPinned: true`) and generalized via preference learning.
- **Timezone:** Always evaluate dates in `America/New_York`.

## Agent Playbooks (Use These Exact Commands)

1. **Teacher pastes raw IXL scores (CSV, TSV, copied table, Group Jam `4/6` fractions, or analytics JSON):**
   - Save raw input under `roster-local/ixl/<date>-<S>-<CODE>.csv` (or `.json`).
   - Skill practice (SmartScore >= 60 -> 100/100): `node scripts/ixl-digest.mjs --input <file> --code <CODE> --section <C|D|G> --date <YYYY-MM-DD> --commit`
   - Live Group Jam (`100 + 1/correct`, non-starters Missing): `node scripts/ixl-digest.mjs --input <file> --code <CODE> --section <C|D|G> --date <YYYY-MM-DD> --mode group-jam --commit`
   - Missed Group Jam later at SmartScore >= 60: same `--mode group-jam` command; awards **90/100** (90% of maxPoints, rounded) and never lowers a cell already at or above that.
   - Promoted Assignment IXL (explicit teacher call, SmartScore >= 70 -> 10/10): add `--mode assignment`.
   - Report the zero-name summary, Promotion Watch status (only recommend promotion if median < 55 or >40% below 60), Topic Assessment items at risk, and any unmatched/ambiguous names for `roster-local/ixl-aliases.json` (never guess ties).
2. **Teacher asks for a Google Photos / Gemini Web App Try-It prompt:**
   - Run: `node scripts/build-tryit-prompt.mjs --lesson <L> --section <C|D|G> --date <YYYY-MM-DD> [--album "..."]`
   - Automatically extracts Try-It answer keys from `../Lesson_planning/a2_<L>_fast.tex` (or `data/packet-maps/<L>.json`).
3. **Teacher pastes Gemini Web App `a2-tryit-vision/v1` JSON:**
   - Save JSON under `roster-local/grading/inbox/`, then build the exception-first Review UI:
     `node scripts/import-tryit-grades.mjs --input <file.json>`
   - After teacher reviews and exports approved JSON:
     `node scripts/import-tryit-grades.mjs --commit <approved.json>`
4. **Teacher provides a bulk scanned packet PDF:**
   - Build map once per lesson: `python tools/build_packet_map.py --lesson <L>`
   - Split & export anonymized crops (`S01_TI<n>.png`, local reverse map in `DO_NOT_UPLOAD_anonymize-map.json`):
     `python tools/split_packet_scan.py --scan <scan.pdf> --map data/packet-maps/<L>.json --section <C|D|G> --date <YYYY-MM-DD> --out-dir roster-local/grading/evidence/<L>-<S> --export-gemini-web roster-local/grading/exports/<L>-<S>`
5. **Dual-Entry Cross-Check (Grok Bot visual Schoology entries <-> Scripts ledger) & Schoology Push:**
   - Audit quarter minimums (`4 / 10 / 10`): `node scripts/a2-gradebook.mjs audit-minimums`
   - Snapshot live Schoology (e.g. after Grok Bot enters grades visually):
     `python tools/schoology_push_ledger.py --section <C|D|G> --snapshot roster-local/gradebook/snapshot-<S>-<date>.json`
   - Cross-check & flag mismatches or scale drift (`10` vs `100`):
     `node scripts/a2-gradebook.mjs cross-check --section <C|D|G> --snapshot roster-local/gradebook/snapshot-<S>-<date>.json --out roster-local/gradebook/crosscheck-<S>.json [--absorb]`
   - Dry-run push (always run first): `python tools/schoology_push_ledger.py --section <C|D|G|ALL> --dry-run`
   - Live selector check (read-only): `python tools/schoology_push_ledger.py --section <C|D|G> --discover-dom`
   - Live push / rehydrate (requires explicit teacher approval): `--apply`, `--rehydrate`.
6. **Teacher asks to nudge missing work or verify screenshot make-ups:**
   - Preview consolidated nudges: `node scripts/schoology-nudges.mjs --section ALL --date <YYYY-MM-DD>`
   - Dry-run / send via CDP (requires explicit teacher sign-off): `python tools/schoology_messages.py --send roster-local/gradebook/nudges-<date>.json --dry-run` (omit `--dry-run` only when approved, then run `node scripts/schoology-nudges.mjs --record-sent <sent.json>`).
   - Triage incoming make-up messages + verify against IXL: `python tools/schoology_messages.py --triage-file <msgs.json> --out <claims.json>` then `node scripts/ixl-digest.mjs ... --verify-makeups <claims.json> --commit`.
7. **Two-Way Sync & Preference Learning (Schoology -> Ledger -> Future Defaults):**
   - Pull live Schoology edits after making manual changes in Schoology (`pull` imports new Schoology columns, honors and pins cell overrides so automated scripts never clobber them, flags concurrent conflicts, and learns recurring patterns after `minObservations: 2`; add `--auto-activate` to adopt immediately):
     `node scripts/a2-gradebook.mjs pull --section <C|D|G> --snapshot roster-local/gradebook/snapshot-<S>-<date>.json --out roster-local/gradebook/pull-<S>-<date>.json`
   - Inspect, approve, reject, or set rules explicitly (`nonStarterPolicy`, `jamScoring`, `titleStyle`, `category`, `maxPoints`, `scoreFloor`):
     `node scripts/a2-gradebook.mjs preferences [--approve <ruleId> | --reject <ruleId> | --set --kind <kind> --key <key> --value <val> [--section <S>]]`
   - Guardrails: single-column IXL promotions to `Assignments` (10 pts) do not change global `ixl_engagement` defaults; `scoreFloor` signals stay `suggested` until explicitly approved.
