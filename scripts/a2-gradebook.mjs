#!/usr/bin/env node
// CLI for managing the local Algebra 2 gradebook & rehydration store (roster-local/gradebook/ledger.json).
// Usage:
//   node scripts/a2-gradebook.mjs init [--ledger PATH]
//   node scripts/a2-gradebook.mjs upsert-column --section C --key TI:2-1:5 --title "2-1 Try It 5" --kind try_it --due 2026-12-04 [--lesson 2-1] [--try-it 5] [--ixl KQL,URV] [--ledger PATH]
//   node scripts/a2-gradebook.mjs set-score --section C --key TI:2-1:5 --user u1 --score 8 [--missing] [--source manual] [--evidence-ref IMG_1.jpg] [--force-lower] [--ledger PATH]
//   node scripts/a2-gradebook.mjs audit-minimums [--quarter Q2] [--ledger PATH]
//   node scripts/a2-gradebook.mjs export-plan --section C [--ledger PATH] [--json]
//   node scripts/a2-gradebook.mjs cross-check --section C --snapshot SNAP.json [--uid-map MAP.json] [--out DIFF.json] [--absorb] [--ledger PATH]
//   node scripts/a2-gradebook.mjs pull --section C --snapshot SNAP.json [--uid-map MAP.json] [--out REPORT.json] [--auto-activate] [--prefer-schoology] [--no-import-columns] [--no-learn] [--dry-run] [--ledger PATH]
//        [--inventory PATH|latest] [--inventory-max-age-hours N] [--no-due-dates]
//        pull also carries Schoology due dates (from the newest fresh read-only inventory, default) into column dueDate.
//   node scripts/a2-gradebook.mjs preferences [--approve RULE_ID] [--reject RULE_ID] [--set --kind K --key KEY --value VAL [--section S]] [--ledger PATH]
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_LEDGER_PATH,
  absorbSnapshotIntoLedger,
  auditQuarterMinimums,
  computeSyncPlan,
  createEmptyLedger,
  createEmptyPreferences,
  crossCheckSnapshot,
  dueDatesFromInventory,
  loadLedger,
  reconcileFromSchoology,
  saveLedger,
  setCellScore,
  setExplicitPreference,
  setPreferenceRuleStatus,
  upsertColumn,
} from '../lib/a2-gradebook-store.mjs';

export function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return flags;
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  return { command, flags: parseFlags(rest) };
}

/**
 * Find the Schoology due dates for a pull: an explicit --inventory PATH, or (default / "latest") the newest
 * inventory-*.json next to the ledger (roster-local/gradebook/lint) captured within the max age (24 h).
 * Never throws and never fabricates: returns { dueDates, source, skipped } with a reason when unavailable.
 */
export function loadInventoryDueDates(flags, ledgerPath, section, now = new Date()) {
  if (flags['no-due-dates']) return { dueDates: {}, source: null, skipped: 'disabled' };
  const maxAgeHours = Number(flags['inventory-max-age-hours']) > 0 ? Number(flags['inventory-max-age-hours']) : 24;
  let file = typeof flags.inventory === 'string' && flags.inventory !== 'latest' ? flags.inventory : null;
  const explicit = Boolean(file);
  if (!file) {
    const dir = join(dirname(ledgerPath), 'lint');
    const names = existsSync(dir)
      ? readdirSync(dir).filter((n) => /^inventory-.*\.json$/.test(n)).sort()
      : [];
    if (!names.length) return { dueDates: {}, source: null, skipped: 'no-inventory' };
    file = join(dir, names[names.length - 1]);
  }
  let inv;
  try {
    inv = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return { dueDates: {}, source: basename(file), skipped: 'unreadable' };
  }
  if (!explicit) {
    const when = Date.parse(inv?.capturedAt || '');
    if (!Number.isFinite(when)) return { dueDates: {}, source: basename(file), skipped: 'no-capture-time' };
    if (now.getTime() - when > maxAgeHours * 3600 * 1000) return { dueDates: {}, source: basename(file), skipped: 'stale' };
  }
  return { dueDates: dueDatesFromInventory(inv, section), source: basename(file), skipped: null };
}

function parsePrefValue(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null') return null;
  if (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))) {
    return Number(raw);
  }
  if (typeof raw === 'string' && (raw.trim().startsWith('{') || raw.trim().startsWith('['))) {
    try { return JSON.parse(raw); } catch { /* fall through to string */ }
  }
  return raw;
}

