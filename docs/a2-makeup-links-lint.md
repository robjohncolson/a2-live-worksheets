# A2 make-up links: rules, templates, lint, apply gate

Branch `makeup-links-lint` (2026-12-05). Read-only checks. Nothing here writes to Schoology.

## Pieces

| File | What it is |
|---|---|
| `data/grading-rules.json` | Versioned, decided grading rules. Each has `id`, `decidedOn`, `decidedBy`, a one-line `reason`, and checkable `params`. Code enforces these; AI is only for undecided questions. |
| `data/a2-lesson-skills.json` → `quizMakeup` | Per-lesson quiz make-up picks (codes, threshold 60, rule `all`, no partial credit, per-section taken dates and Make-up Pages). Only 2-1 is recorded (averaged SmartScore rule, raise only). Lessons without a pick are reported (L14), never guessed. |
| `tools/grading_rules.py` | Loads and validates rules and picks; `blocks_now()` for the class-block window. |
| `tools/makeup_templates.py` | Deterministic titles, quiz descriptions and Make-up Page bodies. The same inputs give byte-identical output in C, D and G. The only per-section facts are the taken date and the Make-up Page link. Links use Schoology's stored attribute order (`target` before `rel`), so live text compares byte for byte. |
| `tools/schoology_inventory.py` | READ-ONLY inventory: assignment edit forms (title, points, category, due date, description), Make-up Pages, and Q2 `Make-up:` pages. Pages are fetched with credentialed GETs via CDP `Network.loadNetworkResource` for an existing Schoology tab, then parsed in-page with no clicks, typing or navigation. Works when Edge has the tab asleep. Never launches Edge. Writes `roster-local/gradebook/lint/inventory-<stamp>.json`. Prints counts only. |
| `tools/makeup_links_lint.py` | Lint, checks L1–L15 plus RULE checks and template drift. Exit 0 = no HIGH, 1 = HIGH, 2 = inputs unreadable. |
| `tools/schoology_push_ledger.py` | Preflight in dry runs (report only) and the hard gate on `--apply`. |

## Checks

HIGH (blocks an apply for that section; `ALL` blocks every section):
- L1: an IXL item or quiz has no ixl.com link
- L2: quiz links differ from the recorded pick
- L3: sections disagree on a quiz's skill set
- L4: more than 3 skills
- L5: a dead IXL URL (404 etc.)
- L6: a Make-up Page linked from a quiz has no IXL link or the wrong skills

MED: L5 403/429/unreachable; L6 page drift or a `Make-up:` page with no IXL link; L7 wording (missing "SmartScore 60", "all N", partial-credit wording, link-text code ≠ slug, template drift); L8 unknown slug; L14 no recorded pick; L15 inventory older than 24 h; RULE points, category, or no-naked-missing.

LOW/INFO: L9 blank due date; L10 snapshot, ledger and inventory disagree; L11 title forms; L12 ledger descriptions without links; L13 Web Jam skill sets differ; L16 Schoology due date differs from the ledger (read-only; never written automatically).

L7 (MED): a recorded quiz pick must use the averaged make-up wording (average of SmartScores, out of 60, up to 100%, only if higher). For a single skill, the older 'a lower SmartScore counts as that score out of 60' wording is equivalent and is not flagged. Quizzes with no recorded pick (L14) are not guessed.

## CLI (from the checkout root, system `python`)

```
python tools/schoology_inventory.py --section ALL            # counts only; needs Edge on 9223 with a Schoology tab
python tools/makeup_links_lint.py --json --write-report      # latest inventory + ledger + snapshot
python tools/makeup_links_lint.py --section C --no-url-check # offline
```

## Apply gate (`schoology_push_ledger.py --apply`, both `--raises-only` and manual)

Order:
1. **Class block** (rule `apply-window`, bell table from `lib/class-log-health.js`). The apply is refused with exit 4, `class_block_in_progress`.
2. **Make-up lint** with URL checks. A HIGH for a section (or `ALL`) refuses that section (`makeup_lint_blocked`, exit 3); other sections still run. If the lint can't run (no inventory, bad pick file), everything is refused (exit 3, `makeup_lint_unavailable`, fail closed). A blocked run never opens Edge and never rewrites the ledger.

Dry runs always include `"makeupLint"` (no URL checks) and never block.

Overrides (CLI only, never passed by the bridge; use only with Robert's explicit OK for that run):
- `--skip-makeup-lint`: apply despite lint failures; the output records `makeupLintSkipped: true`.
- `--allow-during-class`: apply inside a class block.
- `--makeup-lint-no-urls`: skip L5 in the apply preflight (offline).
- `--makeup-inventory PATH`: lint a specific inventory file.

## Bridge live-ops (athena-bridge branch `live-ops-inventory`)

```
run_live_op(project="algebra2-live-worksheet", op="inventory",   section="ALL")   # counts; section C/D/G also returns that section's teacher text
run_live_op(project="algebra2-live-worksheet", op="makeup_lint", section="ALL")   # counts by check, findings (titles + messages), template diffs
```
`makeup_lint` exit 1 → `error_code: makeup_lint_high`. `push_apply` exit 3 → `makeup_lint_blocked`, exit 4 → `class_block_in_progress`. Teacher text passes a roster-name guard and is withheld if no roster CSV is on disk.

3:30 order (raises-only, automatic): `snapshot` → `inventory` ALL → `makeup_lint` ALL (reports drift) → `pull` C/D/G → `ixl_upload` + `ixl_digest` (when there's a CSV) → `push_apply` C/D/G with `apply_mode="makeup_raises"` (gated as above).

## TODO / open decisions
- Block times use the weekly bell table only. Server-side overrides and days off aren't consulted (`TODO_overrides` in the rule).
- `incomplete-is-missing` is recorded and pinned by a test but not enforced by the lint.
- 2-2 has no recorded quiz make-up pick (L14), and its live text uses partial-credit wording, which conflicts with the no-partial rule (L7).
- Group Jam descriptions are checked by rule (link, code, "SmartScore 60"), not by byte template: the live formats differ, and the canonical jam format isn't decided.
