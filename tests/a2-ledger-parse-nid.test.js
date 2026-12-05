import { describe, expect, it } from 'vitest';
import {
  createEmptyLedger,
  crossCheckSnapshot,
  parseGradeTail,
  reconcileFromSchoology,
  setCellScore,
  stripGradeTail,
  upsertColumn,
} from '../lib/a2-gradebook-store.mjs';

const NOW = '2026-12-05T20:00:00.000Z';

function ledgerWith(columns) {
  let ledger = createEmptyLedger(NOW);
  for (const c of columns) {
    ledger = upsertColumn(ledger, { section: 'C', kind: 'ixl_engagement', nowIso: NOW, ...c }).ledger;
  }
  return ledger;
}

function snap(columns, cells = {}) {
  return { C: { students: [{ studentId: '901' }], columns, cells } };
}

describe('grade-tail helpers', () => {
  it('strips a leaked ", N out of M points" tail (with or without a status)', () => {
    expect(stripGradeTail('Web Jam KQL + URV: Vertex form (2-1), Nov 16, 0 out of 3 points')).toBe('Web Jam KQL + URV: Vertex form (2-1), Nov 16');
    expect(stripGradeTail('2-1 Lesson Quiz, 0 out of 20 points, Missing')).toBe('2-1 Lesson Quiz');
    expect(stripGradeTail('FOIL (2-2), Nov 24, 2.5 out of 3 points')).toBe('FOIL (2-2), Nov 24');
    expect(stripGradeTail('Clean title, Nov 16')).toBe('Clean title, Nov 16');
  });

  it('recovers N from the tail', () => {
    expect(parseGradeTail('A, B, 0 out of 3 points').points).toBe(3);
    expect(parseGradeTail('A, B, 1.5 out of 20 points, Missing')).toEqual({ title: 'A, B', points: 20 });
    expect(parseGradeTail('No tail here').points).toBeNull();
  });
});

describe('upsertColumn', () => {
  it('cleans leaked titles and never drops schoologyNid when a column is rebuilt', () => {
    let ledger = ledgerWith([{ columnKey: 'SCH:0', title: 'Web Jam, Nov 16, 0 out of 3 points', maxPoints: 3, schoologyAssignmentId: '0', schoologyNid: '8653424577' }]);
    expect(ledger.columns['C/SCH:0'].title).toBe('Web Jam, Nov 16');
    const col = ledger.columns['C/SCH:0'];
    // This is exactly how reconcile/absorb rebuild a column ({ ...col, schoologyAssignmentId }).
    ledger = upsertColumn(ledger, { ...col, schoologyAssignmentId: '4', nowIso: NOW }).ledger;
    expect(ledger.columns['C/SCH:0'].schoologyNid).toBe('8653424577');
    expect(ledger.columns['C/SCH:0'].schoologyAssignmentId).toBe('4');
  });
});

