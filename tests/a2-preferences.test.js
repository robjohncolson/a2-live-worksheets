import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createEmptyLedger,
  crossCheckSnapshot,
  getEffectiveKindRules,
  loadLedger,
  reconcileFromSchoology,
  saveLedger,
  setCellScore,
  upsertColumn,
} from '../lib/a2-gradebook-store.mjs';
import { buildIxlDigest, commitIxlDigestToLedger } from '../lib/a2-ixl-digest.mjs';
import { runCli } from '../scripts/a2-gradebook.mjs';

function makeSyncedJamLedger({ students = ['u1', 'u2', 'u3'] } = {}) {
  let ledger = createEmptyLedger('2026-12-01T12:00:00Z');
  ledger = upsertColumn(ledger, {
    section: 'G',
    columnKey: 'IXL:2026-12-01:S9G',
    title: 'IXL Group Jam S9G: Graph a quadratic function (12/01)',
    kind: 'ixl_engagement',
    dueDate: '2026-12-01',
    ixlCodes: ['S9G'],
    schoologyAssignmentId: '88001',
    syncedTitle: 'IXL Group Jam S9G: Graph a quadratic function (12/01)',
    syncedCategory: 'Engagement',
    syncedMaxPoints: 100,
  }).ledger;

  // Simulate post-sync baselines for u1=104, u2=103, u3=Missing(0)
  const presets = [
    { u: 'u1', score: 104, missing: false },
    { u: 'u2', score: 103, missing: false },
    { u: 'u3', score: 0, missing: true },
  ];
  for (const p of presets) {
    if (!students.includes(p.u)) continue;
    ledger = setCellScore(ledger, {
      section: 'G',
      columnKey: 'IXL:2026-12-01:S9G',
      username: p.u,
      score: p.score,
      missing: p.missing,
      source: 'ixl-digest',
    }).ledger;
    const k = `G/IXL:2026-12-01:S9G/${p.u}`;
    ledger.cells[k] = {
      ...ledger.cells[k],
      syncedScore: p.score,
      syncedMissing: p.missing,
    };
  }
  return ledger;
}