export function runCli(argv = process.argv.slice(2)) {
  const { command, flags } = parseArgs(argv);
  const ledgerPath = flags.ledger || DEFAULT_LEDGER_PATH;

  if (!command || flags.help) {
    console.log('Usage: node scripts/a2-gradebook.mjs <init|upsert-column|set-score|audit-minimums|export-plan|cross-check|pull|preferences> [options]');
    return { ok: true };
  }

  if (command === 'init') {
    const ledger = loadLedger(ledgerPath);
    saveLedger(ledger, ledgerPath);
    console.log(JSON.stringify({ ok: true, ledgerPath, columns: Object.keys(ledger.columns).length, cells: Object.keys(ledger.cells).length }));
    return { ok: true, ledgerPath };
  }

  if (command === 'upsert-column') {
    const ledger = loadLedger(ledgerPath);
    const ixlCodes = typeof flags.ixl === 'string' ? flags.ixl.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    const res = upsertColumn(ledger, {
      section: flags.section,
      columnKey: flags.key,
      title: flags.title,
      kind: flags.kind,
      dueDate: flags.due,
      lesson: flags.lesson ?? null,
      tryIt: flags['try-it'] != null ? Number(flags['try-it']) : null,
      ixlCodes,
      description: typeof flags.description === 'string' ? flags.description : undefined,
      schoologyAssignmentId: typeof flags['schoology-id'] === 'string' ? flags['schoology-id'] : undefined,
    });
    saveLedger(res.ledger, ledgerPath);
    console.log(JSON.stringify({ ok: true, created: res.created, columnKey: res.column.columnKey, section: res.column.section, category: res.column.category, maxPoints: res.column.maxPoints }));
    return res;
  }

  if (command === 'set-score') {
    const ledger = loadLedger(ledgerPath);
    const evidence = typeof flags['evidence-ref'] === 'string'
      ? [{ type: flags['evidence-type'] || 'manual', ref: flags['evidence-ref'] }]
      : [];
    const res = setCellScore(ledger, {
      section: flags.section,
      columnKey: flags.key,
      username: flags.user,
      score: flags.missing ? 0 : Number(flags.score),
      missing: Boolean(flags.missing),
      source: flags.source || 'manual',
      evidence,
      forceLower: Boolean(flags['force-lower']),
    });
    if (res.changed) saveLedger(res.ledger, ledgerPath);
    console.log(JSON.stringify({
      ok: true,
      changed: res.changed,
      blockedLower: res.blockedLower,
      score: res.cell.score,
      missing: res.cell.missing,
    }));
    return res;
  }

  if (command === 'audit-minimums') {
    const ledger = loadLedger(ledgerPath);
    const report = auditQuarterMinimums(ledger, {
      quarter: typeof flags.quarter === 'string' ? flags.quarter : null,
    });
    console.log(JSON.stringify(report, null, 2));
    return report;
  }

  if (command === 'export-plan') {
    const ledger = loadLedger(ledgerPath);
    const plan = computeSyncPlan(ledger, { section: flags.section });
    if (flags.json) {
      console.log(JSON.stringify(plan, null, 2));
    } else {
      console.log(JSON.stringify({
        section: plan.section,
        columnsToCreate: plan.columnsToCreate.length,
        columnsExistingCount: plan.columnsExistingCount,
        cellsToPush: plan.cellsToPush.length,
        cellsUnchanged: plan.cellsUnchanged,
      }));
    }
    return plan;
  }

  if (command === 'cross-check') {
    if (typeof flags.snapshot !== 'string') {
      throw new Error('--snapshot <file.json> is required for cross-check');
    }
    const ledger = loadLedger(ledgerPath);
    const snapshot = JSON.parse(readFileSync(flags.snapshot, 'utf8'));
    const uidMap = typeof flags['uid-map'] === 'string' && existsSync(flags['uid-map'])
      ? JSON.parse(readFileSync(flags['uid-map'], 'utf8'))
      : {};
    let report = crossCheckSnapshot(ledger, snapshot, { section: flags.section, uidMap });
    let absorbCounts = null;
    if (flags.absorb) {
      const absorbed = absorbSnapshotIntoLedger(ledger, snapshot, { section: flags.section, uidMap });
      saveLedger(absorbed.ledger, ledgerPath);
      absorbCounts = absorbed.counts;
      report = crossCheckSnapshot(absorbed.ledger, snapshot, { section: flags.section, uidMap });
    }
    if (typeof flags.out === 'string') {
      mkdirSync(dirname(flags.out), { recursive: true });
      writeFileSync(flags.out, JSON.stringify({ report, absorbCounts }, null, 2) + '\n', 'utf8');
    }
    // Print counts only to stdout — never expose student names/usernames.
    console.log(JSON.stringify({
      ok: report.ok,
      section: report.section,
      matchesCount: report.matchesCount,
      mismatchesCount: report.mismatches.length,
      scaleDriftCount: report.scaleDrift.length,
      teacherOverridesCount: (report.teacherOverrides || []).length,
      columnOverridesCount: (report.columnOverrides || []).length,
      concurrentConflictsCount: (report.concurrentConflicts || []).length,
      onlyInSchoologyCols: report.onlyInSchoology.columns.length,
      onlyInSchoologyCells: report.onlyInSchoology.cells.length,
      onlyInLedgerCols: report.onlyInLedger.columns.length,
      onlyInLedgerCells: report.onlyInLedger.cells.length,
      ...(absorbCounts ? { absorbCounts } : {}),
      ...(typeof flags.out === 'string' ? { out: flags.out } : {}),
    }));
    return { report, absorbCounts };
  }

  if (command === 'pull') {
    if (typeof flags.snapshot !== 'string') {
      throw new Error('--snapshot <file.json> is required for pull');
    }
    const ledger = loadLedger(ledgerPath);
    const snapshot = JSON.parse(readFileSync(flags.snapshot, 'utf8'));
    const uidMap = typeof flags['uid-map'] === 'string' && existsSync(flags['uid-map'])
      ? JSON.parse(readFileSync(flags['uid-map'], 'utf8'))
      : {};
    const dryRun = Boolean(flags['dry-run']);
    const dueInfo = loadInventoryDueDates(flags, ledgerPath, flags.section);
    const result = reconcileFromSchoology(ledger, snapshot, {
      section: flags.section,
      dueDates: dueInfo.dueDates,
      uidMap,
      importNewColumns: !flags['no-import-columns'],
      preferSchoologyOnConflict: Boolean(flags['prefer-schoology']),
      autoLearn: !flags['no-learn'],
      autoActivate: Boolean(flags['auto-activate']),
    });
    if (!dryRun) {
      saveLedger(result.ledger, ledgerPath);
    }
    if (typeof flags.out === 'string') {
      mkdirSync(dirname(flags.out), { recursive: true });
      writeFileSync(flags.out, JSON.stringify({
        dryRun,
        counts: result.counts,
        report: result.report,
        learning: result.learning,
      }, null, 2) + '\n', 'utf8');
    }
    const summarizeRule = (r) => ({
      id: r.id,
      kind: r.kind,
      section: r.section || null,
      key: r.key,
      value: r.value,
      status: r.status,
      observedCount: r.observedCount,
    });
    console.log(JSON.stringify({
      ok: true,
      dryRun,
      section: result.report.section,
      counts: result.counts,
      dueDates: { source: dueInfo.source, skipped: dueInfo.skipped, synced: result.counts.dueDatesSynced },
      concurrentConflictsCount: result.report.concurrentConflicts.length,
      learning: {
        signalsCount: result.learning.signalsCount,
        newlyActivated: result.learning.newlyActivated.map(summarizeRule),
        updatedSuggestions: result.learning.updatedSuggestions.map(summarizeRule),
      },
      ...(typeof flags.out === 'string' ? { out: flags.out } : {}),
    }));
    return result;
  }

  if (command === 'preferences') {
    const ledger = loadLedger(ledgerPath);
    let prefs = ledger.preferences || createEmptyPreferences();
    let mutated = false;

    if (typeof flags.approve === 'string') {
      prefs = setPreferenceRuleStatus(prefs, flags.approve, 'active');
      mutated = true;
    } else if (typeof flags.reject === 'string') {
      prefs = setPreferenceRuleStatus(prefs, flags.reject, 'rejected');
      mutated = true;
    } else if (flags.set) {
      if (typeof flags.kind !== 'string' || typeof flags.key !== 'string' || flags.value === undefined) {
        throw new Error('--set requires --kind, --key, and --value');
      }
      prefs = setExplicitPreference(prefs, {
        kind: flags.kind,
        section: typeof flags.section === 'string' ? flags.section : null,
        key: flags.key,
        value: parsePrefValue(flags.value),
      });
      mutated = true;
    }

    if (mutated) {
      const next = { ...ledger, updatedAt: new Date().toISOString(), preferences: prefs };
      saveLedger(next, ledgerPath);
    }

    const out = {
      schemaVersion: prefs.schemaVersion,
      minObservations: prefs.minObservations,
      byKind: prefs.byKind,
      bySection: prefs.bySection,
      rules: prefs.rules,
    };
    console.log(JSON.stringify(out, null, 2));
    return out;
  }

  throw new Error(`Unknown command "${command}"`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    runCli();
  } catch (err) {
    console.error(`a2-gradebook: ${err.message}`);
    process.exit(1);
  }
}
