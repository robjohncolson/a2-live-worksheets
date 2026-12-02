---
name: grading-pipeline
description: Algebra 2 (Periods C, D, G) Schoology grading, IXL digest, Try-It vision import, packet scan cropping, and nudge pipeline. Read PLAN.md before acting.
---

# Algebra 2 Grading & Schoology Pipeline

Use this skill when ingesting IXL results, grading packet Try-Its (Google Photos / Gemini Web App or PDF scans), auditing quarter minimums, pushing to Schoology, or sending missing-work nudges for Periods C, D, and G.

## Boot Checklist

1. Run `git log -n 15 --oneline` and `git status --short`.
2. Read `PLAN.md` for canonical schemas (`a2-gradebook-ledger/v1`, `a2-ixl-ingest/v1`, `a2-tryit-vision/v1`, `a2-packet-map/v1`) and current milestone status.
3. Never commit, print, or log student names, scores, screenshots, or anything in `roster-local/`.
4. Never push, deploy, or run live Schoology `--apply` / `--send` without explicit teacher sign-off in the current session.

## Locked-In Grading Policy (Periods C, D, G)

- **Sections & Schoology Courses:**
  - `C` (`8537065947`): Mon/Tue/Thu (`[1, 2, 4]`)
  - `D` (`8537065922`): Mon/Wed/Fri (`[1, 3, 5]`)
  - `G` (`8537065934`): Tue/Wed/Thu/Fri (`[2, 3, 4, 5]`)
- **Engagement (10%, min 10/qtr):** Daily IXL (`10` pts, same-day due). Missed/unsatisfactory = **Missing immediately** (0). Homework make-up: **SmartScore >= 60 -> 10/10** after teacher/agent verification on IXL. Nudge after the **next class meeting** for that section.
- **Assignments (40%, min 10/qtr):**
  - **1 Schoology column per Try-It = 10 pts each** (graded on accuracy + depth of work, due on section's quiz date, unsubmitted = **Missing immediately**, always improvable, nudge **7 days** after quiz date).
  - **Promoted IXL** (only on explicit teacher call when skills are low): `10` pts, **SmartScore >= 70 -> 10/10**.
- **Assessments (50%, min 4/qtr):** Lesson Quiz (`20` pts) & Unit Assessment (`100` pts). Make-up = **full replacement** up to 100% upon verified IXL make-up.
- **Never lower a grade automatically:** Existing higher numeric grades are protected unless `--force-lower` is explicitly requested.
- **Dates:** Always evaluate dates in `America/New_York`.

## Primary CLI Entrypoints

- `node scripts/a2-gradebook.mjs init|upsert-column|set-score|audit-minimums|export-plan`
- `node scripts/ixl-digest.mjs --input ... --code ... --section C|D|G --date YYYY-MM-DD [--commit]`
- `node scripts/build-tryit-prompt.mjs --lesson 2-1 --section C --date YYYY-MM-DD`
- `node scripts/import-tryit-grades.mjs --input ... --roster ...` / `--commit ...`
- `python tools/schoology_push_ledger.py --section C --dry-run`
- `python tools/build_packet_map.py --lesson 2-1` / `python tools/split_packet_scan.py ...`
- `node scripts/schoology-nudges.mjs --section C --date YYYY-MM-DD` / `python tools/schoology_messages.py`
