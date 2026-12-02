import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createEmptyLedger, loadLedger } from '../lib/a2-gradebook-store.mjs';
import { parseRosterCsv } from '../lib/a2-ixl-digest.mjs';
import {
  buildFilledGeminiPrompt,
  commitApprovedTryIts,
  extractTryItsFromLatex,
  parseTryItVisionJson,
  reconcileVisionEntries,
  renderReviewHtml,
} from '../lib/a2-tryit-import.mjs';
import { runCli as runPromptCli } from '../scripts/build-tryit-prompt.mjs';
import { runCli as runImportCli } from '../scripts/import-tryit-grades.mjs';

const SYNTHETIC_TEX = `
\\wspart{Try It 5}{Write the equation of a transformed function}
What is the equation of $j$?
\\tnote{TE answers. a. $j(x)=(x-2)^2-5$ \\quad b. $j(x)=-x^2-1$}
\\wspart{IXL}{Practice for the quiz}
\\ixlrow{KQL $\\bigstar$}{Transformations of quadratic functions}{Quiz 1 and 5}
`;

const SYNTHETIC_ROSTER_CSV = [
  'realName,section,username,role',
  'Jordan Patel,C,jpatel_s1,student',
  'Samira Brooks,C,sbrooks_s2,student',
  'Devon Morales,C,dmorales_s3,student',
].join('\n');

