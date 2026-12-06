import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createEmptyLedger,
  dueDatesFromInventory,
  loadLedger,
  parseDueDate,
  reconcileFromSchoology,
  saveLedger,
  setCellScore,
  upsertColumn,
} from '../lib/a2-gradebook-store.mjs';
import { loadInventoryDueDates, runCli } from '../scripts/a2-gradebook.mjs';

// Fake data only: no students, no real classes.
const NOW = '2026-12-05T20:00:00.000Z';
const NID = '9000000001';

function ledgerWith(due = '2026-12-05') {
  let ledger = createEmptyLedger(NOW);
  ledger = upsertColumn(ledger, {
    section: 'C', columnKey: 'IXL:2026-12-05:AAA', title: 'Fake Jam', kind: 'ixl_engagement', maxPoints: 100,
    dueDate: due, schoologyNid: NID, schoologyAssignmentId: '3', nowIso: NOW,
  }).ledger;
  return ledger;
}
const snap = (columns = [{ columnKey: '3', nid: NID, title: 'Fake Jam', points: 100, category: 'Engagement' }]) =>
  ({ C: { students: [{ studentId: '901' }], columns, cells: {} } });

describe('parseDueDate', () => {
  it('normalizes Schoology and ISO dates and rejects junk', () => {
    expect(parseDueDate('12/03/26')).toBe('2026-12-03');
    expect(parseDueDate('1/9/2027')).toBe('2027-01-09');
    expect(parseDueDate('2026-12-03')).toBe('2026-12-03');
    expect(parseDueDate('')).toBeNull();
    expect(parseDueDate(null)).toBeNull();
    expect(parseDueDate('13/40/26')).toBeNull();
    expect(parseDueDate('02/30/26')).toBeNull();
    expect(parseDueDate('soon')).toBeNull();
  });

  it('reads one section of an inventory and skips blank or bad dues', () => {
    const inv = { sections: { C: { a: { due: '12/03/26' }, b: { due: '' }, c: { due: 'x' } }, D: { z: { due: '12/04/26' } } } };
    expect(dueDatesFromInventory(inv, 'C')).toEqual({ a: '2026-12-03' });
    expect(dueDatesFromInventory(inv, 'D')).toEqual({ z: '2026-12-04' });
    expect(dueDatesFromInventory({}, 'G')).toEqual({});
  });
});

describe('reconcileFromSchoology carries due dates', () => {
  it('sets the ledger due to the Schoology due, counts it, and is idempotent', () => {
    const rec = reconcileFromSchoology(ledgerWith(), snap(), { section: 'C', nowIso: NOW, dueDates: { [NID]: '2026-12-01' } });
    expect(rec.ledger.columns['C/IXL:2026-12-05:AAA'].dueDate).toBe('2026-12-01');
    expect(rec.counts.dueDatesSynced).toBe(1);
    const again = reconcileFromSchoology(rec.ledger, snap(), { section: 'C', nowIso: NOW, dueDates: { [NID]: '2026-12-01' } });
    expect(again.counts.dueDatesSynced).toBe(0);
  });

  it('never touches cells, scores or teacher pins, and keeps every other column field', () => {
    let ledger = ledgerWith();
    ledger = setCellScore(ledger, { section: 'C', columnKey: 'IXL:2026-12-05:AAA', username: 'sample_01', score: 90, source: 'manual', nowIso: NOW }).ledger;
    ledger.cells['C/IXL:2026-12-05:AAA/sample_01'] = { ...ledger.cells['C/IXL:2026-12-05:AAA/sample_01'], teacherPinned: true };
    const before = JSON.stringify(ledger.cells);
    // reference: the same pull without due dates (it stamps the usual synced baselines)
    const colBefore = { ...reconcileFromSchoology(ledger, snap(), { section: 'C', nowIso: NOW }).ledger.columns['C/IXL:2026-12-05:AAA'] };
    const rec = reconcileFromSchoology(ledger, snap(), { section: 'C', nowIso: NOW, dueDates: { [NID]: '2026-12-02' } });
    expect(JSON.stringify(rec.ledger.cells)).toBe(before);
    const col = rec.ledger.columns['C/IXL:2026-12-05:AAA'];
    expect({ ...col, dueDate: colBefore.dueDate }).toEqual(colBefore);
    expect(col.dueDate).toBe('2026-12-02');
  });

  it('leaves the ledger due alone when Schoology has none, an unparseable one, or no entry', () => {
    for (const dueDates of [{}, { [NID]: '' }, { [NID]: 'tbd' }, { other: '2026-12-01' }]) {
      const rec = reconcileFromSchoology(ledgerWith('2026-12-05'), snap(), { section: 'C', nowIso: NOW, dueDates });
      expect(rec.ledger.columns['C/IXL:2026-12-05:AAA'].dueDate).toBe('2026-12-05');
      expect(rec.counts.dueDatesSynced).toBe(0);
    }
  });

  it('gives a newly imported column its Schoology due', () => {
    const rec = reconcileFromSchoology(createEmptyLedger(NOW), snap(), { section: 'C', nowIso: NOW, dueDates: { [NID]: '12/02/26' } });
    expect(rec.ledger.columns[`C/SCH:${NID}`].dueDate).toBe('2026-12-02');
  });
});