describe('reconcileFromSchoology: leaked titles, null points, dedupe', () => {
  it('matches a leaked-tail snapshot title to the existing column instead of importing a duplicate', () => {
    const ledger = ledgerWith([{ columnKey: 'IXL:2026-11-16:WEB', title: 'Web Jam KQL (2-1), Nov 16', maxPoints: 3 }]);
    const rec = reconcileFromSchoology(ledger, snap([
      { columnKey: '0', title: 'Web Jam KQL (2-1), Nov 16, 0 out of 3 points', points: null, category: null },
    ]), { section: 'C' });
    expect(rec.counts.columnsImported).toBe(0);
    expect(rec.counts.columnsLinked).toBe(1);
    expect(Object.keys(rec.ledger.columns)).toEqual(['C/IXL:2026-11-16:WEB']);
    expect(rec.ledger.columns['C/IXL:2026-11-16:WEB'].schoologyAssignmentId).toBe('0');
    expect(rec.ledger.columns['C/IXL:2026-11-16:WEB'].maxPoints).toBe(3);
  });

  it('imports a new column with the points parsed from the title tail, never the kind default', () => {
    const rec = reconcileFromSchoology(createEmptyLedger(NOW), snap([
      { columnKey: '0', title: 'Web Jam KQL (2-1), Nov 16, 0 out of 3 points', points: null, category: 'Engagement', nid: '8653424577' },
    ]), { section: 'C' });
    const col = rec.ledger.columns['C/SCH:8653424577']; // keyed by the stable nid
    expect(col.title).toBe('Web Jam KQL (2-1), Nov 16');
    expect(col.maxPoints).toBe(3);
    expect(col.syncedMaxPoints).toBe(3);
    expect(col.schoologyNid).toBe('8653424577');
  });

  it('does not import a column whose points cannot be determined; lists it for review', () => {
    const rec = reconcileFromSchoology(createEmptyLedger(NOW), snap([
      { columnKey: '3', title: 'Mystery column', points: null, category: null },
    ]), { section: 'C' });
    expect(rec.ledger.columns['C/SCH:3']).toBeUndefined();
    expect(rec.counts.columnsNeedReview).toBe(1);
    expect(rec.needsReview).toEqual([expect.objectContaining({ title: 'Mystery column', reason: 'no-max-points' })]);
  });

  it('dedupes by nid when the grid index and title both changed', () => {
    const ledger = ledgerWith([{ columnKey: 'SCH:2', title: 'Old name', maxPoints: 20, kind: 'quiz', schoologyAssignmentId: '2', schoologyNid: '8664408808' }]);
    const rec = reconcileFromSchoology(ledger, snap([
      { columnKey: '7', title: 'Renamed in Schoology', points: 20, category: 'Assessments', nid: '8664408808' },
    ]), { section: 'C' });
    expect(rec.counts.columnsImported).toBe(0);
    expect(Object.keys(rec.ledger.columns)).toEqual(['C/SCH:2']);
  });

  it('is idempotent across two pulls', () => {
    const ledger = ledgerWith([{ columnKey: 'IXL:2026-11-16:WEB', title: 'Web Jam KQL (2-1), Nov 16', maxPoints: 3 }]);
    const s = snap([{ columnKey: '0', title: 'Web Jam KQL (2-1), Nov 16, 0 out of 3 points', points: null }]);
    const once = reconcileFromSchoology(ledger, s, { section: 'C', nowIso: NOW });
    const twice = reconcileFromSchoology(once.ledger, s, { section: 'C', nowIso: NOW });
    expect(twice.ledger.columns).toEqual(once.ledger.columns);
    expect(twice.counts.columnsImported).toBe(0);
  });

  it('crossCheck: two ledger columns sharing a title are never matched by title alone', () => {
    const ledger = ledgerWith([
      { columnKey: 'A', title: 'Same', maxPoints: 3 },
      { columnKey: 'B', title: 'Same', maxPoints: 3 },
    ]);
    const report = crossCheckSnapshot(ledger, snap([{ columnKey: '0', title: 'Same', points: 3 }]), { section: 'C' });
    expect(report.columnMatches).toHaveLength(0);
    expect(report.onlyInSchoology.columns).toHaveLength(1);
  });
});

