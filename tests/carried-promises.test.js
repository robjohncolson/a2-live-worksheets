// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { briefText, EXIT_LEDGER_MISSING, lastRecording, loadLedgerModule, nextClassDay, parseArgs } from '../scripts/carried-promises.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = resolve(REPO_ROOT, 'scripts/carried-promises.mjs');
const REAL_YEAR = resolve(REPO_ROOT, 'data/a2-school-year.json');
const TODAY = '2026-11-18';

// The shared ledger code lives in the sibling follow-alongs checkout. A2 CI has no such checkout, so
// the tests that need it are skipped there (and run on the teacher's machine, where both repos sit
// side by side). Loaded dynamically so a missing file cannot fail the import of this test file.
const LEDGER_FILE = resolve(REPO_ROOT, '../follow-alongs/scripts/lib/promise-ledger.mjs');
const hasLedger = existsSync(LEDGER_FILE);
const ledgerLib = hasLedger ? await import(pathToFileURL(LEDGER_FILE).href) : null;
const { applyServerStates, promiseId, splitByAge } = ledgerLib || {};
const NEEDS_SIBLING = ' (skipped: needs the ../follow-alongs checkout)';

const weekday = date => new Date(date + 'T12:00:00Z').getUTCDay(); // 0 = Sunday
const MEETING_WEEKDAYS = { C: [1, 2, 4], D: [1, 3, 5], G: [2, 3, 4, 5] };

function summary(date, section, promises = [], nextPrep = []) {
  return { date, section, course: 'algebra2', promises, landed: [], studentQuestions: [], nextPrep };
}

const tmpRoots = [];
function makeRoot(summaries) {
  const root = mkdtempSync(resolve(tmpdir(), 'carried-promises-'));
  tmpRoots.push(root);
  mkdirSync(resolve(root, 'data'), { recursive: true });
  cpSync(REAL_YEAR, resolve(root, 'data/a2-school-year.json'));
  if (summaries) {
    mkdirSync(resolve(root, 'roster-local/class-summaries'), { recursive: true });
    writeFileSync(resolve(root, 'roster-local/class-summaries/index.json'), JSON.stringify(summaries));
  }
  return root;
}

function run(root, extraArgs = []) {
  return spawnSync(process.execPath, [SCRIPT, '--root', root, '--today', TODAY, ...extraArgs], { encoding: 'utf8' });
}

function latest(root) {
  return JSON.parse(readFileSync(resolve(root, 'roster-local/brief/latest.json'), 'utf8'));
}

function briefFor(root, section) {
  const entry = latest(root).sections.find(s => s.section === section);
  return { entry, text: readFileSync(entry.file, 'utf8') };
}

function listIds(root, section) {
  const out = run(root, ['--list', '--section', section]).stdout.trim().split('\n').filter(Boolean);
  return out.map(line => {
    const [state, id] = line.trim().split(/\s+/);
    return { state, id, line };
  });
}

afterEach(() => {
  while (tmpRoots.length) rmSync(tmpRoots.pop(), { recursive: true, force: true });
});

describe('parseArgs', () => {
  it('throws on an unknown flag', () => {
    expect(() => parseArgs(['--bogus'])).toThrow(/unknown argument/);
  });

  it('throws on a bad --section', () => {
    expect(() => parseArgs(['--section', 'Z'])).toThrow(/--section must be/);
  });

  it('parses boolean flags and values', () => {
    expect(parseArgs(['--list', '--import-server-states', '--section', 'D', '--today', TODAY])).toEqual({
      list: true, importServerStates: true, section: 'D', today: TODAY,
    });
  });

  it('rejects a missing value and a bad date', () => {
    expect(() => parseArgs(['--kept'])).toThrow(/needs a value/);
    expect(() => parseArgs(['--today', '11/18/2026'])).toThrow(/YYYY-MM-DD/);
  });
});

describe('lastRecording', () => {
  const list = [
    summary('2026-11-10', 'C'),
    summary('2026-11-12', 'C'),
    summary('2026-11-16', 'C'),
    summary('2026-11-13', 'D'),
  ];

  it('returns the newest summary of the section strictly before the class day', () => {
    expect(lastRecording(list, 'C', '2026-11-16').date).toBe('2026-11-12');
    expect(lastRecording(list, 'C', '2026-11-17').date).toBe('2026-11-16');
  });

  it('returns null when nothing qualifies', () => {
    expect(lastRecording(list, 'C', '2026-11-10')).toBeNull();
    expect(lastRecording(list, 'G', '2026-11-30')).toBeNull();
  });
});

