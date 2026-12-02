import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export const SCHEMA_VERSION = 'a2-gradebook-ledger/v1';

export const SECTIONS = {
  C: { courseId: '8537065947', meetingDays: [1, 2, 4] },
  D: { courseId: '8537065922', meetingDays: [1, 3, 5] },
  G: { courseId: '8537065934', meetingDays: [2, 3, 4, 5] },
};

export const QUARTERS = {
  Q1: { start: '2026-09-02', end: '2026-11-06' },
  Q2: { start: '2026-11-09', end: '2027-01-22' },
  Q3: { start: '2027-01-25', end: '2027-04-14' },
  Q4: { start: '2027-04-15', end: '2027-06-17' },
};

export const CATEGORY_MINIMUMS = {
  Assessments: 4,
  Assignments: 10,
  Engagement: 10,
};

export const KIND_RULES = {
  ixl_engagement: { category: 'Engagement', maxPoints: 10, smartScoreCutoff: 60 },
  ixl_assignment: { category: 'Assignments', maxPoints: 10, smartScoreCutoff: 70 },
  try_it: { category: 'Assignments', maxPoints: 10 },
  quiz: { category: 'Assessments', maxPoints: 20 },
  topic_assessment: { category: 'Assessments', maxPoints: 100 },
};

export const DEFAULT_LEDGER_PATH = resolve('roster-local/gradebook/ledger.json');

/** Return YYYY-MM-DD in America/New_York school timezone. */
export function todayNY(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/** Return ISO-like local timestamp string in America/New_York or UTC fallback. */
export function nowIsoNY(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  return date.toISOString();
}

/** Resolve 'Q1'..'Q4' for an ISO date string, or null if outside all quarters. */
export function quarterForDate(isoDate) {
  if (!isoDate || typeof isoDate !== 'string') return null;
  for (const [quarter, bounds] of Object.entries(QUARTERS)) {
    if (isoDate >= bounds.start && isoDate <= bounds.end) return quarter;
  }
  return null;
}

/** Normalize 'C', 'PeriodC', 'period c' -> 'C' | 'D' | 'G'. */
export function normalizeSection(section) {
  const letter = String(section || '').trim().replace(/^Period/i, '').trim().toUpperCase();
  if (!SECTIONS[letter]) {
    throw new Error(`Invalid section "${section}"; expected C, D, or G`);
  }
  return letter;
}

function formatIxlList(ixlCodes = [], ixlSkillNames = {}) {
  const codes = (Array.isArray(ixlCodes) ? ixlCodes : []).filter(Boolean);
  if (!codes.length) return '';
  return codes
    .map((code) => (ixlSkillNames[code] ? `${code} (${ixlSkillNames[code]})` : code))
    .join(', ');
}

/** Build deterministic self-serve student make-up description for Schoology. */
export function buildColumnDescription({
  kind,
  title = '',
  lesson = '',
  tryIt = null,
  ixlCodes = [],
  ixlSkillNames = {},
}) {
  const ixlSummary = formatIxlList(ixlCodes, ixlSkillNames);

  if (kind === 'ixl_engagement') {
    const skillLabel = ixlSummary || title || 'assigned IXL skill';
    return (
      `Daily IXL Engagement: ${skillLabel}. ` +
      'Absent or marked Missing? Reach SmartScore 60 on this IXL skill and send a screenshot via Schoology message so I can verify on IXL and update your grade to 10/10.'
    );
  }

  if (kind === 'ixl_assignment') {
    const skillLabel = ixlSummary || title || 'assigned IXL skill';
    return (
      `IXL Assignment: ${skillLabel}. ` +
      'Reach SmartScore 70 on this IXL skill for full credit (10/10), and send a screenshot via Schoology message if completed late for verification.'
    );
  }

  if (kind === 'try_it') {
    const lessonPart = lesson ? `Lesson ${lesson}` : 'this lesson';
    const tryItPart = tryIt != null ? `Try It ${tryIt}` : (title || 'this Try It');
    return (
      `${lessonPart} — ${tryItPart}. Graded on accuracy and depth of work (10 pts). ` +
      'Missing or want a higher grade? Complete or revise this Try It with full work in your packet and turn it in anytime.'
    );
  }

  if (kind === 'quiz') {
    const lessonPart = lesson ? `Lesson ${lesson} Quiz` : (title || 'Lesson Quiz');
    const makeupPart = ixlSummary ? `Make-up IXL skill(s): ${ixlSummary}. ` : '';
    return (
      `${lessonPart} (20 pts). ` +
      `${makeupPart}To make up or replace your quiz score, complete the assigned IXL make-up skill(s) and send a screenshot via Schoology message for verification (full replacement, never lowers your grade).`
    );
  }

  if (kind === 'topic_assessment') {
    const testLabel = title || 'Unit Assessment';
    const makeupPart = ixlSummary ? `Make-up IXL skill set: ${ixlSummary}. ` : '';
    return (
      `${testLabel} (100 pts). ` +
      `${makeupPart}To make up or replace your assessment score, complete the assigned unit IXL recovery set and send a screenshot via Schoology message for verification (full replacement, never lowers your grade).`
    );
  }

  return title || '';
}

/** Create a fresh a2-gradebook-ledger/v1 structure. */
export function createEmptyLedger(nowIso = new Date().toISOString()) {
  return {
    schemaVersion: SCHEMA_VERSION,
    updatedAt: nowIso,
    sections: structuredClone(SECTIONS),
    columns: {},
    cells: {},
    nudges: [],
    makeupInbox: [],
  };
}

/** Load ledger JSON from disk, or return an empty ledger if file does not exist. */
export function loadLedger(filePath = DEFAULT_LEDGER_PATH) {
  if (!existsSync(filePath)) return createEmptyLedger();
  const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  if (!parsed || parsed.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(`Unsupported ledger schemaVersion in ${filePath}`);
  }
  return {
    ...createEmptyLedger(parsed.updatedAt),
    ...parsed,
    sections: { ...SECTIONS, ...(parsed.sections || {}) },
    columns: parsed.columns || {},
    cells: parsed.cells || {},
    nudges: Array.isArray(parsed.nudges) ? parsed.nudges : [],
    makeupInbox: Array.isArray(parsed.makeupInbox) ? parsed.makeupInbox : [],
  };
}

/** Atomically persist ledger JSON to disk. */
export function saveLedger(ledger, filePath = DEFAULT_LEDGER_PATH) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(ledger, null, 2) + '\n', 'utf8');
  renameSync(tmpPath, filePath);
  return filePath;
}