describe('a2-preferences & two-way Schoology reconciliation', () => {
  it('pins a single Missing -> blank override and records a suggested rule without auto-activating', () => {
    const ledger = makeSyncedJamLedger();
    const snap = {
      G: {
        students: [{ studentId: '901' }, { studentId: '902' }, { studentId: '903' }],
        columns: [{
          columnKey: '88001',
          title: 'IXL Group Jam S9G: Graph a quadratic function (12/01)',
          points: 100,
          category: 'Engagement',
        }],
        cells: {
          '901/88001': { score: 104, missing: false },
          '902/88001': { score: 103, missing: false },
          // Teacher cleared u3's Missing flag to blank
          '903/88001': { score: null, missing: false },
        },
      },
    };
    const uidMap = { u1: '901', u2: '902', u3: '903' };

    const rec = reconcileFromSchoology(ledger, snap, { section: 'G', uidMap });
    expect(rec.counts.teacherOverridesApplied).toBe(1);
    const u3Cell = rec.ledger.cells['G/IXL:2026-12-01:S9G/u3'];
    expect(u3Cell.teacherPinned).toBe(true);
    expect(u3Cell.cleared).toBe(true);
    expect(u3Cell.missing).toBe(false);
    expect(u3Cell.score).toBeNull();
    expect(u3Cell.syncedScore).toBeNull();
    expect(u3Cell.syncedMissing).toBe(false);

    // 1 observation -> suggested only, NOT active class-wide yet
    expect(rec.learning.newlyActivated).toHaveLength(0);
    expect(rec.learning.updatedSuggestions).toHaveLength(1);
    expect(rec.learning.updatedSuggestions[0]).toMatchObject({
      kind: 'ixl_engagement',
      key: 'nonStarterPolicy',
      value: 'blank',
      status: 'suggested',
      observedCount: 1,
    });
    expect(getEffectiveKindRules(rec.ledger, 'ixl_engagement', 'G').nonStarterPolicy).toBe('missing_zero');
  });

  it('auto-activates nonStarterPolicy=blank after >=2 observations and applies it to future IXL digests', () => {
    let ledger = makeSyncedJamLedger();
    // Add u4 also synced as Missing
    ledger = setCellScore(ledger, {
      section: 'G',
      columnKey: 'IXL:2026-12-01:S9G',
      username: 'u4',
      score: 0,
      missing: true,
      source: 'ixl-digest',
    }).ledger;
    ledger.cells['G/IXL:2026-12-01:S9G/u4'] = {
      ...ledger.cells['G/IXL:2026-12-01:S9G/u4'],
      syncedScore: 0,
      syncedMissing: true,
    };

    const snap = {
      G: {
        students: [{ studentId: '901' }, { studentId: '902' }, { studentId: '903' }, { studentId: '904' }],
        columns: [{ columnKey: '88001', title: 'IXL Group Jam S9G: Graph a quadratic function (12/01)', points: 100, category: 'Engagement' }],
        cells: {
          '901/88001': { score: 104, missing: false },
          '902/88001': { score: 103, missing: false },
          '903/88001': { score: null, missing: false },
          '904/88001': { score: null, missing: false },
        },
      },
    };

    const rec = reconcileFromSchoology(ledger, snap, {
      section: 'G',
      uidMap: { u1: '901', u2: '902', u3: '903', u4: '904' },
    });
    expect(rec.learning.newlyActivated).toHaveLength(1);
    expect(rec.learning.newlyActivated[0]).toMatchObject({
      key: 'nonStarterPolicy',
      value: 'blank',
      status: 'active',
      observedCount: 2,
    });
    expect(getEffectiveKindRules(rec.ledger, 'ixl_engagement', 'G').nonStarterPolicy).toBe('blank');

    // Run a new IXL digest next day: non-starter u4 stays BLANK instead of Missing (0)
    const digest = buildIxlDigest({
      ingest: {
        code: 'L8C',
        section: 'G',
        date: '2026-12-02',
        mode: 'group-jam',
        rows: [{ rawName: 'Alice One', correct: 3 }],
      },
      roster: [
        { username: 'u1', realName: 'Alice One', section: 'G' },
        { username: 'u4', realName: 'Bob Four', section: 'G' },
      ],
      existingLedger: rec.ledger,
    });
    expect(digest.metrics.blankCount).toBe(1);
    expect(digest.metrics.missingCount).toBe(0);
    expect(digest.students.find((s) => s.username === 'u4').gradeAction).toBe('BLANK');

    const committed = commitIxlDigestToLedger(rec.ledger, digest);
    expect(committed.counts.skippedBlank).toBe(1);
    expect(committed.ledger.cells['G/IXL:2026-12-02:L8C/u4']).toBeUndefined();
  });

  it('auto-activates jamScoring=flat_100 when teacher caps +1 Jam scores to 100 and protects teacherPinned cells', () => {
    const ledger = makeSyncedJamLedger();
    const snap = {
      G: {
        students: [{ studentId: '901' }, { studentId: '902' }, { studentId: '903' }],
        columns: [{ columnKey: '88001', title: 'IXL Group Jam S9G: Graph a quadratic function (12/01)', points: 100, category: 'Engagement' }],
        cells: {
          // Teacher flattened 104 -> 100 and 103 -> 100
          '901/88001': { score: 100, missing: false },
          '902/88001': { score: 100, missing: false },
          '903/88001': { score: 0, missing: true },
        },
      },
    };
    const rec = reconcileFromSchoology(ledger, snap, {
      section: 'G',
      uidMap: { u1: '901', u2: '902', u3: '903' },
    });
    expect(rec.learning.newlyActivated.some((r) => r.key === 'jamScoring' && r.value === 'flat_100')).toBe(true);
    expect(getEffectiveKindRules(rec.ledger, 'ixl_engagement', 'G').allowExtraCredit).toBe(false);

    // Re-running old S9G digest must NOT overwrite pinned u1=100 back to 104
    const oldDigest = buildIxlDigest({
      ingest: { code: 'S9G', section: 'G', date: '2026-12-01', mode: 'group-jam', rows: [{ rawName: 'Alice One', correct: 4 }] },
      roster: [{ username: 'u1', realName: 'Alice One', section: 'G' }],
      existingLedger: rec.ledger,
    });
    const recom = commitIxlDigestToLedger(rec.ledger, oldDigest);
    expect(recom.counts.blockedTeacherPin).toBe(1);
    expect(recom.ledger.cells['G/IXL:2026-12-01:S9G/u1'].score).toBe(100);

    // Next day's Group Jam awards flat 100 instead of 105
    const nextDigest = buildIxlDigest({
      ingest: { code: 'L8C', section: 'G', date: '2026-12-02', mode: 'group-jam', rows: [{ rawName: 'Alice One', correct: 5 }] },
      roster: [{ username: 'u1', realName: 'Alice One', section: 'G' }],
      existingLedger: rec.ledger,
    });
    expect(nextDigest.students.find((s) => s.username === 'u1').points).toBe(100);
  });

  it('handles column overrides, respects the IXL-to-Assignments promotion guard, and learns titleStyle', () => {
    let ledger = makeSyncedJamLedger();
    // Add a second IXL column whose title/points also changed
    ledger = upsertColumn(ledger, {
      section: 'G',
      columnKey: 'IXL:2026-12-02:L8C',
      title: 'IXL Group Jam L8C: Characteristics of quadratic functions: equations (12/02)',
      kind: 'ixl_engagement',
      dueDate: '2026-12-02',
      ixlCodes: ['L8C'],
      schoologyAssignmentId: '88002',
      syncedTitle: 'IXL Group Jam L8C: Characteristics of quadratic functions: equations (12/02)',
      syncedCategory: 'Engagement',
      syncedMaxPoints: 100,
    }).ledger;

    // Rename S9G to "Web Jam S9G (12/01)" and L8C to "Web Jam L8C (12/02)", plus single-column promotion on L8C
    const snap = {
      G: {
        students: [{ studentId: '901' }],
        columns: [
          { columnKey: '88001', title: 'Web Jam S9G (12/01)', points: 100, category: 'Engagement' },
          { columnKey: '88002', title: 'Web Jam L8C (12/02)', points: 10, category: 'Assignments' },
        ],
        cells: { '901/88001': { score: 104, missing: false } },
      },
    };
    const rec = reconcileFromSchoology(ledger, snap, { section: 'G', uidMap: { u1: '901' } });
    expect(rec.counts.columnOverridesApplied).toBe(2);
    // Promotion reclassified L8C locally to ixl_assignment without poisoning global ixl_engagement category
    expect(rec.ledger.columns['G/IXL:2026-12-02:L8C'].kind).toBe('ixl_assignment');
    expect(getEffectiveKindRules(rec.ledger, 'ixl_engagement', 'G').category).toBe('Engagement');
    expect(getEffectiveKindRules(rec.ledger, 'ixl_engagement', 'G').maxPoints).toBe(100);

    // Title style activated across 2 IXL engagement observations? S9G & L8C both had kind ixl_engagement before reclassification!
    expect(rec.learning.newlyActivated.some((r) => r.key === 'titleStyle')).toBe(true);
    const future = commitIxlDigestToLedger(rec.ledger, buildIxlDigest({
      ingest: { code: 'ED9', section: 'G', date: '2026-12-03', mode: 'group-jam', rows: [{ rawName: 'Alice One', correct: 2 }] },
      roster: [{ username: 'u1', realName: 'Alice One', section: 'G' }],
      existingLedger: rec.ledger,
    }));
    expect(future.ledger.columns['G/IXL:2026-12-03:ED9'].title).toBe('Web Jam ED9 (12/03)');
  });

  it('imports brand-new Schoology columns and flags concurrent conflicts without silent loss', () => {
    let ledger = makeSyncedJamLedger();
    // Simulate a local edit AFTER previous sync (e.g. local digest upgraded u1 104 -> 105)
    ledger = setCellScore(ledger, {
      section: 'G',
      columnKey: 'IXL:2026-12-01:S9G',
      username: 'u1',
      score: 105,
      missing: false,
      source: 'ixl-digest',
    }).ledger;

    const snap = {
      G: {
        students: [{ studentId: '901' }, { studentId: '902' }, { studentId: '903' }],
        columns: [
          { columnKey: '88001', title: 'IXL Group Jam S9G: Graph a quadratic function (12/01)', points: 100, category: 'Engagement' },
          { columnKey: '99010', title: '2-1 Lesson Quiz', points: 20, category: 'Assessments' },
        ],
        cells: {
          // Concurrent conflict on u1 (synced=104, local=105, live=100)
          '901/88001': { score: 100, missing: false },
          '902/88001': { score: 103, missing: false },
          '903/88001': { score: 0, missing: true },
          '901/99010': { score: 18, missing: false },
        },
      },
    };
    const uidMap = { u1: '901', u2: '902', u3: '903' };

    const check = crossCheckSnapshot(ledger, snap, { section: 'G', uidMap });
    expect(check.concurrentConflicts).toHaveLength(1);
    expect(check.onlyInSchoology.columns).toHaveLength(1);

    // Default pull preserves local edit on concurrent conflict AND imports new column
    const recDefault = reconcileFromSchoology(ledger, snap, { section: 'G', uidMap });
    expect(recDefault.counts.columnsImported).toBe(1);
    expect(recDefault.ledger.columns['G/SCH:99010']).toMatchObject({ kind: 'quiz', maxPoints: 20, category: 'Assessments' });
    expect(recDefault.ledger.cells['G/SCH:99010/u1'].score).toBe(18);
    expect(recDefault.ledger.cells['G/IXL:2026-12-01:S9G/u1'].score).toBe(105);

    // With preferSchoologyOnConflict=true, Schoology wins the conflict and pins it
    const recPrefer = reconcileFromSchoology(ledger, snap, { section: 'G', uidMap, preferSchoologyOnConflict: true });
    expect(recPrefer.counts.concurrentConflictsApplied).toBe(1);
    expect(recPrefer.ledger.cells['G/IXL:2026-12-01:S9G/u1']).toMatchObject({ score: 100, teacherPinned: true });
  });

  it('runs pull and preferences CLI commands end-to-end with zero student names on stdout', () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2-prefs-cli-'));
    const logs = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(String(msg)));
    try {
      const ledgerPath = join(dir, 'ledger.json');
      const snapPath = join(dir, 'snap.json');
      const uidMapPath = join(dir, 'uid-map.json');
      const outPath = join(dir, 'pull-report.json');

      saveLedger(makeSyncedJamLedger(), ledgerPath);
      writeFileSync(uidMapPath, JSON.stringify({ secret_stu_u1: '901', secret_stu_u3: '903' }));
      // Re-key student username in ledger to verify no username leaks on stdout
      const seeded = loadLedger(ledgerPath);
      seeded.cells['G/IXL:2026-12-01:S9G/secret_stu_u3'] = {
        ...seeded.cells['G/IXL:2026-12-01:S9G/u3'],
        username: 'secret_stu_u3',
      };
      delete seeded.cells['G/IXL:2026-12-01:S9G/u3'];
      saveLedger(seeded, ledgerPath);

      writeFileSync(snapPath, JSON.stringify({
        G: {
          students: [{ studentId: '903' }],
          columns: [{ columnKey: '88001', title: 'IXL Group Jam S9G: Graph a quadratic function (12/01)', points: 100, category: 'Engagement' }],
          cells: { '903/88001': { score: null, missing: false } },
        },
      }));

      // Dry-run does not mutate ledger
      runCli(['pull', '--ledger', ledgerPath, '--section', 'G', '--snapshot', snapPath, '--uid-map', uidMapPath, '--dry-run']);
      expect(loadLedger(ledgerPath).preferences.rules).toHaveLength(0);

      // Real pull saves suggestion and prints no student usernames
      logs.length = 0;
      const pullRes = runCli(['pull', '--ledger', ledgerPath, '--section', 'G', '--snapshot', snapPath, '--uid-map', uidMapPath, '--out', outPath]);
      expect(logs.join('\n')).not.toContain('secret_stu_u3');
      expect(JSON.parse(readFileSync(outPath, 'utf8')).counts.teacherOverridesApplied).toBe(1);

      const ruleId = pullRes.learning.updatedSuggestions[0].id;
      runCli(['preferences', '--ledger', ledgerPath, '--approve', ruleId]);
      expect(loadLedger(ledgerPath).preferences.byKind.ixl_engagement.nonStarterPolicy).toBe('blank');

      runCli(['preferences', '--ledger', ledgerPath, '--reject', ruleId]);
      expect(loadLedger(ledgerPath).preferences.byKind.ixl_engagement).toBeUndefined();

      runCli(['preferences', '--ledger', ledgerPath, '--set', '--kind', 'ixl_engagement', '--section', 'G', '--key', 'jamScoring', '--value', 'flat_100']);
      expect(loadLedger(ledgerPath).preferences.bySection.G.ixl_engagement.jamScoring).toBe('flat_100');
    } finally {
      spy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