describe('nid-first matching with a refreshable grid index', () => {
  const quiz = { columnKey: 'SCH:2', title: '2-1 Lesson Quiz', kind: 'quiz', maxPoints: 20, schoologyAssignmentId: '2', schoologyNid: '8664408808' };

  it('refreshes the grid index when a column shifts, matching by nid (no duplicate import)', () => {
    const ledger = ledgerWith([quiz]);
    const rec = reconcileFromSchoology(ledger, snap([
      { columnKey: '5', title: '2-1 Lesson Quiz', points: 20, category: 'Assessments', nid: '8664408808' },
    ]), { section: 'C', nowIso: NOW });
    expect(rec.counts.columnsImported).toBe(0);
    expect(rec.counts.gridIndexRefreshed).toBe(1);
    expect(rec.ledger.columns['C/SCH:2'].schoologyAssignmentId).toBe('5');
    expect(rec.ledger.columns['C/SCH:2'].schoologyNid).toBe('8664408808');
    const again = reconcileFromSchoology(rec.ledger, snap([
      { columnKey: '5', title: '2-1 Lesson Quiz', points: 20, category: 'Assessments', nid: '8664408808' },
    ]), { section: 'C', nowIso: NOW });
    expect(again.counts.gridIndexRefreshed).toBe(0);
    expect(again.ledger.columns).toEqual(rec.ledger.columns);
  });

  it('stamps a missing schoologyNid from the snapshot', () => {
    const ledger = ledgerWith([{ ...quiz, schoologyNid: undefined }]);
    const rec = reconcileFromSchoology(ledger, snap([
      { columnKey: '2', title: '2-1 Lesson Quiz', points: 20, category: 'Assessments', nid: '8664408808' },
    ]), { section: 'C', nowIso: NOW });
    expect(rec.counts.nidsBound).toBe(1);
    expect(rec.ledger.columns['C/SCH:2'].schoologyNid).toBe('8664408808');
  });

  it('prefers nid over a title that now belongs to another column', () => {
    const ledger = ledgerWith([
      quiz,
      { columnKey: 'SCH:3', title: '2-2 Lesson Quiz', kind: 'quiz', maxPoints: 20, schoologyAssignmentId: '3', schoologyNid: '8672708156' },
    ]);
    // Teacher swapped the two titles in Schoology; the nids still identify the columns.
    const rec = reconcileFromSchoology(ledger, snap([
      { columnKey: '2', title: '2-2 Lesson Quiz', points: 20, category: 'Assessments', nid: '8664408808' },
      { columnKey: '3', title: '2-1 Lesson Quiz', points: 20, category: 'Assessments', nid: '8672708156' },
    ]), { section: 'C', nowIso: NOW });
    expect(rec.ledger.columns['C/SCH:2'].schoologyNid).toBe('8664408808');
    expect(rec.ledger.columns['C/SCH:3'].schoologyNid).toBe('8672708156');
    expect(rec.counts.nidsRebound).toBe(0);
  });

  it('does not trust a grid index that now points at a different nid', () => {
    const ledger = ledgerWith([quiz]);
    const rec = reconcileFromSchoology(ledger, snap([
      { columnKey: '2', title: 'Some other assignment', points: 10, category: 'Assignments', nid: '999' },
    ]), { section: 'C', nowIso: NOW });
    expect(rec.ledger.columns['C/SCH:2'].schoologyAssignmentId).toBe('2'); // untouched
    expect(rec.ledger.columns['C/SCH:2'].title).toBe('2-1 Lesson Quiz');
    expect(rec.counts.columnsImported).toBe(1);
    expect(rec.ledger.columns['C/SCH:999']).toMatchObject({ schoologyNid: '999', maxPoints: 10 });
  });

  it('never overwrites an existing ledger column when an imported key would collide', () => {
    const ledger = ledgerWith([{ columnKey: 'SCH:3', title: 'Existing', maxPoints: 3 }]);
    const rec = reconcileFromSchoology(ledger, snap([
      { columnKey: '3', title: 'Different column now at index 3', points: 10, category: 'Assignments' },
    ]), { section: 'C', nowIso: NOW });
    expect(rec.ledger.columns['C/SCH:3'].title).toBe('Existing');
    expect(rec.needsReview[0].reason).toMatch(/column-key-collision/);
  });

  it('title match with a different nid (column recreated) rebinds the nid and index', () => {
    const ledger = ledgerWith([quiz]);
    const rec = reconcileFromSchoology(ledger, snap([
      { columnKey: '8', title: '2-1 Lesson Quiz', points: 20, category: 'Assessments', nid: '777' },
    ]), { section: 'C', nowIso: NOW });
    expect(rec.counts.nidsRebound).toBe(1);
    expect(rec.ledger.columns['C/SCH:2']).toMatchObject({ schoologyNid: '777', schoologyAssignmentId: '8' });
  });

  it('moves cell baselines with the refreshed index', () => {
    let ledger = ledgerWith([quiz]);
    ledger = setCellScore(ledger, { section: 'C', columnKey: 'SCH:2', username: 'u1', score: 17, source: 'test', nowIso: NOW }).ledger;
    const rec = reconcileFromSchoology(ledger, snap([
      { columnKey: '5', title: '2-1 Lesson Quiz', points: 20, category: 'Assessments', nid: '8664408808' },
    ], { '901/5': { score: 17, missing: false } }), { section: 'C', uidMap: { u1: '901' }, nowIso: NOW });
    expect(rec.ledger.cells['C/SCH:2/u1']).toMatchObject({ syncedScore: 17, syncedMissing: false });
  });
});
