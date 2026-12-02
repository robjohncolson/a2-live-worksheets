import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createEmptyLedger,
  loadLedger,
  saveLedger,
  setCellScore,
  upsertColumn,
} from '../lib/a2-gradebook-store.mjs';
import {
  addDays,
  buildNudgeQueue,
  nextMeetingDate,
  nudgeEligibleDate,
  recordSentNudges,
} from '../lib/a2-nudge-queue.mjs';
import { runCli } from '../scripts/schoology-nudges.mjs';

describe('a2-nudge-queue', () => {
  it('computes next class meeting dates for C (M/Tu/Th), D (M/W/F), and G (Tu-F)', () => {
    // 2026-12-03 is Thursday
    expect(nextMeetingDate('C', '2026-12-03')).toBe('2026-12-07'); // next is Monday
    expect(nextMeetingDate('D', '2026-12-02')).toBe('2026-12-04'); // Wed -> Fri
    expect(nextMeetingDate('D', '2026-12-04')).toBe('2026-12-07'); // Fri -> Mon
    expect(nextMeetingDate('G', '2026-12-04')).toBe('2026-12-08'); // Fri -> Tue
    expect(addDays('2026-12-04', 7)).toBe('2026-12-11');
  });

  it('applies next-meeting eligibility for IXL engagement and +7 days for Try-Its', () => {
    expect(nudgeEligibleDate({ kind: 'ixl_engagement', dueDate: '2026-12-01' }, 'C')).toBe('2026-12-03'); // Tue -> Thu
    expect(nudgeEligibleDate({ kind: 'try_it', dueDate: '2026-12-01' }, 'C')).toBe('2026-12-08');
  });

  it('consolidates multiple missing items into one message and enforces 7-day suppression', () => {
    let ledger = createEmptyLedger();
    ledger = upsertColumn(ledger, {
      section: 'C', columnKey: 'IXL:2026-12-01:KQL', title: '2026-12-01 IXL KQL',
      kind: 'ixl_engagement', dueDate: '2026-12-01', ixlCodes: ['KQL'],
    }).ledger;
    ledger = upsertColumn(ledger, {
      section: 'C', columnKey: 'TI:2-1:5', title: '2-1 Try It 5',
      kind: 'try_it', dueDate: '2026-12-01', lesson: '2-1', tryIt: 5,
    }).ledger;
    ledger = upsertColumn(ledger, {
      section: 'C', columnKey: 'TI:2-2:1', title: '2-2 Try It 1',
      kind: 'try_it', dueDate: '2026-12-07', lesson: '2-2', tryIt: 1,
    }).ledger;

    // u1 missed both 12/01 items + 12/07 item; u2 missed only 12/01 IXL
    ledger = setCellScore(ledger, { section: 'C', columnKey: 'IXL:2026-12-01:KQL', username: 'u1', score: 0, missing: true }).ledger;
    ledger = setCellScore(ledger, { section: 'C', columnKey: 'TI:2-1:5', username: 'u1', score: 0, missing: true }).ledger;
    ledger = setCellScore(ledger, { section: 'C', columnKey: 'TI:2-2:1', username: 'u1', score: 0, missing: true }).ledger;
    ledger = setCellScore(ledger, { section: 'C', columnKey: 'IXL:2026-12-01:KQL', username: 'u2', score: 0, missing: true }).ledger;

    const roster = [
      { username: 'u1', realName: 'Jordan Patel', section: 'C' },
      { username: 'u2', realName: 'Samira Brooks', section: 'C' },
    ];

    // On 2026-12-08: u1 gets 1 consolidated message for 12/01 IXL + 12/01 Try-It (12/07 not yet due)
    const q1 = buildNudgeQueue(ledger, { section: 'C', today: '2026-12-08', roster });
    expect(q1.counts).toMatchObject({ draftStudents: 2, suppressedStudents: 0, eligibleItems: 3, notYetDueCells: 1 });
    const u1Draft = q1.drafts.find((d) => d.username === 'u1');
    expect(u1Draft.body).toContain('IXL KQL');
    expect(u1Draft.body).toContain('https://www.ixl.com/math/algebra-2/transformations-of-quadratic-functions');
    expect(u1Draft.body).toContain('100/100');
    expect(u1Draft.body).toContain('2-1 Try It 5');
    expect(u1Draft.body).not.toContain('2-2 Try It 1');

    // Record sent on 2026-12-08 -> suppressed on 2026-12-10, re-eligible on 2026-12-15
    ledger = recordSentNudges(ledger, q1.drafts, { nowIso: '2026-12-08T18:00:00Z' });
    const q2 = buildNudgeQueue(ledger, { section: 'C', today: '2026-12-10', roster });
    expect(q2.counts.draftStudents).toBe(0);
    expect(q2.counts.suppressedStudents).toBe(2);

    const q3 = buildNudgeQueue(ledger, { section: 'C', today: '2026-12-15', roster });
    expect(q3.counts.draftStudents).toBe(2);
  });

  it('runs schoology-nudges CLI preview and record-sent cleanly in temp dir', () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2-nudge-'));
    try {
      const ledgerPath = join(dir, 'ledger.json');
      const rosterPath = join(dir, 'roster.csv');
      const outPath = join(dir, 'nudges.json');
      const sentPath = join(dir, 'sent.json');

      let ledger = createEmptyLedger();
      ledger = upsertColumn(ledger, {
        section: 'D', columnKey: 'IXL:2026-12-02:78A', title: '2026-12-02 IXL 78A',
        kind: 'ixl_engagement', dueDate: '2026-12-02', ixlCodes: ['78A'],
      }).ledger;
      ledger = setCellScore(ledger, { section: 'D', columnKey: 'IXL:2026-12-02:78A', username: 'u1', score: 0, missing: true }).ledger;
      saveLedger(ledger, ledgerPath);
      writeFileSync(rosterPath, 'realName,section,username,role\nJordan Patel,D,u1,student\n', 'utf8');

      const res = runCli(['--section', 'D', '--date', '2026-12-04', '--ledger', ledgerPath, '--roster', rosterPath, '--out', outPath]);
      expect(res.counts.D.draftStudents).toBe(1);

      const exported = JSON.parse(readFileSync(outPath, 'utf8'));
      writeFileSync(sentPath, JSON.stringify({ sent: exported.queues.D.drafts }), 'utf8');
      runCli(['--record-sent', sentPath, '--ledger', ledgerPath]);
      expect(loadLedger(ledgerPath).nudges).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
