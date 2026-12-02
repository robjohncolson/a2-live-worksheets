import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CATEGORY_MINIMUMS,
  KIND_RULES,
  SCHEMA_VERSION,
  SECTIONS,
  absorbSnapshotIntoLedger,
  auditQuarterMinimums,
  buildColumnDescription,
  computeSyncPlan,
  createEmptyLedger,
  crossCheckSnapshot,
  loadIxlSkillCatalog,
  loadLedger,
  normalizeSection,
  quarterForDate,
  resolveIxlSkill,
  saveLedger,
  setCellScore,
  todayNY,
  upsertColumn,
} from '../lib/a2-gradebook-store.mjs';
import { runCli } from '../scripts/a2-gradebook.mjs';

describe('a2-gradebook-store', () => {
  it('defines locked-in sections, minimums, and kind rules', () => {
    expect(SECTIONS.C.courseId).toBe('8537065947');
    expect(SECTIONS.D.meetingDays).toEqual([1, 3, 5]);
    expect(SECTIONS.G.meetingDays).toEqual([2, 3, 4, 5]);
    expect(CATEGORY_MINIMUMS).toEqual({ Assessments: 4, Assignments: 10, Engagement: 10 });
    expect(KIND_RULES.try_it.maxPoints).toBe(10);
    expect(KIND_RULES.ixl_engagement.maxPoints).toBe(100);
    expect(KIND_RULES.ixl_engagement.allowExtraCredit).toBe(true);
    expect(KIND_RULES.ixl_engagement.smartScoreCutoff).toBe(60);
    expect(KIND_RULES.ixl_assignment.maxPoints).toBe(10);
    expect(KIND_RULES.ixl_assignment.smartScoreCutoff).toBe(70);
    expect(KIND_RULES.quiz.maxPoints).toBe(20);
    expect(KIND_RULES.topic_assessment.maxPoints).toBe(100);
  });

  it('resolves New York dates and quarters accurately', () => {
    // 2026-12-02T01:30:00Z is 2026-12-01 20:30 EST
    expect(todayNY('2026-12-02T01:30:00Z')).toBe('2026-12-01');
    expect(quarterForDate('2026-12-01')).toBe('Q2');
    expect(quarterForDate('2026-10-15')).toBe('Q1');
    expect(quarterForDate('2027-02-01')).toBe('Q3');
    expect(quarterForDate('2027-05-15')).toBe('Q4');
    expect(normalizeSection('PeriodC')).toBe('C');
    expect(() => normalizeSection('PeriodZ')).toThrow();
  });

  it('builds self-serve make-up descriptions with clickable IXL links for all 5 kinds', () => {
    const catalog = loadIxlSkillCatalog();
    expect(resolveIxlSkill('S9G', catalog).url).toBe('https://www.ixl.com/math/algebra-2/graph-a-quadratic-function');
    expect(resolveIxlSkill('L8C', catalog).url).toBe('https://www.ixl.com/math/algebra-2/characteristics-of-quadratic-functions-equations');
    expect(resolveIxlSkill('ED9', catalog).url).toBe('https://www.ixl.com/math/algebra-2/write-a-quadratic-function-from-three-points');

    const engDesc = buildColumnDescription({
      kind: 'ixl_engagement',
      ixlCodes: ['KQL'],
      ixlSkillNames: { KQL: 'Transformations of quadratic functions' },
    });
    expect(engDesc).toContain('SmartScore 60');
    expect(engDesc).toContain('100/100');
    expect(engDesc).toContain('<a href="https://www.ixl.com/math/algebra-2/transformations-of-quadratic-functions"');

    const led = upsertColumn(createEmptyLedger(), {
      section: 'G',
      columnKey: 'IXL:2026-12-02:L8C',
      title: 'IXL Group Jam L8C',
      kind: 'ixl_engagement',
      dueDate: '2026-12-02',
      ixlCodes: ['L8C'],
    });
    expect(led.column.ixlUrls.L8C).toBe('https://www.ixl.com/math/algebra-2/characteristics-of-quadratic-functions-equations');
    expect(led.column.description).toContain('https://www.ixl.com/math/algebra-2/characteristics-of-quadratic-functions-equations');

    expect(buildColumnDescription({
      kind: 'ixl_assignment',
      ixlCodes: ['URV'],
    })).toContain('SmartScore 70');

    expect(buildColumnDescription({
      kind: 'try_it',
      lesson: '2-1',
      tryIt: 5,
    })).toContain('Try It 5');

    expect(buildColumnDescription({
      kind: 'quiz',
      lesson: '2-1',
      ixlCodes: ['KQL', 'URV'],
    })).toContain('full replacement');

    expect(buildColumnDescription({
      kind: 'topic_assessment',
      title: 'Topic 2 Assessment',
      ixlCodes: ['KQL'],
    })).toContain('100 pts');
  });

  it('enforces the never-lower-grade guard unless forceLower=true', () => {
    let ledger = createEmptyLedger('2026-12-01T12:00:00Z');
    ledger = upsertColumn(ledger, {
      section: 'C',
      columnKey: 'TI:2-1:5',
      title: '2-1 Try It 5',
      kind: 'try_it',
      dueDate: '2026-12-04',
      lesson: '2-1',
      tryIt: 5,
    }).ledger;

    // Initial missing (0)
    const r1 = setCellScore(ledger, {
      section: 'C',
      columnKey: 'TI:2-1:5',
      username: 'sample_01',
      score: 0,
      missing: true,
      source: 'tryit-vision',
    });
    expect(r1.changed).toBe(true);
    expect(r1.cell.missing).toBe(true);
    ledger = r1.ledger;

    // Make-up improves Missing -> 8
    const r2 = setCellScore(ledger, {
      section: 'C',
      columnKey: 'TI:2-1:5',
      username: 'sample_01',
      score: 8,
      missing: false,
      source: 'tryit-vision',
      evidence: [{ type: 'photo', ref: 'IMG_1001.jpg' }],
    });
    expect(r2.changed).toBe(true);
    expect(r2.cell.score).toBe(8);
    expect(r2.cell.missing).toBe(false);
    expect(r2.cell.history).toHaveLength(1);
    ledger = r2.ledger;

    // Lower attempt (6) blocked
    const r3 = setCellScore(ledger, {
      section: 'C',
      columnKey: 'TI:2-1:5',
      username: 'sample_01',
      score: 6,
      missing: false,
    });
    expect(r3.changed).toBe(false);
    expect(r3.blockedLower).toBe(true);
    expect(r3.cell.score).toBe(8);

    // Marking Missing blocked over positive score
    const r4 = setCellScore(ledger, {
      section: 'C',
      columnKey: 'TI:2-1:5',
      username: 'sample_01',
      score: 0,
      missing: true,
    });
    expect(r4.changed).toBe(false);
    expect(r4.blockedLower).toBe(true);

    // Explicit forceLower succeeds and logs history
    const r5 = setCellScore(ledger, {
      section: 'C',
      columnKey: 'TI:2-1:5',
      username: 'sample_01',
      score: 6,
      missing: false,
      forceLower: true,
    });
    expect(r5.changed).toBe(true);
    expect(r5.blockedLower).toBe(false);
    expect(r5.cell.score).toBe(6);
    expect(r5.cell.history).toHaveLength(2);
  });

  it('audits quarter minimums and computes sync diff', () => {
    let ledger = createEmptyLedger();
    for (let i = 1; i <= 4; i++) {
      ledger = upsertColumn(ledger, {
        section: 'D',
        columnKey: `QZ:2-${i}`,
        title: `2-${i} Quiz`,
        kind: 'quiz',
        dueDate: `2026-12-0${i}`,
      }).ledger;
    }
    ledger = upsertColumn(ledger, {
      section: 'D',
      columnKey: 'TI:2-1:5',
      title: '2-1 Try It 5',
      kind: 'try_it',
      dueDate: '2026-12-04',
      schoologyAssignmentId: '999001',
    }).ledger;
    ledger = setCellScore(ledger, {
      section: 'D',
      columnKey: 'TI:2-1:5',
      username: 'sample_02',
      score: 10,
      missing: false,
    }).ledger;

    const audit = auditQuarterMinimums(ledger, { quarter: 'Q2', sections: ['D'] });
    expect(audit.sections.D.status.Assessments.met).toBe(true);
    expect(audit.sections.D.status.Assignments).toEqual({ count: 1, minimum: 10, met: false, deficit: 9 });
    expect(audit.sections.D.status.Engagement.deficit).toBe(10);

    const plan = computeSyncPlan(ledger, { section: 'D' });
    expect(plan.columnsToCreate).toHaveLength(4);
    expect(plan.columnsExistingCount).toBe(1);
    expect(plan.cellsToPush).toHaveLength(1);
    expect(plan.cellsToPush[0]).toMatchObject({ columnKey: 'TI:2-1:5', score: 10, missing: false });
  });

  it('allows 100 + correct extra credit on Engagement IXL and cross-checks Grok Bot snapshots', () => {
    let ledger = createEmptyLedger();
    ledger = upsertColumn(ledger, {
      section: 'C',
      columnKey: 'IXL:2026-12-02:L8C',
      title: '2026-12-02 IXL L8C',
      kind: 'ixl_engagement',
      dueDate: '2026-12-02',
      ixlCodes: ['L8C'],
    }).ledger;
    // Live Group Jam 104/100 should NOT be capped down to 100
    ledger = setCellScore(ledger, {
      section: 'C',
      columnKey: 'IXL:2026-12-02:L8C',
      username: 'u1',
      score: 104,
      missing: false,
      source: 'ixl-digest',
    }).ledger;
    expect(ledger.cells['C/IXL:2026-12-02:L8C/u1'].score).toBe(104);

    // Mismatch on u1, onlyInSchoology on u2, scaleDrift if points != 100
    const snap = {
      C: {
        students: [{ studentId: '901' }, { studentId: '902' }],
        columns: [{ columnKey: '77701', title: '2026-12-02 IXL L8C', points: 10, category: 'Engagement' }],
        cells: {
          '901/77701': { score: 103, missing: false },
          '902/77701': { score: 0, missing: true },
        },
      },
    };
    const report = crossCheckSnapshot(ledger, snap, { section: 'C', uidMap: { u1: '901', u2: '902' } });
    expect(report.ok).toBe(false);
    expect(report.scaleDrift).toHaveLength(1);
    expect(report.mismatches).toHaveLength(1);
    expect(report.onlyInSchoology.cells).toHaveLength(1);

    // Absorb imports u2 (non-conflicting) without overwriting u1's conflict
    const absorbed = absorbSnapshotIntoLedger(ledger, snap, { section: 'C', uidMap: { u1: '901', u2: '902' } });
    expect(absorbed.counts.cellsImported).toBe(1);
    expect(absorbed.ledger.cells['C/IXL:2026-12-02:L8C/u2']).toMatchObject({ score: 0, missing: true, syncedMissing: true });
    expect(absorbed.ledger.cells['C/IXL:2026-12-02:L8C/u1'].score).toBe(104);
  });

  it('runs CLI end-to-end in a temp directory without touching roster-local', () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2-gb-'));
    try {
      const ledgerPath = join(dir, 'ledger.json');
      const snapPath = join(dir, 'snap.json');
      const diffPath = join(dir, 'diff.json');
      runCli(['init', '--ledger', ledgerPath]);
      runCli([
        'upsert-column', '--ledger', ledgerPath,
        '--section', 'G', '--key', 'IXL:2026-12-02:KQL',
        '--title', '2-1 IXL KQL', '--kind', 'ixl_engagement', '--due', '2026-12-02', '--ixl', 'KQL',
      ]);
      runCli([
        'set-score', '--ledger', ledgerPath,
        '--section', 'G', '--key', 'IXL:2026-12-02:KQL',
        '--user', 'sample_03', '--score', '104', '--evidence-ref', 'ixl-digest.json',
      ]);
      const loaded = loadLedger(ledgerPath);
      expect(loaded.schemaVersion).toBe(SCHEMA_VERSION);
      expect(loaded.columns['G/IXL:2026-12-02:KQL'].category).toBe('Engagement');
      expect(loaded.columns['G/IXL:2026-12-02:KQL'].maxPoints).toBe(100);
      expect(loaded.cells['G/IXL:2026-12-02:KQL/sample_03'].score).toBe(104);

      saveLedger(loaded, ledgerPath);
      const plan = runCli(['export-plan', '--ledger', ledgerPath, '--section', 'G']);
      expect(plan.columnsToCreate).toHaveLength(1);
      expect(plan.cellsToPush).toHaveLength(1);

      writeFileSync(snapPath, JSON.stringify({
        G: {
          students: [{ studentId: 'sample_03' }, { studentId: 'sample_04' }],
          columns: [{ columnKey: '8801', title: '2-1 IXL KQL', points: 100, category: 'Engagement' }],
          cells: {
            'sample_03/8801': { score: 104, missing: false },
            'sample_04/8801': { score: 100, missing: false },
          },
        },
      }), 'utf8');
      const cc = runCli(['cross-check', '--ledger', ledgerPath, '--section', 'G', '--snapshot', snapPath, '--out', diffPath, '--absorb']);
      expect(cc.report.ok).toBe(true);
      expect(cc.report.matchesCount).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