describe('pull CLI picks up the inventory automatically', () => {
  function setup({ capturedAt, due = '12/01/26' }) {
    const dir = mkdtempSync(join(tmpdir(), 'a2-due-'));
    const ledgerPath = join(dir, 'ledger.json');
    const snapPath = join(dir, 'snap.json');
    saveLedger(ledgerWith('2026-12-05'), ledgerPath);
    writeFileSync(snapPath, JSON.stringify(snap()));
    mkdirSync(join(dir, 'lint'));
    writeFileSync(join(dir, 'lint', 'inventory-2026-12-05-100000.json'), JSON.stringify({ capturedAt, sections: { C: { [NID]: { due } } } }));
    return { dir, ledgerPath, snapPath };
  }
  const dueOf = (ledgerPath) => loadLedger(ledgerPath).columns['C/IXL:2026-12-05:AAA'].dueDate;
  const fresh = () => new Date().toISOString();

  it('syncs the due from the newest fresh inventory by default', () => {
    const { dir, ledgerPath, snapPath } = setup({ capturedAt: fresh() });
    try {
      runCli(['pull', '--section', 'C', '--snapshot', snapPath, '--ledger', ledgerPath]);
      expect(dueOf(ledgerPath)).toBe('2026-12-01');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('--dry-run reports but does not write; --no-due-dates opts out', () => {
    const { dir, ledgerPath, snapPath } = setup({ capturedAt: fresh() });
    try {
      const dry = runCli(['pull', '--section', 'C', '--snapshot', snapPath, '--ledger', ledgerPath, '--dry-run']);
      expect(dry.counts.dueDatesSynced).toBe(1);
      expect(dueOf(ledgerPath)).toBe('2026-12-05');
      runCli(['pull', '--section', 'C', '--snapshot', snapPath, '--ledger', ledgerPath, '--no-due-dates']);
      expect(dueOf(ledgerPath)).toBe('2026-12-05');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('skips a stale inventory and reports why', () => {
    const { dir, ledgerPath, snapPath } = setup({ capturedAt: '2020-01-01T00:00:00Z' });
    try {
      const info = loadInventoryDueDates({}, ledgerPath, 'C');
      expect(info.skipped).toBe('stale');
      runCli(['pull', '--section', 'C', '--snapshot', snapPath, '--ledger', ledgerPath]);
      expect(dueOf(ledgerPath)).toBe('2026-12-05');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('reports no-inventory when none exists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2-due-'));
    try {
      expect(loadInventoryDueDates({}, join(dir, 'ledger.json'), 'C').skipped).toBe('no-inventory');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
