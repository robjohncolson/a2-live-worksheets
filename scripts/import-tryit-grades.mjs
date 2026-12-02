#!/usr/bin/env node
// Imports Gemini Web App / In-IDE Try-It vision JSON, builds local review UI, and commits approved grades.
// Usage:
//   node scripts/import-tryit-grades.mjs --input vision.json --roster roster.csv [--anonymize-map map.json] [--review-out review.html]
//   node scripts/import-tryit-grades.mjs --commit approved.json [--ledger PATH] [--force-lower]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_LEDGER_PATH, loadLedger, saveLedger } from '../lib/a2-gradebook-store.mjs';
import { parseRosterCsv } from '../lib/a2-ixl-digest.mjs';
import {
  commitApprovedTryIts,
  parseTryItVisionJson,
  reconcileVisionEntries,
  renderReviewHtml,
} from '../lib/a2-tryit-import.mjs';
import { parseFlags } from './a2-gradebook.mjs';

export function runCli(argv = process.argv.slice(2)) {
  const flags = parseFlags(argv);

  if (flags.help || (!flags.input && !flags.commit)) {
    console.log('Usage:\n  node scripts/import-tryit-grades.mjs --input vision.json [--roster CSV] [--aliases JSON] [--anonymize-map JSON] [--review-out HTML] [--reconciled-out JSON]\n  node scripts/import-tryit-grades.mjs --commit approved.json [--ledger JSON] [--force-lower]');
    return { ok: true };
  }

  if (typeof flags.commit === 'string') {
    const ledgerPath = flags.ledger || DEFAULT_LEDGER_PATH;
    const ledger = loadLedger(ledgerPath);
    const approvedDoc = JSON.parse(readFileSync(flags.commit, 'utf8'));
    const res = commitApprovedTryIts(ledger, approvedDoc, { forceLower: Boolean(flags['force-lower']) });
    saveLedger(res.ledger, ledgerPath);
    console.log(JSON.stringify({ ok: true, ledgerPath, ...res.counts }));
    return res;
  }

  const visionDoc = parseTryItVisionJson(readFileSync(flags.input, 'utf8'));
  const rosterPath = flags.roster || resolve(`roster-local/roster-view-Period${visionDoc.section}.csv`);
  if (!existsSync(rosterPath)) {
    throw new Error(`Roster CSV not found: ${rosterPath}`);
  }
  const roster = parseRosterCsv(readFileSync(rosterPath, 'utf8'), {
    teacherSurname: process.env.A2_TEACHER_SURNAME || '',
  });
  const aliasesPath = flags.aliases || resolve('roster-local/name-aliases.json');
  const aliases = existsSync(aliasesPath) ? JSON.parse(readFileSync(aliasesPath, 'utf8')) : {};
  const anonymizeMap = typeof flags['anonymize-map'] === 'string' && existsSync(flags['anonymize-map'])
    ? JSON.parse(readFileSync(flags['anonymize-map'], 'utf8'))
    : null;

  const reconciled = reconcileVisionEntries(visionDoc, { roster, aliases, anonymizeMap });
  const reviewOut = flags['review-out']
    || resolve(`roster-local/grading/review/${visionDoc.lesson}-Period${visionDoc.section}.html`);
  const reconciledOut = flags['reconciled-out']
    || resolve(`roster-local/grading/review/${visionDoc.lesson}-Period${visionDoc.section}-reconciled.json`);

  mkdirSync(dirname(reviewOut), { recursive: true });
  mkdirSync(dirname(reconciledOut), { recursive: true });
  writeFileSync(reviewOut, renderReviewHtml(reconciled, { roster }), 'utf8');
  writeFileSync(reconciledOut, JSON.stringify(reconciled, null, 2) + '\n', 'utf8');

  // Counts only — never print student names.
  console.log(JSON.stringify({ ok: true, reviewOut, reconciledOut, summary: reconciled.summary }));
  return { reconciled, reviewOut, reconciledOut };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    runCli();
  } catch (err) {
    console.error(`import-tryit-grades: ${err.message}`);
    process.exit(1);
  }
}
