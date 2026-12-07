import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  PREFERENCES_SCHEMA_VERSION,
  applyPreferenceSignals,
  createEmptyPreferences,
  extractPreferenceSignals,
  getEffectiveKindRules as resolveEffectiveKindRules,
  inferColumnKind,
  normalizePreferences,
  setExplicitPreference,
  setPreferenceRuleStatus,
} from './a2-preferences.mjs';
import { groupJamMakeupLabel, loadGradingRules } from './a2-grading-rules.mjs';

export {
  PREFERENCES_SCHEMA_VERSION,
  createEmptyPreferences,
  inferColumnKind,
  setExplicitPreference,
  setPreferenceRuleStatus,
};

const ROOT = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
let cachedCatalog = null;

/**
 * Load merged IXL Algebra 2 shortcut catalog from data/ixl-algebra2-skills.json
 * and content/a2/lesson-skills.json (preferring direct skill page URLs over search links).
 */
export function loadIxlSkillCatalog(rootDir = ROOT) {
  if (rootDir === ROOT && cachedCatalog) return cachedCatalog;
  const catalog = {};

  const mapPath = join(rootDir, 'data/ixl-algebra2-skills.json');
  if (existsSync(mapPath)) {
    const doc = JSON.parse(readFileSync(mapPath, 'utf8'));
    for (const s of doc.skills || []) {
      const code = String(s.code || '').trim().toUpperCase();
      if (!code) continue;
      catalog[code] = {
        code,
        name: s.skill || null,
        directoryId: s.directoryId || null,
        url: s.url || s.search || `https://www.ixl.com/search?q=${encodeURIComponent(code)}`,
      };
    }
  }

  const lessonPath = join(rootDir, 'content/a2/lesson-skills.json');
  if (existsSync(lessonPath)) {
    const doc = JSON.parse(readFileSync(lessonPath, 'utf8'));
    const lessons = doc.lessons || doc;
    for (const entries of Object.values(lessons || {})) {
      if (!Array.isArray(entries)) continue;
      for (const e of entries) {
        const code = String(e.code || '').trim().toUpperCase();
        if (!code) continue;
        const cur = catalog[code] || { code, name: null, directoryId: null, url: null };
        catalog[code] = {
          code,
          name: e.name || cur.name,
          directoryId: e.directoryId || cur.directoryId,
          url: e.url || cur.url || `https://www.ixl.com/search?q=${encodeURIComponent(code)}`,
        };
      }
    }
  }

  if (rootDir === ROOT) cachedCatalog = catalog;
  return catalog;
}

/** Resolve { code, name, url, directoryId } for an IXL shortcut code. */
export function resolveIxlSkill(code, catalog = loadIxlSkillCatalog()) {
  const upper = String(code || '').trim().toUpperCase();
  if (!upper) return null;
  const found = catalog?.[upper];
  if (found) {
    return {
      code: upper,
      name: found.name || null,
      directoryId: found.directoryId || null,
      url: found.url || `https://www.ixl.com/search?q=${encodeURIComponent(upper)}`,
    };
  }
  return {
    code: upper,
    name: null,
    directoryId: null,
    url: `https://www.ixl.com/search?q=${encodeURIComponent(upper)}`,
  };
}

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
  ixl_engagement: { category: 'Engagement', maxPoints: 100, smartScoreCutoff: 60, allowExtraCredit: true },
  ixl_assignment: { category: 'Assignments', maxPoints: 10, smartScoreCutoff: 70 },
  try_it: { category: 'Assignments', maxPoints: 10 },
  quiz: { category: 'Assessments', maxPoints: 20 },
  topic_assessment: { category: 'Assessments', maxPoints: 100 },
};

/** Resolve effective grading rules for a column kind + section from learned preferences. */
export function getEffectiveKindRules(ledger, kind, section = null) {
  return resolveEffectiveKindRules(ledger, kind, section, KIND_RULES);
}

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

