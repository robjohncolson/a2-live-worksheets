# Gradebook ledger: Schoology column identity (a2 ledger)

Each ledger column (`roster-local/gradebook/ledger.json`, gitignored) carries two Schoology ids:

| field | meaning | stability |
|---|---|---|
| `schoologyNid` | the assignment **node id** (`/assignment/<nid>`) - the column's identity | stable (changes only if the assignment is deleted and recreated) |
| `schoologyAssignmentId` | the gradebook **grid index** (`data-x`, a 0-based column index) - how cells are read/written (`#grader-grid-cell-<idx>-<row>`, snapshot `cells["<uid>/<idx>"]`) | shifts when columns are added/deleted/reordered, so it is **refreshed on every pull** |

`schoologyAssignmentId` keeps its historical name and meaning (rename-free: existing ledgers, snapshots,
nid-maps and the push CLI keep working). `schoologyNid` is additive/optional (no schema bump).

## Where the nid lives on the grid (verified read-only on Period C, 2026-12-05)
Each `[role="columnheader"]` for an assignment has an action menu with links
`/assignment/<nid>`, `/assignment/edit/<course>/<nid>/basic`, `/grades/<course>/set/<nid>`,
`/assignment/delete/<nid>`. Join header to grid cells by `aria-colindex` (`data-x = aria-colindex - 4`).
The header `aria-label` is the clean assignment title (no grade tail).

## Match order (pull, `crossCheckSnapshot`)
1. `schoologyNid` == snapshot `nid`
2. normalised title (grade tail stripped; skipped if two ledger columns share it)
3. grid index (`schoologyAssignmentId`) - only if both sides' nids do not contradict

On a match the ledger gets the live grid index and nid (`gridIndexRefreshed`, `nidsBound`, `nidsRebound`
counters in the reconcile result). Schoology-only columns are imported as `SCH:<nid>` (never overwriting an
existing key); a column whose max points cannot be determined is **not** imported and is returned in
`needsReview`.

## Push
`plan_ledger_push` resolves the current grid index by nid, then title, then the stored index. After creating
a column, `apply_ledger_push` stores the nid in `schoologyNid` and resolves the live grid index from the
gradebook before writing cells.