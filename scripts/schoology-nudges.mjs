#!/usr/bin/env node
// Granular Schoology Nudge Queue CLI (preview/export default; never prints student names).
// Usage:
//   node scripts/schoology-nudges.mjs --section C --date 2026-12-04 [--ledger PATH] [--roster CSV] [--out PATH]
//   node scripts/schoology-nudges.mjs --record-sent sent.json [--ledger PATH]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_LEDGER_PATH,
  loadLedger,
  normalizeSection,
  saveLedger,
  todayNY,
} from '../lib/a2-gradebook-store.mjs';
import { parseRosterCsv } from '../lib/a2-ixl-digest.mjs';
import { buildNudgeQueue, recordSentNudges } from '../lib/a2-nudge-queue.mjs';
import { parseFlags } from './a2-gradebook.mjs';

export function runCli(argv = process.argv.slice(2)) {
  const flags = parseFlags(argv);
  if (flags.help || (!flags.section && !flags['record-sent'])) {
    console.log('Usage:\n  node scripts/schoology-nudges.mjs --section C|D|G|ALL [--date YYYY-MM-DD] [--ledger JSON] [--roster CSV] [--uid-map JSON] [--out JSON]\n  node scripts/schoology-nudges.mjs --record-sent sent.json [--ledger JSON]');
    return { ok: true };
  }

  const ledgerPath = flags.ledger || DEFAULT_LEDGER_PATH;
  const ledger = loadLedger(ledgerPath);

  if (typeof flags['record-sent'] === 'string') {
    const sent = JSON.parse(readFileSync(flags['record-sent'], 'utf8'));
    const next = recordSentNudges(ledger, Array.isArray(sent) ? sent : (sent.sent || []));
    saveLedger(next, ledgerPath);
    console.log(JSON.stringify({ ok: true, recorded: (Array.isArray(sent) ? sent : (sent.sent || [])).length }));
    return { ok: true };
  }

  const sections = String(flags.section).toUpperCase() === 'ALL'
    ? ['C', 'D', 'G']
    : [normalizeSection(flags.section)];
  const today = typeof flags.date === 'string' ? flags.date : todayNY();
  const uidMap = typeof flags['uid-map'] === 'string' && existsSync(flags['uid-map'])
    ? JSON.parse(readFileSync(flags['uid-map'], 'utf8'))
    : {};

  const queues = {};
  const countsSummary = {};
  for (const sec of sections) {
    const rosterPath = flags.roster || resolve(`roster-local/roster-view-Period${sec}.csv`);
    const roster = existsSync(rosterPath)
      ? parseRosterCsv(readFileSync(rosterPath, 'utf8'), { teacherSurname: process.env.A2_TEACHER_SURNAME || '' })
      : [];
    const q = buildNudgeQueue(ledger, { section: sec, today, roster, uidMap });
    queues[sec] = q;
    countsSummary[sec] = q.counts;
  }

  const outPath = flags.out || resolve(`roster-local/gradebook/nudges-${today}.json`);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify({ today, queues }, null, 2) + '\n', 'utf8');

  // Counts only to stdout — never print student names.
  console.log(JSON.stringify({ ok: true, today, outPath, counts: countsSummary }));
  return { ok: true, outPath, queues, counts: countsSummary };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    runCli();
  } catch (err) {
    console.error(`schoology-nudges: ${err.message}`);
    process.exit(1);
  }
}
