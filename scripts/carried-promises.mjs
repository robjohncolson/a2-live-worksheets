#!/usr/bin/env node
// Nightly brief for Algebra 2 sections C, D, G: the promises the teacher made out loud, carried
// forward from block to block until the teacher marks them kept or dropped, plus the newest
// "Next prep". One file per section for its next class day.
//
//   node scripts/carried-promises.mjs                       # brief for each section's next class day
//   node scripts/carried-promises.mjs --section C           # one section
//   node scripts/carried-promises.mjs --today 2026-11-18    # pretend today is this date
//   node scripts/carried-promises.mjs --list [--section C]  # every promise with its id and state
//   node scripts/carried-promises.mjs --kept <id>           # close one promise (or --dropped <id>)
//   node scripts/carried-promises.mjs --reopen <id>         # undo a close
//   node scripts/carried-promises.mjs --dropped-before YYYY-MM-DD [--section C]   # bulk drop
//   node scripts/carried-promises.mjs --import-server-states   # one-time: copy the a2 server's done/
//        cancelled/deferred commitment states into the local ledger (read-only GET, idempotent, fails soft)
// The brief lists in full only promises first said in the last 14 days; older open ones are one line.
//   --root DIR   repo root to read inputs from (default: this repo)
//   --out DIR    where briefs + promises.json go (default <root>/roster-local/brief, gitignored)
//
// Does NOT pull: the 20:30 "A2 Tomorrow Draft" task already pulled
// roster-local/class-summaries/index.json. Needs the ../follow-alongs checkout (shared ledger code).
// Without that checkout it prints one message naming the expected path, writes nothing and exits 3
// (a CLI only: follow-alongs/scripts/nightly-brief.mjs --with-a2 runs it as a child process and reports
// any non-zero exit as "a2 carried-promises FAILED", so a missing checkout shows up, never crashes).
// CARRIED_PROMISES_LEDGER=<file> points at a different ledger module (tests use it).
// Writes <out>/<classDay>-<S>.md, <out>/promises.json (the ledger) and <out>/latest.json.
// Note: the Tomorrow note's lesson JSON may lag the rebuilt packets (teacher, 2026-11-17).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import '../lib/a2-year-plan.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LEDGER_MODULE = resolve(REPO_ROOT, '../follow-alongs/scripts/lib/promise-ledger.mjs');
export const EXIT_LEDGER_MISSING = 3;
export const SECTIONS = ['C', 'D', 'G'];
const COURSE = 'algebra2';
const { meetingDays, rangeEnd } = globalThis.A2YearPlan;

// Reads only two inputs (not the Desk lesson JSON, which the teacher may retire):
// data/a2-school-year.json (meeting days) and the pulled summary index (missing = []).
export function loadInputs(root) {
  const year = JSON.parse(readFileSync(resolve(root, 'data/a2-school-year.json'), 'utf8'));
  const indexPath = resolve(root, 'roster-local/class-summaries/index.json');
  let summaries = [];
  if (existsSync(indexPath)) {
    try { summaries = JSON.parse(readFileSync(indexPath, 'utf8')); } catch { summaries = []; }
  }
  if (!Array.isArray(summaries)) summaries = [];
  return { year, summaries: summaries.filter(s => s && s.date && s.section) };
}

export const addDays = (date, n) => new Date(Date.parse(date + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10);

export const todayInNewYork = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());

// The section's first meeting day on or after `date` (same rule as draft-tomorrow.mjs), or null.
export function nextClassDay(year, section, date) {
  return meetingDays(year, section, date, rangeEnd(year))[0] || null;
}

const VALUE_FLAGS = ['--section', '--today', '--root', '--out', '--kept', '--dropped', '--reopen', '--dropped-before'];
const isIso = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + 'T12:00:00Z'));

export function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--list') { args.list = true; continue; }
    if (key === '--import-server-states') { args.importServerStates = true; continue; }
    if (!VALUE_FLAGS.includes(key)) throw new Error(`unknown argument ${key}`);
    const value = argv[++i];
    if (!value || value.startsWith('--')) throw new Error(`${key} needs a value`);
    args[key.slice(2)] = value;
  }
  if (args.section !== undefined && !SECTIONS.includes(args.section)) throw new Error('--section must be C, D or G');
  for (const key of ['today', 'dropped-before']) {
    if (args[key] !== undefined && !isIso(args[key])) throw new Error(`--${key} must be YYYY-MM-DD`);
  }
  return args;
}

