import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKUP_NAME, applyChanges, planRepair, runRepair, stripLeakedFragments } from '../tools/repair_ledger_2026-12-05.mjs';

function sampleLedger() {
  return {
    schemaVersion: 'a2-gradebook-ledger/v1',
    updatedAt: '2026-12-05T21:00:00.000Z',
    columns: {
      'C/SCH:0': { section: 'C', columnKey: 'SCH:0', title: 'Web Jam, Nov 16, 0 out of 3 points', syncedTitle: 'Web Jam, Nov 16, 0 out of 3 points', maxPoints: 100, syncedMaxPoints: 100, schoologyAssignmentId: '0', schoologyNid: '111' },
      'C/SCH:3': { section: 'C', columnKey: 'SCH:3', title: '2-1 Lesson Quiz, 0 out of 20 points', syncedTitle: '2-1 Lesson Quiz, 0 out of 20 points', maxPoints: 20, syncedMaxPoints: 20, schoologyAssignmentId: '2', schoologyNid: '222', description: '<p><strong>2-1 Lesson Quiz, 0 out of 20 points (20 pts).</strong> To make up the quiz, see me.</p>' },
      'C/SCH:9': { section: 'C', columnKey: 'SCH:9', title: 'Clean one', maxPoints: 100, schoologyAssignmentId: '3', schoologyNid: '333' },
      'D/SCH:0': { section: 'D', columnKey: 'SCH:0', title: 'Other section', maxPoints: 3, schoologyAssignmentId: '0' },
    },
    cells: { 'C/SCH:0/u1': { section: 'C', columnKey: 'SCH:0', username: 'u1', score: 3, missing: false } },
  };
}

describe('stripLeakedFragments', () => {
  it('removes only the leaked fragment and leaves legitimate text alone', () => {
    expect(stripLeakedFragments('<p>Web Jam, Nov 16, 0 out of 3 points</p><p>Absent or marked <strong>Missing</strong></p>'))
      .toBe('<p>Web Jam, Nov 16</p><p>Absent or marked <strong>Missing</strong></p>');
    expect(stripLeakedFragments('Quiz, 2.5 out of 20 points, Missing (20 pts).')).toBe('Quiz (20 pts).');
    expect(stripLeakedFragments('Score 3 out of 5 on your own')).toBe('Score 3 out of 5 on your own');
    expect(stripLeakedFragments('')).toBe('');
  });
});

describe('repair_ledger_2026-12-05', () => {
  it('plans title + points fixes only where a leaked tail exists', () => {
    const { changes, findings } = planRepair(sampleLedger());
    expect(changes).toEqual([
      { id: 'C/SCH:0', field: 'title', from: 'Web Jam, Nov 16, 0 out of 3 points', to: 'Web Jam, Nov 16' },
      { id: 'C/SCH:0', field: 'syncedTitle', from: 'Web Jam, Nov 16, 0 out of 3 points', to: 'Web Jam, Nov 16' },
      { id: 'C/SCH:0', field: 'maxPoints', from: 100, to: 3 },
      { id: 'C/SCH:0', field: 'syncedMaxPoints', from: 100, to: 3 },
      { id: 'C/SCH:3', field: 'title', from: '2-1 Lesson Quiz, 0 out of 20 points', to: '2-1 Lesson Quiz' },
      { id: 'C/SCH:3', field: 'syncedTitle', from: '2-1 Lesson Quiz, 0 out of 20 points', to: '2-1 Lesson Quiz' },
      { id: 'C/SCH:3', field: 'description', from: '<p><strong>2-1 Lesson Quiz, 0 out of 20 points (20 pts).</strong> To make up the quiz, see me.</p>', to: '<p><strong>2-1 Lesson Quiz (20 pts).</strong> To make up the quiz, see me.</p>' },
    ]);
    expect(findings).toEqual([{ id: 'D/SCH:0', issue: 'no schoologyNid' }]);
    expect(changes.filter((c) => c.field === 'description')).toHaveLength(1);
  });

  it('applyChanges is pure, idempotent, and never touches cells', () => {
    const ledger = sampleLedger();
    const snapshot = JSON.stringify(ledger);
    const { changes } = planRepair(ledger);
    const next = applyChanges(ledger, changes, '2026-12-05T22:00:00.000Z');
    expect(JSON.stringify(ledger)).toBe(snapshot);
    expect(next.cells).toEqual(ledger.cells);
    expect(next.columns['C/SCH:0']).toMatchObject({ title: 'Web Jam, Nov 16', maxPoints: 3, syncedMaxPoints: 3 });
    expect(planRepair(next).changes).toEqual([]);
  });

  it('dry run (default) writes nothing and prints a column-level diff with no student fields', () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2-repair-'));
    try {
      const p = join(dir, 'ledger.json');
      writeFileSync(p, JSON.stringify(sampleLedger(), null, 2));
      const before = readFileSync(p, 'utf8');
      const lines = [];
      const r = runRepair({ ledgerPath: p, log: (l) => lines.push(l) });
      expect(r.applied).toBe(false);
      expect(readFileSync(p, 'utf8')).toBe(before);
      expect(existsSync(join(dir, BACKUP_NAME))).toBe(false);
      const out = lines.join('\n');
      expect(out).toContain('DRY RUN');
      expect(out).not.toMatch(/u1|score|username/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('--apply backs up first, then writes; a second apply refuses because the backup exists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2-repair-'));
    try {
      const p = join(dir, 'ledger.json');
      const original = JSON.stringify(sampleLedger(), null, 2);
      writeFileSync(p, original);
      const r = runRepair({ ledgerPath: p, apply: true, log: () => {}, nowIso: '2026-12-05T22:00:00.000Z' });
      expect(r.applied).toBe(true);
      expect(readFileSync(join(dir, BACKUP_NAME), 'utf8')).toBe(original);
      expect(JSON.parse(readFileSync(p, 'utf8')).columns['C/SCH:0'].maxPoints).toBe(3);
      // Re-introduce a defect and try again: must refuse, leaving the ledger untouched.
      const dirty = JSON.parse(readFileSync(p, 'utf8'));
      dirty.columns['C/SCH:9'].title = 'Clean one, 0 out of 100 points';
      writeFileSync(p, JSON.stringify(dirty, null, 2));
      const again = runRepair({ ledgerPath: p, apply: true, log: () => {} });
      expect(again.refused).toBe(true);
      expect(JSON.parse(readFileSync(p, 'utf8')).columns['C/SCH:9'].title).toBe('Clean one, 0 out of 100 points');
      expect(readFileSync(join(dir, BACKUP_NAME), 'utf8')).toBe(original);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});