function escapeHtmlAttr(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function formatIxlHtmlLinks(ixlCodes = [], ixlSkillNames = {}, ixlUrls = {}, catalog = loadIxlSkillCatalog()) {
  const codes = (Array.isArray(ixlCodes) ? ixlCodes : []).map((c) => String(c).trim().toUpperCase()).filter(Boolean);
  if (!codes.length) return '';
  return codes.map((code) => {
    const resolved = resolveIxlSkill(code, catalog);
    const name = ixlSkillNames[code] || resolved?.name || '';
    const url = ixlUrls[code] || resolved?.url || `https://www.ixl.com/search?q=${encodeURIComponent(code)}`;
    const label = name ? `IXL ${code} — ${name}` : `IXL ${code}`;
    return `<a href="${escapeHtmlAttr(url)}" target="_blank" rel="noreferrer noopener">${escapeHtmlAttr(label)}</a>`;
  }).join(', ');
}

/** Build deterministic self-serve student make-up description (with clickable IXL links) for Schoology. */
export function buildColumnDescription({
  kind,
  title = '',
  lesson = '',
  tryIt = null,
  ixlCodes = [],
  ixlSkillNames = {},
  ixlUrls = {},
  catalog = loadIxlSkillCatalog(),
  mode = null,
  rulesDoc = null,
}) {
  const codes = (Array.isArray(ixlCodes) ? ixlCodes : []).map((c) => String(c).trim().toUpperCase()).filter(Boolean);
  const ixlHtml = formatIxlHtmlLinks(codes, ixlSkillNames, ixlUrls, catalog);
  const codeHint = codes.length ? codes.join(', ') : '';

  if (kind === 'ixl_engagement') {
    const skillLabel = ixlHtml || escapeHtmlAttr(title || 'assigned IXL skill');
    const searchNote = codeHint ? ` (or search code ${codeHint} on IXL Algebra 2)` : '';
    const credit = mode === 'group-jam'
      ? groupJamMakeupLabel(undefined, rulesDoc || loadGradingRules())
      : '100/100';
    return (
      `<p><strong>Daily IXL Engagement:</strong> ${skillLabel}</p>\n` +
      `<p>Absent or marked <strong>Missing (0)</strong>? Open the link above${searchNote}, reach <strong>SmartScore 60</strong>, and send a screenshot via Schoology message. Once verified on IXL, your Missing (0) becomes <strong>${credit}</strong>.</p>`
    );
  }

  if (kind === 'ixl_assignment') {
    const skillLabel = ixlHtml || escapeHtmlAttr(title || 'assigned IXL skill');
    const searchNote = codeHint ? ` (code ${codeHint})` : '';
    return (
      `<p><strong>IXL Assignment:</strong> ${skillLabel}</p>` +
      `<p>Reach <strong>SmartScore 70</strong>${searchNote} for full credit (<strong>10/10</strong>), and send a screenshot via Schoology message if completed late for verification.</p>`
    );
  }

  if (kind === 'try_it') {
    const lessonPart = lesson ? `Lesson ${lesson}` : 'this lesson';
    const tryItPart = tryIt != null ? `Try It ${tryIt}` : (title || 'this Try It');
    const reviewPart = ixlHtml ? ` Extra practice: ${ixlHtml}.` : '';
    return (
      `<p>${escapeHtmlAttr(lessonPart)} — ${escapeHtmlAttr(tryItPart)}. Graded on accuracy and depth of work (10 pts).</p>` +
      `<p>Missing or want a higher grade? Complete or revise this Try It with full work in your packet and turn it in anytime.${reviewPart}</p>`
    );
  }

  if (kind === 'quiz') {
    const lessonPart = lesson ? `Lesson ${lesson} Quiz` : (title || 'Lesson Quiz');
    const makeupPart = ixlHtml ? `Make-up IXL skill(s): ${ixlHtml}. ` : '';
    return (
      `<p><strong>${escapeHtmlAttr(lessonPart)} (20 pts).</strong> ${makeupPart}` +
      'To make up or replace your quiz score, complete the assigned IXL make-up skill(s) and send a screenshot via Schoology message for verification (full replacement, never lowers your grade).</p>'
    );
  }

  if (kind === 'topic_assessment') {
    const testLabel = title || 'Unit Assessment';
    const makeupPart = ixlHtml ? `Make-up IXL skill set: ${ixlHtml}. ` : '';
    return (
      `<p><strong>${escapeHtmlAttr(testLabel)} (100 pts).</strong> ${makeupPart}` +
      'To make up or replace your assessment score, complete the assigned unit IXL recovery set and send a screenshot via Schoology message for verification (full replacement, never lowers your grade).</p>'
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
    preferences: createEmptyPreferences(),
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
    preferences: normalizePreferences(parsed.preferences),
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
  const effective = getEffectiveKindRules(ledger, input.kind, section);
  const category = input.category || existing?.category || effective.category;
  const maxPoints = input.maxPoints != null && input.maxPoints !== '' && Number.isFinite(Number(input.maxPoints))
    ? Number(input.maxPoints)
    : (existing?.maxPoints ?? effective.maxPoints);
  const ixlCodes = Array.isArray(input.ixlCodes)
    ? [...new Set(input.ixlCodes.map((c) => String(c).trim().toUpperCase()).filter(Boolean))]
    : (existing?.ixlCodes || []);

  const catalog = input.catalog || loadIxlSkillCatalog();
  const ixlUrls = { ...(existing?.ixlUrls || {}), ...(input.ixlUrls || {}) };
  const resolvedNames = { ...(input.ixlSkillNames || {}) };
  for (const code of ixlCodes) {
    const resolved = resolveIxlSkill(code, catalog);
    if (!ixlUrls[code] && resolved?.url) ixlUrls[code] = resolved.url;
    if (!resolvedNames[code] && resolved?.name) resolvedNames[code] = resolved.name;
  }

  const title = stripGradeTail(String(input.title || existing?.title || columnKey)) || columnKey;
  // schoologyNid = the stable Schoology assignment node id; schoologyAssignmentId stays the
  // (refreshable) gradebook grid index. Never drop the nid when a column is rebuilt.
  const schoologyNid = input.schoologyNid != null && String(input.schoologyNid).trim()
    ? String(input.schoologyNid).trim()
    : (existing?.schoologyNid ?? null);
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
      ixlSkillNames: resolvedNames,
      ixlUrls,
      catalog,
      mode: input.mode,
    });

  const column = {
    section,
    columnKey,
    title,
    category,
    kind: input.kind,
    maxPoints,
    dueDate: input.dueDate || existing?.dueDate || todayNY(),
    lesson,
    tryIt,
    ixlCodes,
    ixlUrls,
    description,
    schoologyAssignmentId: input.schoologyAssignmentId ?? existing?.schoologyAssignmentId ?? null,
    ...(schoologyNid != null ? { schoologyNid } : {}),
    syncedTitle: input.syncedTitle !== undefined
      ? (input.syncedTitle == null ? null : stripGradeTail(input.syncedTitle))
      : (existing?.syncedTitle ?? null),
    syncedCategory: input.syncedCategory !== undefined ? input.syncedCategory : (existing?.syncedCategory ?? null),
    syncedMaxPoints: input.syncedMaxPoints !== undefined ? input.syncedMaxPoints : (existing?.syncedMaxPoints ?? null),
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
  const nowIso = input.nowIso || new Date().toISOString();
  const source = input.source || existing?.source || 'manual';

  // Teacher-pin guard: manual Schoology/teacher edits cannot be overwritten by automated passes.
  if (existing?.teacherPinned === true && !input.overrideTeacherPin && source !== 'teacher-schoology-edit' && source !== 'manual') {
    return { ledger, cell: existing, changed: false, blockedLower: false, blockedTeacherPin: true };
  }

  const forceLower = Boolean(input.forceLower);
  const cleared = Boolean(input.cleared);
  const missing = cleared ? false : Boolean(input.missing);
  let score = null;
  if (!cleared) {
    const rawScore = missing ? 0 : Number(input.score);
    if (!Number.isFinite(rawScore)) {
      throw new Error(`Invalid score "${input.score}" for ${cKey}`);
    }
    const effective = getEffectiveKindRules(ledger, column.kind, section);
    score = effective.allowExtraCredit ? Math.max(0, rawScore) : Math.min(column.maxPoints, Math.max(0, rawScore));
  }

  // Never-lower-grade guard: protect an existing non-missing positive score,
  // or any existing score higher than incoming unless forceLower is set.
  if (existing && !forceLower) {
    const existingEffective = (existing.missing || existing.cleared) ? 0 : Number(existing.score ?? 0);
    const incomingEffective = (missing || cleared) ? 0 : score;
    const wouldLosePositiveToMissing = !existing.missing && !existing.cleared && existingEffective > 0 && (missing || cleared);
    const wouldDropNumeric = !existing.missing && !existing.cleared && incomingEffective < existingEffective;
    if (wouldLosePositiveToMissing || wouldDropNumeric) {
      return { ledger, cell: existing, changed: false, blockedLower: true, blockedTeacherPin: false };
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

  const academicChanged = changedAcademic(existing, score, missing, cleared);
  const history = [...(existing?.history || [])];
  if (existing && academicChanged) {
    history.push({
      score: existing.score,
      missing: Boolean(existing.missing),
      cleared: Boolean(existing.cleared),
      source: existing.source || null,
      updatedAt: existing.updatedAt || null,
    });
  }

  const teacherPinned = input.teacherPinned !== undefined
    ? Boolean(input.teacherPinned)
    : Boolean(existing?.teacherPinned);
  const teacherPinnedAt = input.teacherPinned === true
    ? nowIso
    : (input.teacherPinned === false ? null : (existing?.teacherPinnedAt ?? null));

  const cell = {
    section,
    columnKey,
    username,
    score,
    missing,
    cleared,
    source,
    updatedAt: academicChanged ? nowIso : (existing?.updatedAt || nowIso),
    syncedScore: existing?.syncedScore ?? null,
    syncedMissing: existing?.syncedMissing ?? null,
    teacherPinned,
    teacherPinnedAt,
    evidence: mergedEvidence,
    history,
  };

  if (!existing || academicChanged || mergedEvidence.length !== (existing?.evidence || []).length || teacherPinned !== Boolean(existing?.teacherPinned)) {
    const next = {
      ...ledger,
      updatedAt: nowIso,
      cells: { ...ledger.cells, [cKey]: cell },
    };
    return { ledger: next, cell, changed: true, blockedLower: false, blockedTeacherPin: false };
  }

  return { ledger, cell: existing, changed: false, blockedLower: false, blockedTeacherPin: false };
}

function changedAcademic(existing, score, missing, cleared = false) {
  if (!existing) return true;
  return existing.score !== score || Boolean(existing.missing) !== Boolean(missing) || Boolean(existing.cleared) !== Boolean(cleared);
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
    if (cell.cleared === true && cell.syncedScore == null && !cell.syncedMissing) {
      cellsUnchanged += 1;
      continue;
    }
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

function unwrapSectionSnapshot(snapshotDoc, section) {
  if (!snapshotDoc || typeof snapshotDoc !== 'object') {
    throw new Error('Snapshot JSON must be an object');
  }
  if (Array.isArray(snapshotDoc.columns) && snapshotDoc.cells) {
    return cleanSnapshot(snapshotDoc);
  }
  if (snapshotDoc[section]) return cleanSnapshot(snapshotDoc[section]);
  if (snapshotDoc[`Period${section}`]) return cleanSnapshot(snapshotDoc[`Period${section}`]);
  throw new Error(`Snapshot does not contain section ${section}`);
}

// A Schoology row-0 cell aria-label is "<student>, <title>, <grade> out of <N> points[, Missing]".
// A bad parse once leaked ", 0 out of N points" into synced titles (and dropped N). These helpers
// recognise that tail so titles can be cleaned and N recovered no matter where the text came from.
const GRADE_TAIL_RE = /,\s*(?:\d+(?:\.\d+)?|--|\u2014)?\s*out of\s+(\d+(?:\.\d+)?)\s+points?(?:\s*,\s*(?:missing|excused|incomplete|exempt|late))*\s*$/i;

/** Split a possibly-leaky title into { title, points } (points = N from the tail, else null). */
export function parseGradeTail(title) {
  const raw = String(title ?? '');
  const m = raw.match(GRADE_TAIL_RE);
  if (!m) return { title: raw.trim(), points: null };
  return { title: raw.slice(0, m.index).trim(), points: Number(m[1]) };
}

/** Remove a leaked ", <grade> out of <N> points" tail from a column title. */
export function stripGradeTail(title) {
  return parseGradeTail(title).title;
}

function normalizeTitle(s) {
  return stripGradeTail(s).toLowerCase();
}

function cleanSnapshotColumn(scol) {
  const parsed = parseGradeTail(scol.title);
  const pts = scol.points != null && scol.points !== '' && Number.isFinite(Number(scol.points))
    ? Number(scol.points)
    : parsed.points;
  const nid = scol.nid != null && String(scol.nid).trim() ? String(scol.nid).trim() : null;
  return { ...scol, title: parsed.title || scol.title, points: pts ?? null, nid };
}

/** Return the snapshot with every column's title/points cleaned (idempotent). */
function cleanSnapshot(snap) {
  if (!snap || !Array.isArray(snap.columns)) return snap;
  return { ...snap, columns: snap.columns.map(cleanSnapshotColumn) };
}

function cellStateEquals(aBlank, aScore, aMissing, bBlank, bScore, bMissing) {
  if (Boolean(aBlank) !== Boolean(bBlank)) return false;
  if (aBlank && bBlank) return true;
  if (Boolean(aMissing) !== Boolean(bMissing)) return false;
  if (aMissing && bMissing) return true;
  return Math.abs(Number(aScore ?? 0) - Number(bScore ?? 0)) < 1e-6;
}

function classifyTeacherSubKind({ syncedBlank, syncedMissing, syncedScore, liveBlank, liveMissing, liveScore }) {
  if (syncedMissing && liveBlank) return 'teacher_cleared_missing';
  if (!syncedBlank && !syncedMissing && liveBlank) return 'teacher_cleared_score';
  if (!syncedMissing && liveMissing) return 'teacher_marked_missing';
  if (!liveBlank && !liveMissing && (syncedMissing || syncedBlank || Number(liveScore) > Number(syncedScore))) {
    return 'teacher_raised_score';
  }
  if (!liveBlank && !liveMissing && !syncedMissing && syncedScore != null && Number(liveScore) < Number(syncedScore)) {
    return 'teacher_lowered_score';
  }
  return 'teacher_changed_value';
}

/**
 * Cross-check Grok Bot / live Schoology snapshot entries against the local ledger.
 * Detects matches, value/missing mismatches, entries only in Schoology, entries only
 * in ledger, category/points scale drift, column overrides, and post-sync teacher edits.
 */
// Order used to pair a live Schoology column with a ledger column:
//   nid   = stable assignment node id (ledger schoologyNid)
//   title = normalised title (grade tail stripped; skipped when two ledger columns share it)
//   id    = gradebook grid index (ledger schoologyAssignmentId) -- last, because it shifts
// Design: schoologyNid is the identity; schoologyAssignmentId stays the grid index (cells are
// addressed by it everywhere) and is refreshed from every pull. See applyColumnBinding.
const COLUMN_MATCH_ORDER = ['nid', 'title', 'id'];

export function crossCheckSnapshot(ledger, snapshotDoc, { section, uidMap = {} } = {}) {
  const sec = normalizeSection(section);
  const snap = unwrapSectionSnapshot(snapshotDoc, sec);

  const uidToUser = new Map();
  for (const [username, uid] of Object.entries(uidMap || {})) {
    if (uid != null && String(uid).trim()) uidToUser.set(String(uid).trim(), username);
  }
  const resolveUser = (studentId) => uidToUser.get(String(studentId).trim()) || String(studentId).trim();

  const ledgerCols = Object.values(ledger.columns || {}).filter((c) => c.section === sec);
  const byAssignId = new Map();
  const byNid = new Map();
  const byTitle = new Map();
  const ambiguousTitles = new Set();
  for (const col of ledgerCols) {
    if (col.schoologyAssignmentId != null && col.schoologyAssignmentId !== '') byAssignId.set(String(col.schoologyAssignmentId), col);
    if (col.schoologyNid) byNid.set(String(col.schoologyNid), col);
    const nt = normalizeTitle(col.title);
    if (byTitle.has(nt)) ambiguousTitles.add(nt);
    byTitle.set(nt, col);
  }
  const claimed = new Set();
  const columnMatches = [];

  const matchedColPairs = [];
  const onlyInSchoologyCols = [];
  const scaleDrift = [];
  const columnOverrides = [];
  const matchedLedgerKeys = new Set();

  for (const scol of snap.columns || []) {
    const sid = String(scol.columnKey || '').trim();
    const nt = normalizeTitle(scol.title);
    const unclaimed = (c) => (c && !claimed.has(c.columnKey) ? c : null);
    let matched = null;
    let via = null;
    for (const strategy of COLUMN_MATCH_ORDER) {
      if (strategy === 'nid' && scol.nid) matched = unclaimed(byNid.get(String(scol.nid)));
      else if (strategy === 'id' && sid) {
        matched = unclaimed(byAssignId.get(sid));
        // A grid index is only trustworthy while it still points at the same assignment: if both
        // sides know a nid and they differ, the index has shifted onto a different column.
        if (matched && scol.nid && matched.schoologyNid && String(matched.schoologyNid) !== String(scol.nid)) matched = null;
      } else if (strategy === 'title' && nt && !ambiguousTitles.has(nt)) {
        matched = unclaimed(byTitle.get(nt));
      }
      if (matched) { via = strategy; break; }
    }
    if (!matched) {
      onlyInSchoologyCols.push({ schoologyColumnId: sid, title: scol.title || sid, points: scol.points ?? null, category: scol.category ?? null, nid: scol.nid ?? null });
      continue;
    }
    claimed.add(matched.columnKey);
    columnMatches.push({
      columnKey: matched.columnKey,
      schoologyColumnId: sid,
      nid: scol.nid ?? null,
      via,
      title: scol.title ?? null,
      category: scol.category ?? null,
      points: scol.points ?? null,
    });
    matchedLedgerKeys.add(matched.columnKey);
    matchedColPairs.push({ ledgerCol: matched, schoologyCol: scol });

    if (scol.points != null && Number.isFinite(Number(scol.points)) && Number(scol.points) !== matched.maxPoints) {
      scaleDrift.push({
        columnKey: matched.columnKey,
        title: matched.title,
        kind: matched.kind,
        expectedPoints: matched.maxPoints,
        schoologyPoints: Number(scol.points),
      });
    }
    if (scol.category && scol.category !== matched.category) {
      scaleDrift.push({
        columnKey: matched.columnKey,
        title: matched.title,
        kind: matched.kind,
        expectedCategory: matched.category,
        schoologyCategory: scol.category,
      });
    }

    const wasSyncedCol = Boolean(matched.schoologyAssignmentId)
      || matched.syncedTitle != null
      || matched.syncedCategory != null
      || matched.syncedMaxPoints != null;
    if (wasSyncedCol) {
      const prevTitle = matched.syncedTitle ?? matched.title;
      const prevCategory = matched.syncedCategory ?? matched.category;
      const prevMaxPoints = matched.syncedMaxPoints ?? matched.maxPoints;
      const titleChanged = Boolean(scol.title) && normalizeTitle(scol.title) !== normalizeTitle(prevTitle);
      const catChanged = Boolean(scol.category) && scol.category !== prevCategory;
      const ptsChanged = scol.points != null && Number.isFinite(Number(scol.points)) && Number(scol.points) !== Number(prevMaxPoints);
      if (titleChanged || catChanged || ptsChanged) {
        columnOverrides.push({
          columnKey: matched.columnKey,
          schoologyColumnId: sid,
          kind: matched.kind,
          ixlCodes: matched.ixlCodes || [],
          prevTitle,
          schoologyTitle: scol.title ?? prevTitle,
          prevCategory,
          schoologyCategory: scol.category ?? prevCategory,
          prevMaxPoints,
          schoologyPoints: scol.points != null && Number.isFinite(Number(scol.points)) ? Number(scol.points) : prevMaxPoints,
        });
      }
    }
  }

  const onlyInLedgerCols = ledgerCols
    .filter((c) => !matchedLedgerKeys.has(c.columnKey))
    .map((c) => ({ columnKey: c.columnKey, title: c.title, category: c.category, maxPoints: c.maxPoints }));

  const matches = [];
  const mismatches = [];
  const onlyInSchoologyCells = [];
  const onlyInLedgerCells = [];
  const teacherOverrides = [];
  const concurrentConflicts = [];

  const snapCells = snap.cells || {};
  const studentIds = (snap.students || []).length
    ? snap.students.map((s) => String(s.studentId))
    : [...new Set(Object.keys(snapCells).map((k) => k.split('/')[0]).filter(Boolean))];

  for (const { ledgerCol, schoologyCol } of matchedColPairs) {
    const sColId = String(schoologyCol.columnKey);
    const seenUsers = new Set();

    for (const studentId of studentIds) {
      const state = snapCells[`${studentId}/${sColId}`];
      const hasSchoologyState = state && (state.score != null || state.missing);
      const username = resolveUser(studentId);
      seenUsers.add(username);

      const lCell = ledger.cells?.[cellRecordKey(sec, ledgerCol.columnKey, username)] || null;
      if (!hasSchoologyState && !lCell) continue;

      if (lCell) {
        const wasSynced = (lCell.syncedScore !== null && lCell.syncedScore !== undefined)
          || lCell.syncedMissing === true
          || lCell.cleared === true;
        if (wasSynced) {
          const liveBlank = !state || (state.score == null && !state.missing);
          const liveMissing = Boolean(state?.missing);
          const liveScore = liveBlank ? null : (liveMissing ? 0 : Number(state.score));
          const syncedBlank = lCell.syncedScore == null && !lCell.syncedMissing;
          const syncedMissing = Boolean(lCell.syncedMissing);
          const syncedScore = syncedBlank ? null : (syncedMissing ? 0 : Number(lCell.syncedScore));
          const localBlank = Boolean(lCell.cleared);
          const localMissing = localBlank ? false : Boolean(lCell.missing);
          const localScore = localBlank ? null : (localMissing ? 0 : Number(lCell.score));

          const liveDiffers = !cellStateEquals(liveBlank, liveScore, liveMissing, syncedBlank, syncedScore, syncedMissing);
          const localDiffers = !cellStateEquals(localBlank, localScore, localMissing, syncedBlank, syncedScore, syncedMissing);
          const liveEqualsLocal = cellStateEquals(liveBlank, liveScore, liveMissing, localBlank, localScore, localMissing);

          if (liveDiffers && !localDiffers) {
            teacherOverrides.push({
              columnKey: ledgerCol.columnKey,
              schoologyColumnId: sColId,
              title: ledgerCol.title,
              kind: ledgerCol.kind,
              colMaxPoints: ledgerCol.maxPoints,
              username,
              schoologyUid: studentId,
              subKind: classifyTeacherSubKind({ syncedBlank, syncedMissing, syncedScore, liveBlank, liveMissing, liveScore }),
              syncedScore,
              syncedMissing,
              syncedBlank,
              liveScore,
              liveMissing,
              liveBlank,
            });
          } else if (liveDiffers && localDiffers && !liveEqualsLocal) {
            concurrentConflicts.push({
              columnKey: ledgerCol.columnKey,
              schoologyColumnId: sColId,
              title: ledgerCol.title,
              kind: ledgerCol.kind,
              colMaxPoints: ledgerCol.maxPoints,
              username,
              schoologyUid: studentId,
              syncedScore,
              syncedMissing,
              syncedBlank,
              localScore,
              localMissing,
              localBlank,
              liveScore,
              liveMissing,
              liveBlank,
            });
          }
        }
      }

      if (hasSchoologyState && !lCell) {
        onlyInSchoologyCells.push({
          columnKey: ledgerCol.columnKey,
          schoologyColumnId: sColId,
          title: ledgerCol.title,
          username,
          schoologyUid: studentId,
          score: state.missing ? 0 : Number(state.score),
          missing: Boolean(state.missing),
        });
        continue;
      }

      if (!hasSchoologyState && lCell) {
        onlyInLedgerCells.push({
          columnKey: ledgerCol.columnKey,
          title: ledgerCol.title,
          username,
          score: lCell.score,
          missing: Boolean(lCell.missing),
          cleared: Boolean(lCell.cleared),
        });
        continue;
      }

      if (lCell.cleared) {
        mismatches.push({
          columnKey: ledgerCol.columnKey,
          title: ledgerCol.title,
          username,
          ledgerScore: null,
          ledgerMissing: false,
          ledgerCleared: true,
          schoologyScore: state.missing ? 0 : Number(state.score),
          schoologyMissing: Boolean(state.missing),
        });
        continue;
      }

      const sMissing = Boolean(state.missing);
      const sScore = sMissing ? 0 : Number(state.score);
      const lMissing = Boolean(lCell.missing);
      const lScore = lMissing ? 0 : Number(lCell.score);

      if (sMissing === lMissing && Math.abs(sScore - lScore) < 1e-6) {
        matches.push({ columnKey: ledgerCol.columnKey, username, score: sScore, missing: sMissing });
      } else {
        mismatches.push({
          columnKey: ledgerCol.columnKey,
          title: ledgerCol.title,
          username,
          ledgerScore: lScore,
          ledgerMissing: lMissing,
          schoologyScore: sScore,
          schoologyMissing: sMissing,
        });
      }
    }

    // Any ledger cells for users not in snapshot student list
    for (const lCell of Object.values(ledger.cells || {})) {
      if (lCell.section === sec && lCell.columnKey === ledgerCol.columnKey && !seenUsers.has(lCell.username)) {
        onlyInLedgerCells.push({
          columnKey: ledgerCol.columnKey,
          title: ledgerCol.title,
          username: lCell.username,
          score: lCell.score,
          missing: Boolean(lCell.missing),
        });
      }
    }
  }

  return {
    schemaVersion: 'a2-cross-check/v1',
    section: sec,
    matchesCount: matches.length,
    mismatches,
    columnOverrides,
    teacherOverrides,
    concurrentConflicts,
    onlyInSchoology: { columns: onlyInSchoologyCols, cells: onlyInSchoologyCells },
    columnMatches,
    onlyInLedger: { columns: onlyInLedgerCols, cells: onlyInLedgerCells },
    scaleDrift,
    ok: mismatches.length === 0 && scaleDrift.length === 0 && teacherOverrides.length === 0 && concurrentConflicts.length === 0,
  };
}

/**
 * Normalize a due date to YYYY-MM-DD, or null when blank/unparseable.
 * Accepts YYYY-MM-DD and Schoology's MM/DD/YY (or MM/DD/YYYY). Rejects impossible dates.
 */
export function parseDueDate(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  let y; let mo; let d;
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) { y = Number(m[1]); mo = Number(m[2]); d = Number(m[3]); } else {
    m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(s);
    if (!m) return null;
    mo = Number(m[1]); d = Number(m[2]); y = Number(m[3]);
    if (y < 100) y += 2000;
  }
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) return null;
  return `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/**
 * Schoology due dates for one section out of a read-only inventory document
 * (tools/schoology_inventory.py): { [nid]: 'YYYY-MM-DD' }. Blank or unparseable dues are left out,
 * so a missing due can never clear a ledger due. Due dates are column metadata only.
 */
export function dueDatesFromInventory(inventory, section) {
  const sec = normalizeSection(section);
  const items = inventory?.sections?.[sec] || {};
  const out = {};
  for (const [nid, entry] of Object.entries(items)) {
    const iso = parseDueDate(entry?.due);
    if (iso) out[String(nid)] = iso;
  }
  return out;
}

/**
 * Bind one matched ledger column to its live Schoology column.
 * - schoologyNid (stable identity) is stamped / corrected from the snapshot nid.
 * - schoologyAssignmentId (grid index) is refreshed to the live index on every pull, so a shifted
 *   index can never leave a column pointing at someone else's cells.
 * - Optionally stamps synced baselines when none exist yet.
 * Pure: returns { ledger, linked, reindexed, nidBound, nidRebound }.
 */
function applyColumnBinding(ledger, col, m, nowIso, { stampBaseline }) {
  const sid = String(m.schoologyColumnId);
  const linked = !col.schoologyAssignmentId && col.schoologyAssignmentId !== 0;
  const reindexed = !linked && String(col.schoologyAssignmentId) !== sid;
  const liveNid = m.nid ? String(m.nid) : null;
  const nidBound = Boolean(liveNid) && !col.schoologyNid;
  const nidRebound = Boolean(liveNid) && Boolean(col.schoologyNid) && String(col.schoologyNid) !== liveNid;
  const needsBaseline = stampBaseline
    && col.syncedTitle == null && col.syncedCategory == null && col.syncedMaxPoints == null;
  if (!linked && !reindexed && !nidBound && !nidRebound && !needsBaseline) {
    return { ledger, linked, reindexed, nidBound, nidRebound };
  }
  const patch = { ...col, schoologyAssignmentId: sid, nowIso };
  if (liveNid) patch.schoologyNid = liveNid;
  if (needsBaseline) {
    patch.syncedTitle = m.title || col.title;
    patch.syncedCategory = m.category || col.category;
    patch.syncedMaxPoints = m.points != null ? Number(m.points) : col.maxPoints;
  }
  return { ledger: upsertColumn(ledger, patch).ledger, linked, reindexed, nidBound, nidRebound };
}

/**
 * Two-way reconcile Schoology -> ledger:
 * - Binds schoologyAssignmentId + synced column baselines
 * - Imports new Schoology columns and cells (inferring kind cleanly)
 * - Applies teacher column edits and post-sync cell overrides with teacherPinned=true
 * - Optionally resolves concurrent conflicts toward Schoology
 * - Extracts and applies preference signals (with autoActivate opt-in or >=2 observations)
 */
export function reconcileFromSchoology(
  ledger,
  snapshotDoc,
  {
    section,
    uidMap = {},
    nowIso = new Date().toISOString(),
    importNewColumns = true,
    acceptTeacherOverrides = true,
    preferSchoologyOnConflict = false,
    autoLearn = true,
    autoActivate = false,
    dueDates = {},
  } = {}
) {
  const sec = normalizeSection(section);
  const snap = unwrapSectionSnapshot(snapshotDoc, sec);
  const report = crossCheckSnapshot(ledger, snap, { section: sec, uidMap });

  let next = ledger;
  const counts = {
    columnsLinked: 0,
    columnsImported: 0,
    columnsNeedReview: 0,
    gridIndexRefreshed: 0,
    nidsBound: 0,
    nidsRebound: 0,
    dueDatesSynced: 0,
    columnsSkippedDuplicate: 0,
    columnOverridesApplied: 0,
    cellsImported: 0,
    teacherOverridesApplied: 0,
    concurrentConflictsApplied: 0,
    cellsSynced: 0,
  };

  const uidToUser = new Map();
  for (const [username, uid] of Object.entries(uidMap || {})) {
    if (uid != null && String(uid).trim()) uidToUser.set(String(uid).trim(), username);
  }
  const resolveUser = (studentId) => uidToUser.get(String(studentId).trim()) || String(studentId).trim();

  // Bind assignment IDs + stamp baseline metadata on matched columns
  // (matching, including nid / title fallbacks, was already decided by crossCheckSnapshot)
  for (const m of report.columnMatches) {
    const col = next.columns?.[columnRecordKey(sec, m.columnKey)];
    if (!col) continue;
    const bound = applyColumnBinding(next, col, m, nowIso, { stampBaseline: true });
    next = bound.ledger;
    if (bound.linked) counts.columnsLinked += 1;
    if (bound.reindexed) counts.gridIndexRefreshed += 1;
    if (bound.nidBound) counts.nidsBound += 1;
    if (bound.nidRebound) counts.nidsRebound += 1;
  }

  // Carry Schoology due dates into the ledger (column metadata only; no cell, score or pin is touched).
  // A column's due changes only when Schoology has a parseable due that differs; a blank never clears one.
  for (const m of report.columnMatches) {
    const col = next.columns?.[columnRecordKey(sec, m.columnKey)];
    if (!col) continue;
    const nid = m.nid ? String(m.nid) : (col.schoologyNid ? String(col.schoologyNid) : null);
    const live = nid ? parseDueDate(dueDates?.[nid]) : null;
    if (!live || live === col.dueDate) continue;
    next = upsertColumn(next, { ...col, dueDate: live, nowIso }).ledger;
    counts.dueDatesSynced += 1;
  }

  // Import newly discovered Schoology columns + their cells
  const snapCells = snap.cells || {};
  const studentIds = (snap.students || []).length
    ? snap.students.map((s) => String(s.studentId))
    : [...new Set(Object.keys(snapCells).map((k) => k.split('/')[0]).filter(Boolean))];

  const needsReview = [];
  if (importNewColumns) {
    for (const scol of report.onlyInSchoology.columns) {
      // Never invent points from a kind default for a column that already exists in Schoology:
      // without a real N we cannot tell a 3-pt Web Jam from a 100-pt Group Jam. Flag it instead.
      if (scol.points == null || !Number.isFinite(Number(scol.points))) {
        needsReview.push({ section: sec, schoologyColumnId: scol.schoologyColumnId, nid: scol.nid ?? null, title: scol.title, reason: 'no-max-points' });
        counts.columnsNeedReview += 1;
        continue;
      }
      // Defensive dedupe: a ledger column that already carries this nid / normalised title is NOT new.
      const dupe = Object.values(next.columns || {}).find((c) => c.section === sec
        && ((scol.nid && c.schoologyNid && String(c.schoologyNid) === String(scol.nid))
          || normalizeTitle(c.title) === normalizeTitle(scol.title)));
      if (dupe) {
        needsReview.push({ section: sec, schoologyColumnId: scol.schoologyColumnId, nid: scol.nid ?? null, title: scol.title, reason: 'duplicate-of-' + dupe.columnKey });
        counts.columnsSkippedDuplicate += 1;
        continue;
      }
      const kind = inferColumnKind({ title: scol.title, category: scol.category, points: scol.points });
      // Key by the stable nid when known (a grid index can be reused by a different column later).
      const columnKey = scol.nid ? `SCH:${scol.nid}` : `SCH:${scol.schoologyColumnId}`;
      if (next.columns?.[columnRecordKey(sec, columnKey)]) {
        // Never overwrite an existing ledger column with a freshly imported one.
        needsReview.push({ section: sec, schoologyColumnId: scol.schoologyColumnId, nid: scol.nid ?? null, title: scol.title, reason: 'column-key-collision:' + columnKey });
        counts.columnsNeedReview += 1;
        continue;
      }
      const up = upsertColumn(next, {
        section: sec,
        columnKey,
        title: scol.title || columnKey,
        kind,
        category: scol.category || undefined,
        maxPoints: Number(scol.points),
        ...(scol.nid && parseDueDate(dueDates?.[String(scol.nid)]) ? { dueDate: parseDueDate(dueDates[String(scol.nid)]) } : {}),
        schoologyAssignmentId: scol.schoologyColumnId,
        schoologyNid: scol.nid ?? undefined,
        syncedTitle: scol.title || columnKey,
        syncedCategory: scol.category || null,
        syncedMaxPoints: scol.points != null ? Number(scol.points) : null,
        nowIso,
      });
      next = up.ledger;
      if (up.created) counts.columnsImported += 1;

      for (const studentId of studentIds) {
        const state = snapCells[`${studentId}/${scol.schoologyColumnId}`];
        if (!state || (state.score == null && !state.missing)) continue;
        const username = resolveUser(studentId);
        const sMissing = Boolean(state.missing);
        const sScore = sMissing ? 0 : Number(state.score);
        const res = setCellScore(next, {
          section: sec,
          columnKey,
          username,
          score: sScore,
          missing: sMissing,
          source: 'schoology-snapshot',
          evidence: [{ type: 'schoology-snapshot', ref: `col:${scol.schoologyColumnId}` }],
          nowIso,
        });
        next = res.ledger;
        if (res.changed) counts.cellsImported += 1;
        const ck = cellRecordKey(sec, columnKey, username);
        if (next.cells[ck]) {
          next.cells[ck] = { ...next.cells[ck], syncedScore: sScore, syncedMissing: sMissing };
        }
      }
    }
  }

  // Apply column overrides from Schoology
  for (const ov of report.columnOverrides) {
    const k = columnRecordKey(sec, ov.columnKey);
    const cur = next.columns?.[k];
    if (!cur) continue;
    const isIxlPromotion = cur.kind === 'ixl_engagement'
      && ov.schoologyCategory === 'Assignments'
      && Number(ov.schoologyPoints) === 10;
    const updatedCol = {
      ...cur,
      kind: isIxlPromotion ? 'ixl_assignment' : cur.kind,
      title: ov.schoologyTitle || cur.title,
      category: ov.schoologyCategory || cur.category,
      maxPoints: ov.schoologyPoints != null ? Number(ov.schoologyPoints) : cur.maxPoints,
      syncedTitle: ov.schoologyTitle || cur.title,
      syncedCategory: ov.schoologyCategory || cur.category,
      syncedMaxPoints: ov.schoologyPoints != null ? Number(ov.schoologyPoints) : cur.maxPoints,
    };
    next = {
      ...next,
      updatedAt: nowIso,
      columns: { ...next.columns, [k]: updatedCol },
    };
    counts.columnOverridesApplied += 1;
  }

  // Import onlyInSchoology cells on previously known columns
  for (const cell of report.onlyInSchoology.cells) {
    const res = setCellScore(next, {
      section: sec,
      columnKey: cell.columnKey,
      username: cell.username,
      score: cell.score,
      missing: cell.missing,
      source: 'schoology-snapshot',
      evidence: [{ type: 'schoology-snapshot', ref: `col:${cell.schoologyColumnId}` }],
      nowIso,
    });
    next = res.ledger;
    if (res.changed) counts.cellsImported += 1;
    const k = cellRecordKey(sec, cell.columnKey, cell.username);
    if (next.cells[k]) {
      next = {
        ...next,
        cells: {
          ...next.cells,
          [k]: { ...next.cells[k], syncedScore: cell.score, syncedMissing: cell.missing },
        },
      };
    }
  }

  const applyOverride = (ov) => {
    const res = setCellScore(next, {
      section: sec,
      columnKey: ov.columnKey,
      username: ov.username,
      score: ov.liveBlank ? null : ov.liveScore,
      missing: ov.liveMissing,
      cleared: ov.liveBlank,
      source: 'teacher-schoology-edit',
      forceLower: true,
      overrideTeacherPin: true,
      teacherPinned: true,
      evidence: [{ type: 'schoology-snapshot', ref: `col:${ov.schoologyColumnId}` }],
      nowIso,
    });
    next = res.ledger;
    const k = cellRecordKey(sec, ov.columnKey, ov.username);
    if (next.cells[k]) {
      next = {
        ...next,
        cells: {
          ...next.cells,
          [k]: {
            ...next.cells[k],
            syncedScore: ov.liveBlank ? null : ov.liveScore,
            syncedMissing: ov.liveMissing,
          },
        },
      };
    }
  };

  if (acceptTeacherOverrides) {
    for (const ov of report.teacherOverrides) {
      applyOverride(ov);
      counts.teacherOverridesApplied += 1;
    }
  }

  if (preferSchoologyOnConflict) {
    for (const ov of report.concurrentConflicts) {
      applyOverride(ov);
      counts.concurrentConflictsApplied += 1;
    }
  }

  // Stamp synced baselines on matching cells
  const syncedCells = { ...next.cells };
  for (const [k, lCell] of Object.entries(syncedCells)) {
    if (lCell.section !== sec) continue;
    const col = next.columns?.[columnRecordKey(sec, lCell.columnKey)];
    const sColId = col?.schoologyAssignmentId;
    if (!sColId) continue;
    const uid = uidMap?.[lCell.username] || lCell.username;
    const state = snapCells[`${uid}/${sColId}`];
    if (!state) continue;
    const liveBlank = state.score == null && !state.missing;
    if (liveBlank && lCell.cleared) {
      if (lCell.syncedScore !== null || Boolean(lCell.syncedMissing)) {
        syncedCells[k] = { ...lCell, syncedScore: null, syncedMissing: false };
        counts.cellsSynced += 1;
      }
      continue;
    }
    if (liveBlank || lCell.cleared) continue;
    const sMissing = Boolean(state.missing);
    const sScore = sMissing ? 0 : Number(state.score);
    if (sMissing === Boolean(lCell.missing) && Math.abs(sScore - Number(lCell.score)) < 1e-6) {
      if (lCell.syncedScore !== sScore || Boolean(lCell.syncedMissing) !== sMissing) {
        syncedCells[k] = { ...lCell, syncedScore: sScore, syncedMissing: sMissing };
        counts.cellsSynced += 1;
      }
    }
  }
  next = { ...next, updatedAt: nowIso, cells: syncedCells };

  let learning = { signalsCount: 0, newlyActivated: [], updatedSuggestions: [] };
  if (autoLearn) {
    const signals = extractPreferenceSignals({
      columnOverrides: report.columnOverrides,
      teacherOverrides: acceptTeacherOverrides ? report.teacherOverrides : [],
    });
    const learned = applyPreferenceSignals(next.preferences, signals, { nowIso, autoActivate });
    next = { ...next, preferences: learned.preferences };
    learning = {
      signalsCount: signals.length,
      newlyActivated: learned.newlyActivated,
      updatedSuggestions: learned.updatedSuggestions,
    };
  }

  return { ledger: next, report, counts, learning, needsReview };
}

/**
 * Absorb non-conflicting Schoology entries (e.g. Grok Bot visual writes) into ledger.json:
 * - Binds schoologyAssignmentId on matched columns
 * - Imports onlyInSchoology cells into ledger
 * - Stamps syncedScore/syncedMissing on matched cells
 * - NEVER overwrites conflicting mismatches.
 */
export function absorbSnapshotIntoLedger(ledger, snapshotDoc, { section, uidMap = {}, nowIso = new Date().toISOString() } = {}) {
  const sec = normalizeSection(section);
  const snap = unwrapSectionSnapshot(snapshotDoc, sec);
  const report = crossCheckSnapshot(ledger, snap, { section: sec, uidMap });

  let next = ledger;
  const counts = { columnsLinked: 0, cellsImported: 0, cellsSynced: 0, mismatchesLeftForReview: report.mismatches.length };

  for (const m of report.columnMatches) {
    const col = next.columns?.[columnRecordKey(sec, m.columnKey)];
    if (!col) continue;
    const bound = applyColumnBinding(next, col, m, nowIso, { stampBaseline: false });
    next = bound.ledger;
    if (bound.linked) counts.columnsLinked += 1;
  }

  for (const cell of report.onlyInSchoology.cells) {
    const res = setCellScore(next, {
      section: sec,
      columnKey: cell.columnKey,
      username: cell.username,
      score: cell.score,
      missing: cell.missing,
      source: 'schoology-snapshot',
      evidence: [{ type: 'schoology-snapshot', ref: `col:${cell.schoologyColumnId}` }],
      nowIso,
    });
    next = res.ledger;
    if (res.changed) counts.cellsImported += 1;
  }

  const syncedNextCells = { ...next.cells };
  for (const cell of report.onlyInSchoology.cells) {
    const k = cellRecordKey(sec, cell.columnKey, cell.username);
    if (syncedNextCells[k]) {
      syncedNextCells[k] = { ...syncedNextCells[k], syncedScore: cell.score, syncedMissing: cell.missing };
    }
  }

  const uidToUser = new Map(Object.entries(uidMap || {}).map(([u, id]) => [String(id).trim(), u]));
  const snapCells = snap.cells || {};
  for (const [k, lCell] of Object.entries(syncedNextCells)) {
    if (lCell.section !== sec) continue;
    const col = next.columns?.[columnRecordKey(sec, lCell.columnKey)];
    const sColId = col?.schoologyAssignmentId;
    if (!sColId) continue;
    const uid = uidMap?.[lCell.username] || lCell.username;
    const state = snapCells[`${uid}/${sColId}`];
    if (!state) continue;
    const sMissing = Boolean(state.missing);
    const sScore = sMissing ? 0 : Number(state.score);
    if (sMissing === Boolean(lCell.missing) && Math.abs(sScore - Number(lCell.score)) < 1e-6) {
      if (lCell.syncedScore !== sScore || Boolean(lCell.syncedMissing) !== sMissing) {
        syncedNextCells[k] = { ...lCell, syncedScore: sScore, syncedMissing: sMissing };
        counts.cellsSynced += 1;
      }
    }
  }

  void uidToUser;
  next = { ...next, updatedAt: nowIso, cells: syncedNextCells };
  return { ledger: next, report, counts };
}
