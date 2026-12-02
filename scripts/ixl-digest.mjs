#!/usr/bin/env node
// Extensive IXL Digest & Make-Up Verification CLI for Periods C, D, G.
// Usage:
//   node scripts/ixl-digest.mjs --input ixl.csv --code KQL --section C --date 2026-12-02 [--mode engagement|group-jam|assignment|verify] [--commit]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_LEDGER_PATH,
  loadLedger,
  normalizeSection,
  saveLedger,
  todayNY,
} from '../lib/a2-gradebook-store.mjs';
import {
  buildIxlDigest,
  commitIxlDigestToLedger,
  loadCurriculumRefs,
  parseIxlInput,
  parseRosterCsv,
  renderDigestMarkdown,
  verifyMakeupClaims,
} from '../lib/a2-ixl-digest.mjs';
import { parseFlags } from './a2-gradebook.mjs';

export function runCli(argv = process.argv.slice(2)) {
  const flags = parseFlags(argv);
  if (!flags.input || !flags.section || flags.help) {
    console.log('Usage: node scripts/ixl-digest.mjs --input FILE --section C|D|G [--code CODE] [--date YYYY-MM-DD] [--mode engagement|group-jam|assignment|verify] [--roster CSV] [--aliases JSON] [--ledger JSON] [--out-dir DIR] [--verify-makeups JSON] [--commit] [--force-lower]');
    return { ok: true };
  }

  const section = normalizeSection(flags.section);
  const date = typeof flags.date === 'string' ? flags.date : todayNY();
  const mode = typeof flags.mode === 'string' ? flags.mode : 'engagement';
  const rawInput = readFileSync(flags.input, 'utf8');
  const ingest = parseIxlInput(rawInput, {
    code: typeof flags.code === 'string' ? flags.code : '',
    section,
    date,
    mode,
  });

  const rosterPath = flags.roster || resolve(`roster-local/roster-view-Period${section}.csv`);
  if (!existsSync(rosterPath)) {
    throw new Error(`Roster CSV not found: ${rosterPath}`);
  }
  const roster = parseRosterCsv(readFileSync(rosterPath, 'utf8'), {
    teacherSurname: process.env.A2_TEACHER_SURNAME || '',
  });

  const aliasesPath = flags.aliases || resolve('roster-local/ixl-aliases.json');
  const aliases = existsSync(aliasesPath) ? JSON.parse(readFileSync(aliasesPath, 'utf8')) : {};

  const ledgerPath = flags.ledger || DEFAULT_LEDGER_PATH;
  const ledger = loadLedger(ledgerPath);
  const refs = loadCurriculumRefs();

  const digest = buildIxlDigest({
    ingest,
    roster,
    aliases,
    existingLedger: ledger,
    section,
    date,
    mode,
    threshold: flags.threshold ? Number(flags.threshold) : null,
    ...refs,
  });

  let verifications = null;
  if (typeof flags['verify-makeups'] === 'string') {
    const claims = JSON.parse(readFileSync(flags['verify-makeups'], 'utf8'));
    verifications = verifyMakeupClaims(Array.isArray(claims) ? claims : (claims.claims || []), digest);
    digest.makeupVerifications = verifications;
  }

  const outDir = flags['out-dir'] || resolve('roster-local/ixl/digests');
  mkdirSync(outDir, { recursive: true });
  const baseName = `${date}-Period${section}-${ingest.code}`;
  const jsonOut = join(outDir, `${baseName}.json`);
  const mdOut = join(outDir, `${baseName}.md`);
  writeFileSync(jsonOut, JSON.stringify(digest, null, 2) + '\n', 'utf8');
  writeFileSync(mdOut, renderDigestMarkdown(digest), 'utf8');

  let commitResult = null;
  if (flags.commit) {
    commitResult = commitIxlDigestToLedger(ledger, digest, { forceLower: Boolean(flags['force-lower']) });
    saveLedger(commitResult.ledger, ledgerPath);
  }

  // Console prints sanitized summary + counts only (never student names).
  console.log(digest.planSnippet);
  if (verifications) {
    const verifiedCount = verifications.filter((v) => v.readyToUpdate).length;
    console.log(`Makeup verification: ${verifiedCount}/${verifications.length} claims verified >= ${digest.threshold}.`);
  }
  if (commitResult) {
    console.log(`Committed to ledger (${commitResult.columnKey}): ${JSON.stringify(commitResult.counts)}`);
  }
  return { digest, jsonOut, mdOut, verifications, commitResult };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    runCli();
  } catch (err) {
    console.error(`ixl-digest: ${err.message}`);
    process.exit(1);
  }
}
