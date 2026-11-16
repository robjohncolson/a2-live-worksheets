---
name: commit
description: "Commit, and push only with the teacher's sign-off, in this shared dirty tree (Algebra 2). Use when the teacher says 'commit', 'push', or 'commit and push'."
---

# Commit and push (Algebra 2)

The working tree is shared and usually holds the teacher's unpublished work. Never `git stash`,
`git reset --hard`, `git checkout -- <file>`, `git add -A` or `git add .`.

## Commit
1. `git status -sb`. List only the files YOU changed this session.
2. Untracked assets you reference must be committed with the code that uses them.
3. Never commit `.env`, credentials, `roster-local/` (summaries, plans, tomorrow notes), or anything naming a student.
4. Edited content or plan data? Run the builds `CLAUDE.md` names for that file (year plan, sync-server-shared, roadmap, work manifest, lesson skills). Any Desk/JS/CSS/content change: `node scripts/bump-build.mjs`.
5. Tests: `npx vitest run` at root (only the inherited failures in `A2_FORK_BASELINE.md` may fail), `npm test` in `roster-server/` if you touched it.
6. `git add <each path>`, then `git diff --cached` and read every line. Anything not yours: unstage it.
7. Message: one or two plain sentences on why, matching `git log --oneline -5`.

## Push (only after the teacher says to push, in this session)
1. Not during a C, D or G block.
2. `git fetch origin` then `git status -sb`: ahead only. If behind, stop and tell the teacher; never force-push.
3. `touch "$(git rev-parse --git-dir)/PUSH_APPROVED"` then `git push origin main` (the hook deletes the sentinel). Never `--no-verify`.
4. A roster-server change is NOT live until deployed: `railway up . --path-as-root --detach --service a2-live-worksheets` from `roster-server/`, only with the teacher's OK. Then check `/health`.
5. `gh run list -L 2` and report the hash and CI result.