describe('briefText', () => {
  it('writes heading, tomorrow pointer, open count (not line count) and next prep bullets', () => {
    const text = briefText({
      section: 'C', classDay: '2026-11-19', openCount: 5,
      promiseLines: ['- only one line shown'],
      recording: summary('2026-11-16', 'C', [], ['Bring the spare protractors', '  Review   the\nquiz  ']),
    });
    expect(text).toContain('# Algebra 2 C · Thursday, Nov 19 (next class 2026-11-19)');
    expect(text).toContain('roster-local/tomorrow/2026-11-19-C.md');
    expect(text).toContain('## Open promises (5)');
    expect(text).toContain('## Next prep (recording of 2026-11-16)');
    expect(text).toContain('- Bring the spare protractors');
    expect(text).toContain('- Review the quiz');
  });

  it('says "No recordings yet." when recording is null', () => {
    const text = briefText({ section: 'G', classDay: '2026-11-19', openCount: 0, promiseLines: ['- None open.'], recording: null });
    expect(text).toContain('## Next prep\nNo recordings yet.');
  });

  it('says "None recorded." for a recording without next prep', () => {
    const text = briefText({ section: 'C', classDay: '2026-11-19', openCount: 0, promiseLines: [], recording: summary('2026-11-16', 'C') });
    expect(text).toContain('- None recorded.');
  });
});

describe('nextClassDay (real school-year data)', () => {
  const year = JSON.parse(readFileSync(REAL_YEAR, 'utf8'));

  it('returns a school weekday on or after the date for every section', () => {
    for (const section of ['C', 'D', 'G']) {
      const day = nextClassDay(year, section, '2026-11-17');
      expect(day >= '2026-11-17').toBe(true);
      expect(MEETING_WEEKDAYS[section]).toContain(weekday(day));
    }
  });

  it('moves D from a Tuesday to Wednesday or later', () => {
    const day = nextClassDay(year, 'D', '2026-11-17');
    expect(weekday('2026-11-17')).toBe(2);
    expect(day > '2026-11-17').toBe(true);
    expect([3, 5, 1]).toContain(weekday(day));
  });
});

describe.skipIf(!hasLedger)('promise-ledger splitByAge' + NEEDS_SIBLING, () => {
  it('treats exactly 14 days old as older and 13 days as recent', () => {
    const open = [{ firstDate: '2026-11-04' }, { firstDate: '2026-11-05' }];
    const { recent, older } = splitByAge(open, TODAY);
    expect(older.map(p => p.firstDate)).toEqual(['2026-11-04']);
    expect(recent.map(p => p.firstDate)).toEqual(['2026-11-05']);
  });
});