describe('a2-tryit-import', () => {
  it('extracts Try-It answers and IXL rows from LaTeX packets (synthetic + real 2-1 if present)', () => {
    const parsed = extractTryItsFromLatex(SYNTHETIC_TEX);
    expect(parsed.tryIts).toHaveLength(1);
    expect(parsed.tryIts[0].n).toBe(5);
    expect(parsed.tryIts[0].answers[0]).toContain('(x-2)^2-5');
    expect(parsed.ixlSkills[0]).toMatchObject({ code: 'KQL', starred: true });

    const real21 = resolve('../Lesson_planning/a2_2-1_fast.tex');
    if (existsSync(real21)) {
      const realParsed = extractTryItsFromLatex(readFileSync(real21, 'utf8'));
      expect(realParsed.tryIts.some((t) => t.n === 5)).toBe(true);
      expect(realParsed.ixlSkills.some((s) => s.code === 'KQL')).toBe(true);
    }
  });

  it('builds a filled Gemini Web App prompt from the template', () => {
    const { tryIts } = extractTryItsFromLatex(SYNTHETIC_TEX);
    const prompt = buildFilledGeminiPrompt({
      section: 'C',
      lesson: '2-1',
      quizDate: '2026-12-04',
      album: 'A2 Period C 2-1 Try-Its',
      tryIts,
    });
    expect(prompt).toContain('- Section: C');
    expect(prompt).toContain('- Lesson: 2-1');
    expect(prompt).toContain('Try It 5');
    expect(prompt).toContain('(x-2)^2-5');
  });

  it('parses fenced vision JSON, reconciles roster, sorts exceptions first, and resolves S01 anonymize maps', () => {
    const roster = parseRosterCsv(SYNTHETIC_ROSTER_CSV);
    const fenced = '```json\n' + JSON.stringify({
      schemaVersion: 'a2-tryit-vision/v1',
      captureMode: 'google-photos',
      section: 'C',
      lesson: '2-1',
      quizDate: '2026-12-04',
      tryIts: [5],
      entries: [
        {
          photoRef: 'IMG_01.jpg',
          rawName: 'Jordan Patel',
          tryIt: 5,
          score: 10,
          missing: false,
          accuracy: 'correct',
          workDepth: 'full',
          confidence: 'high',
          flags: [],
          rationale: 'All steps correct.',
        },
        {
          photoRef: 'IMG_02.jpg',
          rawName: null,
          tryIt: 5,
          score: 7,
          missing: false,
          accuracy: 'minor-error',
          workDepth: 'partial',
          confidence: 'low',
          flags: ['illegible-name'],
          rationale: 'Name smeared.',
        },
      ],
    }) + '\n```';

    const doc = parseTryItVisionJson(fenced);
    const rec = reconcileVisionEntries(doc, { roster });
    expect(rec.summary.needsReviewCount).toBe(1);
    expect(rec.entries[0].flags).toContain('illegible-name'); // sorted first!
    expect(rec.missingFromBatch.map((m) => m.username)).toEqual(['sbrooks_s2', 'dmorales_s3']);

    // Anonymized S01 reverse-mapping
    const anonDoc = parseTryItVisionJson({
      schemaVersion: 'a2-tryit-vision/v1',
      captureMode: 'pdf-crop',
      section: 'C',
      lesson: '2-1',
      quizDate: '2026-12-04',
      tryIts: [5],
      entries: [
        { photoRef: 'S01_TI5.png', rawName: 'S01', tryIt: 5, score: 8, missing: false, confidence: 'high', flags: [], rationale: 'Good' },
      ],
    });
    const anonRec = reconcileVisionEntries(anonDoc, {
      roster,
      anonymizeMap: { S01: { username: 'sbrooks_s2', crops: { '5': 'packet_01/TI-5.png' } } },
    });
    expect(anonRec.entries[0].username).toBe('sbrooks_s2');
    expect(anonRec.entries[0].photoCropPath).toBe('packet_01/TI-5.png');

    const html = renderReviewHtml(rec, { roster });
    expect(html).toContain('Export Approved JSON');
    expect(html).toContain('Not in Batch (Mark Missing)');
  });

  it('commits approved Try-Its into ledger with never-lower-grade guard and runs CLIs in temp dir', () => {
    const dir = mkdtempSync(join(tmpdir(), 'a2-ti-'));
    try {
      const texPath = join(dir, 'a2_2-1_fast.tex');
      const promptOut = join(dir, 'prompt.md');
      const rosterPath = join(dir, 'roster.csv');
      const visionPath = join(dir, 'vision.json');
      const reviewOut = join(dir, 'review.html');
      const reconciledOut = join(dir, 'reconciled.json');
      const approvedPath = join(dir, 'approved.json');
      const ledgerPath = join(dir, 'ledger.json');

      writeFileSync(texPath, SYNTHETIC_TEX, 'utf8');
      writeFileSync(rosterPath, SYNTHETIC_ROSTER_CSV, 'utf8');

      const promptRes = runPromptCli([
        '--lesson', '2-1', '--section', 'C', '--date', '2026-12-04',
        '--tex', texPath, '--packet-map', join(dir, 'missing-map.json'), '--out', promptOut,
      ]);
      expect(existsSync(promptRes.outPath)).toBe(true);

      writeFileSync(visionPath, JSON.stringify({
        schemaVersion: 'a2-tryit-vision/v1',
        captureMode: 'google-photos',
        section: 'C',
        lesson: '2-1',
        quizDate: '2026-12-04',
        tryIts: [5],
        entries: [
          { photoRef: 'IMG_1.jpg', rawName: 'Jordan Patel', tryIt: 5, score: 9, missing: false, confidence: 'high', flags: [], rationale: 'Solid' },
        ],
      }), 'utf8');

      const imp = runImportCli([
        '--input', visionPath, '--roster', rosterPath,
        '--review-out', reviewOut, '--reconciled-out', reconciledOut,
      ]);
      expect(existsSync(imp.reviewOut)).toBe(true);

      writeFileSync(approvedPath, JSON.stringify({
        schemaVersion: 'a2-tryit-approved/v1',
        section: 'C',
        lesson: '2-1',
        quizDate: '2026-12-04',
        captureMode: 'google-photos',
        entries: [
          { username: 'jpatel_s1', tryIt: 5, score: 9, missing: false, photoRef: 'IMG_1.jpg', rationale: 'Solid' },
          { username: 'sbrooks_s2', tryIt: 5, score: 0, missing: true, photoRef: 'absent-from-batch', rationale: 'Missing' },
        ],
      }), 'utf8');

      runImportCli(['--commit', approvedPath, '--ledger', ledgerPath]);
      let ledger = loadLedger(ledgerPath);
      expect(ledger.cells['C/TI:2-1:5/jpatel_s1'].score).toBe(9);
      expect(ledger.cells['C/TI:2-1:5/sbrooks_s2'].missing).toBe(true);

      // Lower score blocked; make-up raises Missing -> 8
      const secondPass = commitApprovedTryIts(ledger, {
        schemaVersion: 'a2-tryit-approved/v1',
        section: 'C',
        lesson: '2-1',
        quizDate: '2026-12-04',
        entries: [
          { username: 'jpatel_s1', tryIt: 5, score: 6, missing: false, photoRef: 'IMG_2.jpg' },
          { username: 'sbrooks_s2', tryIt: 5, score: 8, missing: false, photoRef: 'IMG_3.jpg' },
        ],
      });
      expect(secondPass.counts.blockedLower).toBe(1);
      expect(secondPass.ledger.cells['C/TI:2-1:5/jpatel_s1'].score).toBe(9);
      expect(secondPass.ledger.cells['C/TI:2-1:5/sbrooks_s2']).toMatchObject({ score: 8, missing: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