export function columnRecordKey(section, columnKey) {
  return `${normalizeSection(section)}/${columnKey}`;
}

export function cellRecordKey(section, columnKey, username) {
  return `${normalizeSection(section)}/${columnKey}/${String(username || '').trim()}`;
}

/** Create or update a column definition in the ledger (immutable return). */
export function upsertColumn(ledger, input) {
  const section = normalizeSection(input.section);
  const columnKey = String(input.columnKey || '').trim();
  if (!columnKey) throw new Error('columnKey is required');

  const rule = KIND_RULES[input.kind];
  if (!rule) {
    throw new Error(`Invalid kind "${input.kind}"; expected ${Object.keys(KIND_RULES).join(', ')}`);
  }

  const key = columnRecordKey(section, columnKey);
  const existing = ledger.columns[key] || null;
  const maxPoints = Number.isFinite(Number(input.maxPoints)) ? Number(input.maxPoints) : rule.maxPoints;
  const ixlCodes = Array.isArray(input.ixlCodes)
    ? [...new Set(input.ixlCodes.map((c) => String(c).trim()).filter(Boolean))]
    : (existing?.ixlCodes || []);

  const title = String(input.title || existing?.title || columnKey).trim();
  const lesson = input.lesson ?? existing?.lesson ?? null;
  const tryIt = input.tryIt ?? existing?.tryIt ?? null;
  const description = input.description
    || existing?.description
    || buildColumnDescription({
      kind: input.kind,
      title,
      lesson,
      tryIt,
      ixlCodes,
      ixlSkillNames: input.ixlSkillNames || {},
    });

  const column = {
    section,
    columnKey,
    title,
    category: rule.category,
    kind: input.kind,
    maxPoints,
    dueDate: input.dueDate || existing?.dueDate || todayNY(),
    lesson,
    tryIt,
    ixlCodes,
    description,
    schoologyAssignmentId: input.schoologyAssignmentId ?? existing?.schoologyAssignmentId ?? null,
  };

  const next = {
    ...ledger,
    updatedAt: input.nowIso || new Date().toISOString(),
    columns: { ...ledger.columns, [key]: column },
  };
  return { ledger: next, column, created: !existing };
}

function sameEvidence(a, b) {
  return a && b && a.type === b.type && a.ref === b.ref;
}

/**
 * Set or update one student's cell in the ledger.
 * Enforces the never-lower-grade guard unless forceLower=true.
 */
