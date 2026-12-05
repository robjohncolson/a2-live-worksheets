#!/usr/bin/env node
// One-time repair of roster-local/gradebook/ledger.json column metadata (2026-12-05).
//
//   node tools/repair_ledger_2026-12-05.mjs [--ledger <path>]            # DRY RUN (default, read-only)
//   node tools/repair_ledger_2026-12-05.mjs [--ledger <path>] --apply    # backup first, then write
//
// What it repairs (COLUMN METADATA ONLY -- cells/students/preferences are never read for output
// and never modified):
//   1. title / syncedTitle carrying a leaked ", <grade> out of N points[, Missing]" tail -> stripped
//   2. maxPoints / syncedMaxPoints that disagree with the N recovered from that tail
//      (e.g. a 3-point column stored as 100 because the importer fell back to the kind default)
//   3. the same leaked ", <grade> out of N points" fragment inside the LOCAL description text (the
//      description was built from the leaky title). Only that fragment is removed; the rest of the
//      description is untouched. This edits the ledger copy only -- it does not touch Schoology.
// What it only REPORTS (never changes): duplicate schoologyNid, duplicate grid index per section,
//   columns without a schoologyNid.
//
// Safety: --apply first copies the ledger to <dir>/ledger.backup-2026-12-05-pre-repair.json using an
// exclusive create and REFUSES (exit 2, nothing written) if that backup already exists. The diff
// printed is column-level only (section/columnKey field old -> new); no student fields are printed.

import { copyFileSync, constants, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseGradeTail } from '../lib/a2-gradebook-store.mjs';

// ", 0 out of 3 points" (optionally followed by ", Missing") anywhere inside a text blob.
const LEAKED_FRAGMENT_RE = /,\s*(?:\d+(?:\.\d+)?|--|\u2014)?\s*out of\s+\d+(?:\.\d+)?\s+points?(?:\s*,\s*(?:missing|excused|incomplete|exempt|late))*/gi;

export function stripLeakedFragments(text) {
  return String(text ?? '').replace(LEAKED_FRAGMENT_RE, '');
}

export const BACKUP_NAME = 'ledger.backup-2026-12-05-pre-repair.json';

/** Pure: compute column-level changes + report-only findings. Does not mutate `ledger`. */
export function planRepair(ledger) {
  const changes = []; // { id, field, from, to }
  const findings = []; // { id, issue }
  const columns = ledger?.columns || {};
  const nidSeen = new Map();
  const idxSeen = new Map();

  for (const [id, col] of Object.entries(columns)) {
    const t = parseGradeTail(col.title);
    const s = col.syncedTitle != null ? parseGradeTail(col.syncedTitle) : null;
    if (t.points != null) changes.push({ id, field: 'title', from: col.title, to: t.title });
    if (s && s.points != null) {
      changes.push({ id, field: 'syncedTitle', from: col.syncedTitle, to: s.title });
    }
    const tailPoints = t.points ?? s?.points ?? null;
    if (tailPoints != null) {
      if (Number(col.maxPoints) !== tailPoints) changes.push({ id, field: 'maxPoints', from: col.maxPoints, to: tailPoints });
      if (col.syncedMaxPoints != null && Number(col.syncedMaxPoints) !== tailPoints) {
        changes.push({ id, field: 'syncedMaxPoints', from: col.syncedMaxPoints, to: tailPoints });
      }
    }
    if (col.description) {
      const cleaned = stripLeakedFragments(col.description);
      if (cleaned !== col.description) changes.push({ id, field: 'description', from: col.description, to: cleaned });
    }
    if (!col.schoologyNid) findings.push({ id, issue: 'no schoologyNid' });
    if (col.schoologyNid) {
      const k = `${col.section}|${col.schoologyNid}`;
      if (nidSeen.has(k)) findings.push({ id, issue: `duplicate schoologyNid ${col.schoologyNid} (also ${nidSeen.get(k)})` });
      else nidSeen.set(k, id);
    }
    if (col.schoologyAssignmentId != null && col.schoologyAssignmentId !== '') {
      const k = `${col.section}|${col.schoologyAssignmentId}`;
      if (idxSeen.has(k)) findings.push({ id, issue: `duplicate grid index ${col.schoologyAssignmentId} (also ${idxSeen.get(k)})` });
      else idxSeen.set(k, id);
    }
  }
  return { changes, findings };
}

/** Pure: apply `changes` to a deep copy of the ledger. */
export function applyChanges(ledger, changes, nowIso = new Date().toISOString()) {
  const next = JSON.parse(JSON.stringify(ledger));
  for (const c of changes) next.columns[c.id][c.field] = c.to;
  if (changes.length) next.updatedAt = nowIso;
  return next;
}

function detectIndent(text) {
  const m = text.match(/^\{\r?\n([ \t]+)"/);
  return m ? m[1] : 2;
}

export function runRepair({ ledgerPath, apply = false, log = console.log, nowIso } = {}) {
  const path = resolve(ledgerPath);
  const backupPath = join(dirname(path), BACKUP_NAME);
  const text = readFileSync(path, 'utf8');
  const ledger = JSON.parse(text);
  const { changes, findings } = planRepair(ledger);

  log(`mode: ${apply ? 'APPLY' : 'DRY RUN (no files written)'}`);
  log(`ledger: ${path}`);
  log(`columns: ${Object.keys(ledger.columns || {}).length}   backup would be: ${backupPath}${existsSync(backupPath) ? '   [ALREADY EXISTS -- --apply will refuse]' : ''}`);
  log(`planned column changes: ${changes.length}`);
  for (const c of changes) {
    if (c.field === 'description') {
      // Descriptions are long HTML: show only what is removed, not the whole blob.
      const removed = String(c.from).match(LEAKED_FRAGMENT_RE) || [];
      log(`  ${c.id}  description: remove ${removed.map((r) => JSON.stringify(r)).join(' + ')} (${String(c.from).length} -> ${String(c.to).length} chars)`);
    } else {
      log(`  ${c.id}  ${c.field}: ${JSON.stringify(c.from)} -> ${JSON.stringify(c.to)}`);
    }
  }
  log(`report-only findings: ${findings.length}`);
  for (const f of findings) log(`  ${f.id}  ${f.issue}`);

  if (!apply) return { applied: false, changes, findings, backupPath };
  if (existsSync(backupPath)) {
    log(`REFUSING: backup already exists (${backupPath}). Move it aside deliberately and re-run; nothing was written.`);
    return { applied: false, refused: true, changes, findings, backupPath };
  }
  if (!changes.length) {
    log('nothing to change; no backup or write made.');
    return { applied: false, changes, findings, backupPath };
  }
  copyFileSync(path, backupPath, constants.COPYFILE_EXCL); // exclusive: fails if it appeared meanwhile
  const next = applyChanges(ledger, changes, nowIso);
  const tmp = `${path}.repair-tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, detectIndent(text)) + (text.endsWith('\n') ? '\n' : ''), 'utf8');
  renameSync(tmp, path);
  log(`applied ${changes.length} changes. backup: ${backupPath}`);
  return { applied: true, changes, findings, backupPath };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const i = process.argv.indexOf('--ledger');
  const ledgerPath = i >= 0 ? process.argv[i + 1] : 'roster-local/gradebook/ledger.json';
  try {
    const r = runRepair({ ledgerPath, apply: process.argv.includes('--apply') });
    process.exit(r.refused ? 2 : 0);
  } catch (e) {
    console.error(`repair failed: ${e.message}`);
    process.exit(1);
  }
}