describe.skipIf(!hasLedger)('carried-promises end to end' + NEEDS_SIBLING, () => {
  const OLD = 'Bring the spare protractors';
  const NEW = 'Post the factoring answer key';

  function standardRoot() {
    return makeRoot([
      summary('2026-10-20', 'C', [OLD]),
      summary('2026-11-16', 'C', [NEW], ['Review the quiz']),
    ]);
  }

  it('carries earlier promises into the brief and applies the 14-day window', () => {
    const root = standardRoot();
    const result = run(root);
    expect(result.status).toBe(0);

    const { entry, text } = briefFor(root, 'C');
    expect(entry.file.replace(/\\/g, '/')).toMatch(/roster-local\/brief\/\d{4}-\d{2}-\d{2}-C\.md$/);
    expect(text).toContain('## Open promises (2)');
    expect(text).toContain(NEW);
    expect(text).not.toContain(OLD);
    expect(text).toMatch(/1 older open promise \(last said 14\+ days ago\); list with `node scripts\/carried-promises\.mjs --list --section C`/);
    expect(text).toContain('## Next prep (recording of 2026-11-16)');
    expect(text).toContain('- Review the quiz');

    expect(entry.openPromises).toBe(2);
    expect(entry.recentPromises).toBe(1);
    expect(entry.lastRecording).toBe('2026-11-16');
  });

  it('--kept removes a promise from the brief and --reopen brings it back', () => {
    const root = standardRoot();
    run(root);
    const recent = listIds(root, 'C').find(p => p.line.includes(NEW));
    expect(recent.state).toBe('open');

    const kept = run(root, ['--kept', recent.id]);
    expect(kept.status).toBe(0);
    expect(kept.stdout).toContain(`${recent.id} -> kept`);
    run(root);
    let brief = briefFor(root, 'C');
    expect(brief.text).toContain('## Open promises (1)');
    expect(brief.text).not.toContain(NEW);

    const reopened = run(root, ['--reopen', recent.id]);
    expect(reopened.stdout).toContain(`${recent.id} -> open`);
    run(root);
    brief = briefFor(root, 'C');
    expect(brief.text).toContain('## Open promises (2)');
    expect(brief.text).toContain(NEW);
  });

  it('exits 1 on an unknown promise id', () => {
    const root = standardRoot();
    const result = run(root, ['--kept', '2026-01-01-C-deadbeef']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('no promise with id');
  });

  it('exits 1 on an unknown flag', () => {
    const result = run(standardRoot(), ['--nope']);
    expect(result.status).toBe(1);
  });

  it('works without a class-summaries folder', () => {
    const root = makeRoot(null);
    expect(existsSync(resolve(root, 'roster-local'))).toBe(false);
    const result = run(root);
    expect(result.status).toBe(0);
    for (const section of ['C', 'D', 'G']) {
      const { text } = briefFor(root, section);
      expect(text).toContain('No recordings yet.');
      expect(text).toContain('- None open.');
    }
  });

  it('gives a section with no recordings an empty brief', () => {
    const root = standardRoot();
    run(root);
    const { entry, text } = briefFor(root, 'G');
    expect(entry.openPromises).toBe(0);
    expect(entry.lastRecording).toBeNull();
    expect(text).toContain('- None open.');
    expect(text).toContain('No recordings yet.');
  });
});

describe.skipIf(!hasLedger)('applyServerStates' + NEEDS_SIBLING, () => {
  function entry(section, text, extra = {}) {
    return {
      id: promiseId('2026-11-10', section, text), course: 'algebra2', section, text,
      firstDate: '2026-11-10', dates: ['2026-11-10'], state: 'open', closedOn: null, upstreamMissing: false, ...extra,
    };
  }
  const TEXT = 'Bring the spare protractors';

  it('maps cancelled to dropped and done to kept, ignoring case, spacing and a trailing period', () => {
    const ledger = { schemaVersion: 1, promises: [entry('C', TEXT), entry('C', 'Post the answer key')] };
    const rows = [
      { kind: 'promise', status: 'cancelled', section: 'C', text: '  bring the  SPARE protractors.' },
      { kind: 'promise', status: 'done', section: 'C', text: 'Post the answer key' },
    ];
    expect(applyServerStates(ledger, rows, TODAY)).toBe(2);
    expect(ledger.promises[0]).toMatchObject({ state: 'dropped', importedFrom: 'server:cancelled', closedOn: TODAY });
    expect(ledger.promises[1]).toMatchObject({ state: 'kept', importedFrom: 'server:done' });
  });

  it('ignores open rows, prep rows and other sections', () => {
    const ledger = { schemaVersion: 1, promises: [entry('C', TEXT)] };
    const rows = [
      { kind: 'promise', status: 'open', section: 'C', text: TEXT },
      { kind: 'prep', status: 'done', section: 'C', text: TEXT },
      { kind: 'promise', status: 'done', section: 'D', text: TEXT },
    ];
    expect(applyServerStates(ledger, rows, TODAY)).toBe(0);
    expect(ledger.promises[0].state).toBe('open');
    expect(ledger.promises[0].importedFrom).toBeUndefined();
  });

  it('is idempotent', () => {
    const ledger = { schemaVersion: 1, promises: [entry('C', TEXT)] };
    const rows = [{ kind: 'promise', status: 'cancelled', section: 'C', text: TEXT }];
    expect(applyServerStates(ledger, rows, TODAY)).toBe(1);
    const snapshot = JSON.stringify(ledger);
    expect(applyServerStates(ledger, rows, '2026-11-20')).toBe(0);
    expect(JSON.stringify(ledger)).toBe(snapshot);
  });

  it('does not re-close a promise the teacher reopened after the import', () => {
    const ledger = { schemaVersion: 1, promises: [entry('C', TEXT)] };
    const rows = [{ kind: 'promise', status: 'cancelled', section: 'C', text: TEXT }];
    applyServerStates(ledger, rows, TODAY);
    // Teacher reopens locally (what setState(..., 'open') does).
    ledger.promises[0].state = 'open';
    ledger.promises[0].closedOn = null;
    expect(applyServerStates(ledger, rows, '2026-11-20')).toBe(0);
    expect(ledger.promises[0].state).toBe('open');
  });
});

describe('without the follow-alongs checkout', () => {
  const MISSING = resolve(tmpdir(), 'no-such-follow-alongs', 'promise-ledger.mjs');

  it('loadLedgerModule returns null and names the expected path', async () => {
    const messages = [];
    const original = console.error;
    console.error = text => messages.push(text);
    try {
      expect(await loadLedgerModule(MISSING)).toBeNull();
    } finally {
      console.error = original;
    }
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain(MISSING);
  });

  it('the script prints one message, writes nothing and exits 3 instead of crashing', () => {
    const root = makeRoot([summary('2026-11-16', 'C', ['Post the factoring answer key'])]);
    const result = spawnSync(process.execPath, [SCRIPT, '--root', root, '--today', TODAY], {
      encoding: 'utf8', env: { ...process.env, CARRIED_PROMISES_LEDGER: MISSING },
    });
    expect(result.status).toBe(EXIT_LEDGER_MISSING);
    expect(result.stderr).toContain(MISSING);
    expect(result.stderr.trim().split('\n')).toHaveLength(1);
    expect(existsSync(resolve(root, 'roster-local/brief'))).toBe(false);
  });
});