export function setCellScore(ledger, input) {
  const section = normalizeSection(input.section);
  const columnKey = String(input.columnKey || '').trim();
  const username = String(input.username || '').trim();
  if (!columnKey || !username) throw new Error('columnKey and username are required');

  const colKey = columnRecordKey(section, columnKey);
  const column = ledger.columns[colKey];
  if (!column) {
    throw new Error(`Column "${colKey}" does not exist in ledger; upsertColumn first`);
  }

  const cKey = cellRecordKey(section, columnKey, username);
  const existing = ledger.cells[cKey] || null;
  const forceLower = Boolean(input.forceLower);
  const missing = Boolean(input.missing);
  const rawScore = missing ? 0 : Number(input.score);
  if (!Number.isFinite(rawScore)) {
    throw new Error(`Invalid score "${input.score}" for ${cKey}`);
  }
  const score = Math.min(column.maxPoints, Math.max(0, rawScore));
  const nowIso = input.nowIso || new Date().toISOString();

  // Never-lower-grade guard: protect an existing non-missing positive score,
  // or any existing score higher than incoming unless forceLower is set.
  if (existing && !forceLower) {
    const existingEffective = existing.missing ? 0 : Number(existing.score ?? 0);
    const incomingEffective = missing ? 0 : score;
    const wouldLosePositiveToMissing = !existing.missing && existingEffective > 0 && missing;
    const wouldDropNumeric = !existing.missing && incomingEffective < existingEffective;
    if (wouldLosePositiveToMissing || wouldDropNumeric) {
      return { ledger, cell: existing, changed: false, blockedLower: true };
    }
  }

  const incomingEvidence = Array.isArray(input.evidence)
    ? input.evidence
    : (input.evidence ? [input.evidence] : []);
  const mergedEvidence = [...(existing?.evidence || [])];
  for (const ev of incomingEvidence) {
    if (!ev || !ev.ref) continue;
    if (!mergedEvidence.some((cur) => sameEvidence(cur, ev))) mergedEvidence.push(ev);
  }

  const history = [...(existing?.history || [])];
  if (existing && changedAcademic(existing, score, missing)) {
    history.push({
      score: existing.score,
      missing: Boolean(existing.missing),
      source: existing.source || null,
      updatedAt: existing.updatedAt || null,
    });
  }

  const cell = {
    section,
    columnKey,
    username,
    score,
    missing,
    source: input.source || existing?.source || 'manual',
    updatedAt: changedAcademic(existing, score, missing) ? nowIso : (existing?.updatedAt || nowIso),
    syncedScore: existing?.syncedScore ?? null,
    syncedMissing: existing?.syncedMissing ?? null,
    evidence: mergedEvidence,
    history,
  };

  if (!existing || changedAcademic(existing, score, missing) || mergedEvidence.length !== (existing?.evidence || []).length) {
    const next = {
      ...ledger,
      updatedAt: nowIso,
      cells: { ...ledger.cells, [cKey]: cell },
    };
    return { ledger: next, cell, changed: true, blockedLower: false };
  }

  return { ledger, cell: existing, changed: false, blockedLower: false };
}

function changedAcademic(existing, score, missing) {
  if (!existing) return true;
  return existing.score !== score || Boolean(existing.missing) !== Boolean(missing);
}

/** Count columns per category in a quarter against district minimums (4/10/10). */
export function auditQuarterMinimums(ledger, { quarter = null, today = todayNY(), sections = ['C', 'D', 'G'] } = {}) {
  const targetQuarter = quarter || quarterForDate(today) || 'Q2';
  const report = { quarter: targetQuarter, minimums: { ...CATEGORY_MINIMUMS }, sections: {} };

  for (const rawSec of sections) {
    const sec = normalizeSection(rawSec);
    const counts = { Assessments: 0, Assignments: 0, Engagement: 0 };
    for (const col of Object.values(ledger.columns || {})) {
      if (col.section !== sec) continue;
      if (quarterForDate(col.dueDate) !== targetQuarter) continue;
      if (counts[col.category] !== undefined) counts[col.category] += 1;
    }
    const status = {};
    for (const [cat, min] of Object.entries(CATEGORY_MINIMUMS)) {
      const count = counts[cat] || 0;
      status[cat] = { count, minimum: min, met: count >= min, deficit: Math.max(0, min - count) };
    }
    report.sections[sec] = {
      counts,
      status,
      allMinimumsMet: Object.values(status).every((s) => s.met),
    };
  }
  return report;
}

/** Diff current ledger columns & cells against syncedScore/syncedMissing for one section. */
export function computeSyncPlan(ledger, { section }) {
  const sec = normalizeSection(section);
  const columns = Object.values(ledger.columns || {}).filter((c) => c.section === sec);
  const columnsToCreate = columns.filter((c) => !c.schoologyAssignmentId);
  const columnsExisting = columns.filter((c) => Boolean(c.schoologyAssignmentId));

  const cellsToPush = [];
  let cellsUnchanged = 0;

  for (const cell of Object.values(ledger.cells || {})) {
    if (cell.section !== sec) continue;
    const needsSync = cell.syncedScore !== cell.score || Boolean(cell.syncedMissing) !== Boolean(cell.missing);
    if (needsSync) {
      cellsToPush.push({
        columnKey: cell.columnKey,
        username: cell.username,
        score: cell.score,
        missing: Boolean(cell.missing),
        syncedScore: cell.syncedScore ?? null,
        syncedMissing: cell.syncedMissing ?? null,
      });
    } else {
      cellsUnchanged += 1;
    }
  }

  return {
    section: sec,
    columnsToCreate: columnsToCreate.map((c) => ({
      columnKey: c.columnKey,
      title: c.title,
      category: c.category,
      maxPoints: c.maxPoints,
      dueDate: c.dueDate,
    })),
    columnsExistingCount: columnsExisting.length,
    cellsToPush,
    cellsUnchanged,
  };
}