// "Wed Nov 18" for a YYYY-MM-DD date.
export function dayLabel(date) {
  return new Date(date + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

// The newest recording summary of the section dated before the class day, or null.
export function lastRecording(summaries, section, classDay) {
  return summaries.filter(s => s && s.section === section && s.date < classDay)
    .sort((a, b) => a.date.localeCompare(b.date)).pop() || null;
}

function nextPrepLines(recording) {
  const list = Array.isArray(recording?.nextPrep) ? recording.nextPrep.filter(x => typeof x === 'string' && x.trim()) : [];
  if (list.length === 0) return ['- None recorded.'];
  return list.map(item => `- ${item.replace(/\s+/g, ' ').trim()}`);
}

// promiseLines: the promise section body (promiseSectionLines from the ledger: recent in full, older as one line).
export function briefText({ section, classDay, openCount, promiseLines, recording }) {
  const lines = [
    `# Algebra 2 ${section} · ${dayLabel(classDay)} (next class ${classDay})`,
    `The full Tomorrow note (Do Now, quiz target, packet): roster-local/tomorrow/${classDay}-${section}.md`,
    `## Open promises (${openCount})`,
    ...promiseLines,
  ];
  if (recording) lines.push(`## Next prep (recording of ${recording.date})`, ...nextPrepLines(recording));
  else lines.push('## Next prep', 'No recordings yet.');
  lines.push(
    '## Close a promise',
    '`node scripts/carried-promises.mjs --kept <id>` (or --dropped <id>; bulk --dropped-before YYYY-MM-DD [--section C|D|G])',
  );
  return lines.join('\n') + '\n';
}

// The shared ledger module, or null (after one message on stderr) when it cannot be loaded.
export async function loadLedgerModule(path = process.env.CARRIED_PROMISES_LEDGER || LEDGER_MODULE) {
  if (!existsSync(path)) {
    console.error(`carried-promises: shared ledger code not found at ${path} (needs the ../follow-alongs checkout); nothing written`);
    return null;
  }
  try {
    return await import(pathToFileURL(path).href);
  } catch (error) {
    console.error(`carried-promises: shared ledger code at ${path} failed to load (${error.message}); nothing written`);
    return null;
  }
}

function listLines(ledger, sections) {
  return ledger.promises.filter(p => sections.includes(p.section))
    .map(p => `${p.state.padEnd(7)} ${p.id}  ${p.text}`);
}

// Close commands. Returns true when one ran (so main does not also write briefs).
function runCloseCommand(L, ledger, args, today, ledgerPath) {
  const id = args.kept || args.dropped || args.reopen;
  if (id) {
    const state = args.kept ? 'kept' : args.dropped ? 'dropped' : 'open';
    const entry = L.setState(ledger, id, state, today);
    L.saveLedger(ledgerPath, ledger);
    console.log(`${entry.id} -> ${entry.state}`);
    return true;
  }
  if (args['dropped-before']) {
    const count = L.dropBefore(ledger, args['dropped-before'], today, args.section || null);
    L.saveLedger(ledgerPath, ledger);
    console.log(`dropped ${count} open promise(s) first said before ${args['dropped-before']}`);
    return true;
  }
  return false;
}

// One-time: copy the a2 roster-server's done/cancelled/deferred commitment states into the local
// ledger (read-only GET; idempotent; a failed fetch changes nothing and still exits 0).
async function importServerStates(L, ledger, ledgerPath, sections, today) {
  const { rows, errors } = await L.fetchServerCommitments({ a2Root: REPO_ROOT, course: COURSE, sections });
  if (errors.length && !rows.length) return `import skipped, nothing changed: ${errors.join('; ')}`;
  const changed = L.applyServerStates(ledger, rows, today);
  L.saveLedger(ledgerPath, ledger);
  const warn = errors.length ? ` (partial: ${errors.join('; ')})` : '';
  return `imported server states: ${changed} local promise(s) closed${warn}`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const today = args.today || todayInNewYork();
  const root = args.root ? resolve(args.root) : REPO_ROOT;
  const outDir = resolve(args.out || resolve(root, 'roster-local/brief'));
  const ledgerPath = resolve(outDir, 'promises.json');
  const sections = args.section ? [args.section] : SECTIONS;
  const L = await loadLedgerModule();
  if (!L) {
    process.exitCode = EXIT_LEDGER_MISSING;
    return;
  }

  const inputs = loadInputs(root);
  const ledger = L.mergeSummaries(L.loadLedger(ledgerPath), inputs.summaries, { course: COURSE, sections: SECTIONS });

  if (args.importServerStates) {
    console.log(await importServerStates(L, ledger, ledgerPath, sections, today));
    return;
  }
  if (args.list) {
    for (const line of listLines(ledger, sections)) console.log(line);
    return;
  }
  if (runCloseCommand(L, ledger, args, today, ledgerPath)) return;

  mkdirSync(outDir, { recursive: true });
  const latest = [];
  for (const section of sections) {
    const classDay = nextClassDay(inputs.year, section, addDays(today, 1));
    if (!classDay) { console.log(`Section ${section}: no class day left`); continue; }
    const open = L.openFor(ledger, section);
    const recording = lastRecording(inputs.summaries, section, classDay);
    const file = resolve(outDir, `${classDay}-${section}.md`);
    const promiseLines = L.promiseSectionLines(open, today, `node scripts/carried-promises.mjs --list --section ${section}`);
    writeFileSync(file, briefText({ section, classDay, openCount: open.length, promiseLines, recording }));
    latest.push({
      section, nextMeeting: classDay, file, openPromises: open.length,
      recentPromises: L.splitByAge(open, today).recent.length, lastRecording: recording?.date || null,
    });
    console.log(`wrote ${file} (${open.length} open)`);
  }
  L.saveLedger(ledgerPath, ledger);
  writeFileSync(resolve(outDir, 'latest.json'), JSON.stringify({ generatedAt: new Date().toISOString(), sections: latest }, null, 2) + '\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error('carried-promises: ' + error.message); process.exitCode = 1; });
}
