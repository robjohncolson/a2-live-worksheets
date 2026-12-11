import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEmptyLedger, loadLedger, setCellScore } from '../lib/a2-gradebook-store.mjs';
import {
  buildIxlDigest,
  commitIxlDigestToLedger,
  loadCurriculumRefs,
  matchStudentToRoster,
  parseIxlInput,
  parseRosterCsv,
  verifyMakeupClaims,
} from '../lib/a2-ixl-digest.mjs';
import { runCli } from '../scripts/ixl-digest.mjs';

const SYNTHETIC_CSV = [
  'realName,section,username,role',
  'Jordan Patel,C,jpatel_s1,student',
  'Taylor Chen,C,tchen_s2,student',
  'Taylor Lopez,C,tlopez_s3,student',
  'Samira Brooks,C,sbrooks_s4,student',
  'Devon Morales,C,dmorales_s5,student',
  'Teacher Admin,C,teacher01,teacher',
].join('\n');

describe('a2-ixl-digest', () => {
  it('parses roster CSV skipping teacher rows and parses all 3 IXL formats', () => {
    const roster = parseRosterCsv(SYNTHETIC_CSV);
    expect(roster).toHaveLength(5);
    expect(roster.some((r) => r.username === 'teacher01')).toBe(false);

    // Format 1: a2-ixl-ingest/v1
    const f1 = parseIxlInput(JSON.stringify({
      schemaVersion: 'a2-ixl-ingest/v1',
      code: 'KQL',
      section: 'C',
      date: '2026-12-02',
      rows: [{ rawName: 'Patel, Jordan', smartScore: 68, questions: 14 }],
    }));
    expect(f1.detectedFormat).toBe('a2-ixl-ingest/v1');
    expect(f1.rows[0].smartScore).toBe(68);

    // Format 2: tools/ixl/ixl_skill_status.py analytics JSON
    const f2 = parseIxlInput(JSON.stringify({
      rows: { KQL: [{ fn: 'Jordan', ln: 'Patel', s: 65, q: 12 }] },
    }), { code: 'KQL', section: 'C', date: '2026-12-02' });
    expect(f2.detectedFormat).toBe('ixl-analytics-json');
    expect(f2.rows[0]).toMatchObject({ rawName: 'Jordan Patel', smartScore: 65, questions: 12 });

    // Format 3: Pasted CSV / TSV table
    const f3 = parseIxlInput(
      'Student,SmartScore,Questions Answered\n"Patel, Jordan",62,11\nSamira,45,25',
      { code: 'KQL', section: 'C', date: '2026-12-02' }
    );
    expect(f3.detectedFormat).toBe('pasted-table');
    expect(f3.rows).toHaveLength(2);
    expect(f3.rows[1]).toMatchObject({ rawName: 'Samira', smartScore: 45, questions: 25 });
  });

  it('matches students strictly and refuses to guess ambiguous single names', () => {
    const roster = parseRosterCsv(SYNTHETIC_CSV);
    expect(matchStudentToRoster('Patel, Jordan', roster).student?.username).toBe('jpatel_s1');
    // Unique first name works
    expect(matchStudentToRoster('Samira', roster).student?.username).toBe('sbrooks_s4');
    // Two Taylors in Period C -> MUST be ambiguous
    expect(matchStudentToRoster('Taylor', roster).status).toBe('ambiguous');
    // Alias resolves ambiguity
    expect(matchStudentToRoster('Taylor', roster, { Taylor: 'tchen_s2' }).student?.username).toBe('tchen_s2');
    expect(matchStudentToRoster('Unknown Person', roster).status).toBe('unmatched');
  });

  it('builds extensive digest with Promotion Watch, curriculum impact, and zero-name snippet', () => {
    const roster = parseRosterCsv(SYNTHETIC_CSV);
    const refs = loadCurriculumRefs();
    const ingest = parseIxlInput([
      'Student\tSmartScore\tQuestions',
      'Jordan Patel\t72\t14',
      'Taylor Chen\t54\t24',
      'Taylor Lopez\t35\t2',
      'Samira Brooks\t48\t22',
    ].join('\n'), { code: '78A', section: 'C', date: '2026-12-02', mode: 'engagement' });

    const digest = buildIxlDigest({ ingest, roster, ...refs });
    expect(digest.metrics.activeCount).toBe(5);
    expect(digest.metrics.passedCount).toBe(1);
    expect(digest.metrics.missingCount).toBe(4);
    expect(digest.metrics.nearCutoffCount).toBe(1); // 54 is 50..59
    expect(digest.promotionWatch.recommended).toBe(true);
    expect(digest.curriculum.skillName).toBe('Domain and range');
    expect(digest.curriculum.lessonMatches.some((l) => l.lesson === '1-1')).toBe(true);
    expect(digest.curriculum.atRiskTopicItems.length).toBeGreaterThan(0);

    // Zero-name guarantee on planSnippet
    for (const student of roster) {
      expect(digest.planSnippet).not.toContain(student.realName);
      expect(digest.planSnippet).not.toContain(student.username);
    }

    // Effort flags
    const taylorC = digest.students.find((s) => s.username === 'tchen_s2');
    expect(taylorC.effortFlags).toContain('rollback_frustration');
    const taylorL = digest.students.find((s) => s.username === 'tlopez_s3');
    expect(taylorL.effortFlags).toContain('quick_quit');
  });

  it('verifies make-up claims and commits MAKEUP_CLEARED into ledger without lowering grades', () => {
    const roster = parseRosterCsv(SYNTHETIC_CSV);
    let ledger = createEmptyLedger();

    // Day 1: Samira is Missing on 78A, Jordan passes
    const day1 = buildIxlDigest({
      ingest: parseIxlInput('Name,SmartScore,Questions\nJordan Patel,80,12\nSamira Brooks,40,10', {
        code: '78A', section: 'C', date: '2026-12-02', mode: 'engagement',
      }),
      roster,
      existingLedger: ledger,
    });
    ledger = commitIxlDigestToLedger(ledger, day1).ledger;
    expect(ledger.cells['C/IXL:2026-12-02:78A/sbrooks_s4'].missing).toBe(true);

    // Day 2: Samira sends screenshot claiming SmartScore 64; Devon claims 55 (below cutoff)
    const day2 = buildIxlDigest({
      ingest: parseIxlInput('Name,SmartScore,Questions\nJordan Patel,50,5\nSamira Brooks,64,18\nDevon Morales,55,15', {
        code: '78A', section: 'C', date: '2026-12-02', mode: 'engagement',
      }),
      roster,
      existingLedger: ledger,
    });
    const samiraRow = day2.students.find((s) => s.username === 'sbrooks_s4');
    expect(samiraRow.gradeAction).toBe('MAKEUP_CLEARED');

    const claims = verifyMakeupClaims([
      { username: 'sbrooks_s4', claimedCode: '78A' },
      { username: 'dmorales_s5', claimedCode: '78A' },
    ], day2);
    expect(claims[0]).toMatchObject({ status: 'VERIFIED', observedSmartScore: 64, readyToUpdate: true });
    expect(claims[1]).toMatchObject({ status: 'BELOW_THRESHOLD', observedSmartScore: 55, readyToUpdate: false });

    const committed = commitIxlDigestToLedger(ledger, day2);
    // Samira cleared Missing -> 100 (Option A Engagement); Jordan's existing 100 is NOT lowered even though day2 row had 50
    expect(committed.ledger.cells['C/IXL:2026-12-02:78A/sbrooks_s4']).toMatchObject({ score: 100, missing: false });
    expect(committed.ledger.cells['C/IXL:2026-12-02:78A/jpatel_s1']).toMatchObject({ score: 100, missing: false });
    expect(committed.counts.blockedLower).toBe(1);
    const col = committed.ledger.columns['C/IXL:2026-12-02:78A'];
    expect(col.title).toContain('78A');
    expect(col.ixlUrls['78A']).toContain('https://www.ixl.com/');
    expect(col.description).toContain('<a href="https://www.ixl.com/');
  });

  it('scores live Group Jams as 100 + 1 per correct and marks non-starters Missing', () => {
    const roster = parseRosterCsv(SYNTHETIC_CSV);
    const ingest = parseIxlInput(
      'Student,Score\nJordan Patel,5/6\nTaylor Chen,3/6\n',
      { code: 'L8C', section: 'G', date: '2026-12-02', mode: 'group-jam' }
    );
    const digest = buildIxlDigest({ ingest, roster, section: 'C' });
    const jordan = digest.students.find((s) => s.username === 'jpatel_s1');
    const taylorC = digest.students.find((s) => s.username === 'tchen_s2');
    const samira = digest.students.find((s) => s.username === 'sbrooks_s4');
    expect(jordan).toMatchObject({ points: 105, missing: false, gradeAction: 'PASS' });
    expect(taylorC).toMatchObject({ points: 103, missing: false, gradeAction: 'PASS' });
    expect(samira).toMatchObject({ points: 0, missing: true, gradeAction: 'MISSING' });
  });

  it('awards 90% of maxPoints for a missed Group Jam later at SmartScore 60, and does not lower existing 95 or 100', () => {
    const roster = parseRosterCsv(SYNTHETIC_CSV);
    let ledger = createEmptyLedger();
    const day1 = buildIxlDigest({
      ingest: parseIxlInput('Student,Score\nJordan Patel,5/6\n', {
        code: 'L8C', section: 'C', date: '2026-12-02', mode: 'group-jam',
      }),
      roster,
      existingLedger: ledger,
    });
    ledger = commitIxlDigestToLedger(ledger, day1).ledger;
    expect(ledger.cells['C/IXL:2026-12-02:L8C/sbrooks_s4']).toMatchObject({ score: 0, missing: true });
    expect(ledger.cells['C/IXL:2026-12-02:L8C/jpatel_s1']).toMatchObject({ score: 105, missing: false });

    // Teacher-pinned-looking high scores should not be lowered when a make-up digest runs.
    ledger = setCellScore(ledger, {
      section: 'C', columnKey: 'IXL:2026-12-02:L8C', username: 'tchen_s2',
      score: 95, missing: false, source: 'teacher', forceLower: true,
    }).ledger;
    ledger = setCellScore(ledger, {
      section: 'C', columnKey: 'IXL:2026-12-02:L8C', username: 'tlopez_s3',
      score: 100, missing: false, source: 'teacher', forceLower: true,
    }).ledger;

    const day2 = buildIxlDigest({
      ingest: parseIxlInput(
        'Student,SmartScore,Questions\nSamira Brooks,64,18\nDevon Morales,55,15\nTaylor Chen,80,20\nTaylor Lopez,90,20\nJordan Patel,40,8\n',
        { code: 'L8C', section: 'C', date: '2026-12-02', mode: 'group-jam' },
      ),
      roster,
      existingLedger: ledger,
    });
    const samira = day2.students.find((s) => s.username === 'sbrooks_s4');
    const devon = day2.students.find((s) => s.username === 'dmorales_s5');
    expect(samira).toMatchObject({ points: 90, missing: false, gradeAction: 'MAKEUP_CLEARED' });
    expect(devon).toMatchObject({ points: 0, missing: true, gradeAction: 'MISSING' });

    const committed = commitIxlDigestToLedger(ledger, day2);
    expect(committed.ledger.cells['C/IXL:2026-12-02:L8C/sbrooks_s4']).toMatchObject({ score: 90, missing: false });
    expect(committed.ledger.cells['C/IXL:2026-12-02:L8C/dmorales_s5']).toMatchObject({ score: 0, missing: true });
    expect(committed.ledger.cells['C/IXL:2026-12-02:L8C/tchen_s2']).toMatchObject({ score: 95, missing: false });
    expect(committed.ledger.cells['C/IXL:2026-12-02:L8C/tlopez_s3']).toMatchObject({ score: 100, missing: false });
    expect(committed.ledger.cells['C/IXL:2026-12-02:L8C/jpatel_s1']).toMatchObject({ score: 105, missing: false });
    expect(committed.counts.blockedLower).toBeGreaterThanOrEqual(2);
  });

  it('rounds 90% of a non-100 maxPoints Group Jam make-up', () => {
    const roster = parseRosterCsv(SYNTHETIC_CSV);
    const ledger = createEmptyLedger();
    ledger.preferences = { byKind: { ixl_engagement: { maxPoints: 10 } } };
    const digest = buildIxlDigest({
      ingest: parseIxlInput('Student,SmartScore,Questions\nSamira Brooks,72,16\n', {
        code: 'L8C', section: 'C', date: '2026-12-02', mode: 'group-jam',
      }),
      roster,
      existingLedger: ledger,
    });
    const samira = digest.students.find((s) => s.username === 'sbrooks_s4');
    expect(digest.maxPoints).toBe(10);
    expect(samira).toMatchObject({ points: 9, missing: false });
  });

  it('runs scripts/ixl-digest.mjs CLI end-to-end in a temp directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2-ixl-'));
    try {
      const rosterPath = join(dir, 'roster.csv');
      const inputPath = join(dir, 'ixl.csv');
      const ledgerPath = join(dir, 'ledger.json');
      const outDir = join(dir, 'digests');
      const claimsPath = join(dir, 'claims.json');

      writeFileSync(rosterPath, SYNTHETIC_CSV, 'utf8');
      writeFileSync(inputPath, 'Student,SmartScore,Questions\nJordan Patel,75,10\nTaylor Chen,60,15\n', 'utf8');
      writeFileSync(claimsPath, JSON.stringify([{ username: 'tchen_s2' }]), 'utf8');

      const res = runCli([
        '--input', inputPath,
        '--code', '78A',
        '--section', 'C',
        '--date', '2026-12-02',
        '--roster', rosterPath,
        '--ledger', ledgerPath,
        '--out-dir', outDir,
        '--verify-makeups', claimsPath,
        '--commit',
      ]);

      expect(existsSync(res.jsonOut)).toBe(true);
      expect(existsSync(res.mdOut)).toBe(true);
      expect(readFileSync(res.mdOut, 'utf8')).toContain('Jordan Patel');
      expect(res.verifications[0].readyToUpdate).toBe(true);

      const savedLedger = loadLedger(ledgerPath);
      expect(savedLedger.cells['C/IXL:2026-12-02:78A/jpatel_s1'].score).toBe(100);
      expect(savedLedger.cells['C/IXL:2026-12-02:78A/sbrooks_s4'].missing).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
