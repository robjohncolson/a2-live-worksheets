import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { nameMatchScore } from '../roster-server/names-match.js';
import {
  columnRecordKey,
  getEffectiveKindRules,
  normalizeSection,
  setCellScore,
  todayNY,
  upsertColumn,
} from './a2-gradebook-store.mjs';
import { formatIxlTitle } from './a2-preferences.mjs';
import { groupJamMakeupPoints, loadGradingRules } from './a2-grading-rules.mjs';

const ROOT = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');

/** Parse a CSV line handling double-quoted fields and escaped quotes. */
export function splitCsvLine(line) {
  const fields = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (ch === ',' && !inQuotes) {
      fields.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  fields.push(current.trim());
  return fields;
}

/** Parse roster-view-Period{C,D,G}.csv into active student records, skipping teacher rows. */
export function parseRosterCsv(csvText, { teacherSurname = '' } = {}) {
  const lines = String(csvText || '').split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];
  const header = splitCsvLine(lines[0]).map((h) => h.trim());
  const idx = (name) => header.indexOf(name);
  const nameIdx = idx('realName');
  const secIdx = idx('section');
  const userIdx = idx('username');
  const roleIdx = idx('role');
  if (nameIdx < 0 || userIdx < 0) {
    throw new Error('Roster CSV missing required realName or username column');
  }
  const teacherNeedle = String(teacherSurname || '').trim().toLowerCase();
  const students = [];
  for (const line of lines.slice(1)) {
    const cols = splitCsvLine(line);
    const realName = (cols[nameIdx] || '').trim();
    const username = (cols[userIdx] || '').trim();
    if (!realName || !username) continue;
    const role = roleIdx >= 0 ? (cols[roleIdx] || 'student').trim().toLowerCase() : 'student';
    if (role && role !== 'student') continue;
    if (teacherNeedle && realName.toLowerCase().includes(teacherNeedle)) continue;
    const rawSec = secIdx >= 0 ? cols[secIdx] : '';
    let section = null;
    try { section = rawSec ? normalizeSection(rawSec) : null; } catch { section = rawSec || null; }
    students.push({ realName, section, username });
  }
  return students;
}

function toNumOrNull(val) {
  if (val == null || val === '' || val === '-' || val === '.' || /^n\/?a$/i.test(String(val).trim())) return null;
  const cleaned = String(val).replace(/%/g, '').trim();
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function parseTableRows(rawText) {
  const lines = String(rawText || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return [];

  const splitRow = (line) => {
    if (line.includes('\t')) return line.split('\t').map((s) => s.trim());
    if (line.includes(',')) return splitCsvLine(line);
    return line.split(/\s{2,}/).map((s) => s.trim());
  };

  const firstCells = splitRow(lines[0]).map((c) => c.toLowerCase());
  const looksLikeHeader = firstCells.some((c) => /student|name|smart\s*score|questions|score|correct|jam/.test(c));
  let nameCol = 0;
  let scoreCol = 1;
  let qCol = 2;
  let correctCol = -1;
  let timeCol = -1;
  let startIdx = 0;

  if (looksLikeHeader) {
    startIdx = 1;
    nameCol = firstCells.findIndex((c) => /student|name/.test(c));
    scoreCol = firstCells.findIndex((c) => /smart\s*score|^score$|^s$/.test(c));
    qCol = firstCells.findIndex((c) => /question|^q$/.test(c));
    correctCol = firstCells.findIndex((c) => /correct|^jam$/.test(c));
    timeCol = firstCells.findIndex((c) => /time|min/.test(c));
    if (nameCol < 0) nameCol = 0;
    if (scoreCol < 0 && correctCol < 0) scoreCol = 1;
  }

  const rows = [];
  for (const line of lines.slice(startIdx)) {
    const cells = splitRow(line);
    if (cells.length < 2) continue;
    const rawName = (cells[nameCol] || '').trim();
    if (!rawName) continue;

    // Support Group Jam fraction cells like "4/6" in scoreCol or correctCol
    let smartScore = scoreCol >= 0 ? toNumOrNull(cells[scoreCol]) : null;
    let questions = qCol >= 0 ? toNumOrNull(cells[qCol]) : null;
    let correct = correctCol >= 0 ? toNumOrNull(cells[correctCol]) : null;
    for (const checkCol of [correctCol, scoreCol]) {
      if (checkCol < 0) continue;
      const m = /^\s*(\d+)\s*\/\s*(\d+)\s*$/.exec(cells[checkCol] || '');
      if (m) {
        correct = Number(m[1]);
        questions = Number(m[2]);
        if (checkCol === scoreCol) smartScore = null;
        break;
      }
    }

    rows.push({
      rawName,
      smartScore,
      questions,
      correct,
      timeMin: timeCol >= 0 ? toNumOrNull(cells[timeCol]) : null,
    });
  }
  return rows;
}

/**
 * Parse a2-ixl-ingest/v1 JSON, ixl_skill_status.py analytics JSON, or raw pasted CSV/TSV/table text.
 */
export function parseIxlInput(rawTextOrObj, { code = '', section = null, date = null, mode = 'engagement' } = {}) {
  let parsed = rawTextOrObj;
  if (typeof rawTextOrObj === 'string') {
    const trimmed = rawTextOrObj.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      parsed = JSON.parse(trimmed);
    } else {
      return {
        schemaVersion: 'a2-ixl-ingest/v1',
        detectedFormat: 'pasted-table',
        code: String(code || '').trim().toUpperCase(),
        section: section ? normalizeSection(section) : null,
        date: date || todayNY(),
        mode,
        rows: parseTableRows(trimmed),
      };
    }
  }

  if (parsed && parsed.schemaVersion === 'a2-ixl-ingest/v1') {
    return {
      schemaVersion: 'a2-ixl-ingest/v1',
      detectedFormat: 'a2-ixl-ingest/v1',
      code: String(parsed.code || code || '').trim().toUpperCase(),
      section: parsed.section ? normalizeSection(parsed.section) : (section ? normalizeSection(section) : null),
      date: parsed.date || date || todayNY(),
      mode: parsed.mode || mode,
      rows: (parsed.rows || []).map((r) => ({
        rawName: String(r.rawName || '').trim(),
        smartScore: toNumOrNull(r.smartScore),
        questions: toNumOrNull(r.questions),
        correct: toNumOrNull(r.correct),
        timeMin: toNumOrNull(r.timeMin),
      })),
    };
  }

  if (parsed && typeof parsed.rows === 'object' && !Array.isArray(parsed.rows)) {
    const targetCode = String(code || Object.keys(parsed.rows)[0] || '').trim().toUpperCase();
    const skillRows = parsed.rows[targetCode] || parsed.rows[targetCode.toLowerCase()] || [];
    return {
      schemaVersion: 'a2-ixl-ingest/v1',
      detectedFormat: 'ixl-analytics-json',
      code: targetCode,
      section: section ? normalizeSection(section) : null,
      date: date || todayNY(),
      mode,
      rows: skillRows.map((r) => ({
        rawName: `${r.fn || ''} ${r.ln || ''}`.trim(),
        smartScore: toNumOrNull(r.s),
        questions: toNumOrNull(r.q),
        timeMin: toNumOrNull(r.timeMin),
      })),
    };
  }

  throw new Error('Unrecognized IXL input format');
}

function normalizeNameBasic(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[,\-]/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function flipLastFirst(rawName) {
  const str = String(rawName || '').trim();
  if (!str.includes(',')) return str;
  const [last, first] = str.split(',', 2).map((s) => s.trim());
  return first && last ? `${first} ${last}` : str;
}

/** Strict student matching: alias -> exact -> nameMatchScore -> unique single-token first name. Never guess ties. */
export function matchStudentToRoster(rawName, roster = [], aliases = {}) {
  const cleaned = String(rawName || '').trim();
  if (!cleaned) return { status: 'unmatched', student: null, matchType: 'empty' };

  const aliasMap = new Map(
    Object.entries(aliases || {}).map(([k, v]) => [k.trim().toLowerCase(), String(v).trim()])
  );
  const aliasTarget = aliasMap.get(cleaned.toLowerCase());
  if (aliasTarget) {
    const found = roster.find(
      (s) => s.username.toLowerCase() === aliasTarget.toLowerCase()
        || s.realName.toLowerCase() === aliasTarget.toLowerCase()
    );
    if (found) return { status: 'matched', student: found, matchType: 'alias' };
  }

  const candidateForm = flipLastFirst(cleaned);
  const targetNorm = normalizeNameBasic(candidateForm);

  const exactMatches = roster.filter((s) => normalizeNameBasic(s.realName) === targetNorm);
  if (exactMatches.length === 1) {
    return { status: 'matched', student: exactMatches[0], matchType: 'exact' };
  }
  if (exactMatches.length > 1) {
    return { status: 'ambiguous', student: null, matchType: 'exact-tie' };
  }

  const scored = roster
    .map((s) => ({ student: s, score: nameMatchScore(candidateForm, s.realName) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score);

  if (scored.length === 1 || (scored.length > 1 && scored[0].score > scored[1].score)) {
    return { status: 'matched', student: scored[0].student, matchType: 'fuzzy' };
  }
  if (scored.length > 1 && scored[0].score === scored[1].score) {
    return { status: 'ambiguous', student: null, matchType: 'fuzzy-tie' };
  }

  const tokens = targetNorm.split(' ').filter(Boolean);
  if (tokens.length === 1 && tokens[0].length >= 2) {
    const firstMatches = roster.filter((s) => normalizeNameBasic(s.realName).split(' ')[0] === tokens[0]);
    if (firstMatches.length === 1) {
      return { status: 'matched', student: firstMatches[0], matchType: 'unique-first' };
    }
    if (firstMatches.length > 1) {
      return { status: 'ambiguous', student: null, matchType: 'first-tie' };
    }
  }

  return { status: 'unmatched', student: null, matchType: 'none' };
}

function median(numbers) {
  if (!numbers.length) return null;
  const sorted = [...numbers].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/** Load committed IXL skill, lesson-skill, and topic-assessment references cleanly. */
export function loadCurriculumRefs(rootDir = ROOT) {
  const readJsonIfExists = (rel) => {
    const p = join(rootDir, rel);
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
  };
  return {
    skillMap: readJsonIfExists('data/ixl-algebra2-skills.json'),
    lessonSkills: readJsonIfExists('data/a2-lesson-skills.json'),
    topicAssessments: readJsonIfExists('data/a2-topic-assessments.json'),
  };
}

export function resolveCurriculumImpact(code, { skillMap, lessonSkills, topicAssessments } = {}) {
  const upper = String(code || '').trim().toUpperCase();
  const skill = (skillMap?.skills || []).find((s) => String(s.code).toUpperCase() === upper) || null;

  const lessonMatches = [];
  for (const [lesson, entries] of Object.entries(lessonSkills?.lessons || {})) {
    for (const entry of entries || []) {
      if (String(entry.code || '').toUpperCase() !== upper) continue;
      const examples = Array.isArray(entry.example)
        ? entry.example
        : (entry.example != null ? [entry.example] : []);
      lessonMatches.push({ lesson, level: entry.level || 'core', examples, note: entry.note || null });
    }
  }

  const matchedLessons = new Set(lessonMatches.map((m) => m.lesson));
  const atRiskTopicItems = [];
  for (const [topicNum, topicObj] of Object.entries(topicAssessments?.topics || {})) {
    for (const item of topicObj?.byItem || []) {
      const itemSkills = (item.skills || []).map((s) => String(s).toUpperCase());
      const matchesSkill = itemSkills.includes(upper);
      const matchesLesson = matchedLessons.has(item.lesson);
      if (!matchesSkill && !matchesLesson) continue;
      atRiskTopicItems.push({
        topic: topicNum,
        itemNumber: item.n,
        dok: item.dok ?? null,
        lesson: item.lesson,
        examples: item.examples || [],
        sat: item.sat || null,
        precalc: item.precalc || null,
      });
    }
  }

  return {
    code: upper,
    skillName: skill?.skill || null,
    directoryId: skill?.directoryId || null,
    strand: skill?.strand || null,
    url: skill?.url || skill?.search || null,
    lessonMatches,
    atRiskTopicItems,
  };
}

/** Build a complete IXL digest report for one section + skill code. */
export function buildIxlDigest({
  ingest,
  roster = [],
  aliases = {},
  existingLedger = null,
  section = null,
  date = null,
  mode = null,
  threshold = null,
  skillMap = null,
  lessonSkills = null,
  topicAssessments = null,
}) {
  const targetSection = normalizeSection(section || ingest.section);
  const targetDate = date || ingest.date || todayNY();
  const targetMode = mode || ingest.mode || 'engagement';
  const code = String(ingest.code || '').trim().toUpperCase();
  if (!code) throw new Error('IXL skill code is required');

  const kind = targetMode === 'assignment' ? 'ixl_assignment' : 'ixl_engagement';
  const effective = getEffectiveKindRules(existingLedger, kind, targetSection);
  const maxPoints = effective.maxPoints;
  const isGroupJam = targetMode === 'group-jam';
  const isFlatJam = isGroupJam && effective.jamScoring === 'flat_100';
  const jamRules = isGroupJam ? loadGradingRules() : null;
  const requiredThreshold = threshold != null && threshold !== '' && Number.isFinite(Number(threshold))
    ? Number(threshold)
    : (effective.smartScoreCutoff ?? (targetMode === 'assignment' ? 70 : 60));

  const sectionRoster = roster.filter((s) => !s.section || s.section === targetSection);
  const columnKey = `IXL:${targetDate}:${code}`;
  const existingCells = existingLedger?.cells || {};

  const matchedByUser = new Map();
  const unmatched = [];
  const ambiguous = [];

  for (const row of ingest.rows || []) {
    const match = matchStudentToRoster(row.rawName, sectionRoster, aliases);
    if (match.status === 'matched') {
      const prev = matchedByUser.get(match.student.username);
      const rank = (r) => (r.correct != null ? 1000 + r.correct : (r.smartScore ?? -1));
      if (!prev || rank(row) > rank(prev)) {
        matchedByUser.set(match.student.username, { ...row, matchType: match.matchType });
      }
    } else if (match.status === 'ambiguous') {
      ambiguous.push({ rawName: row.rawName, smartScore: row.smartScore });
    } else {
      unmatched.push({ rawName: row.rawName, smartScore: row.smartScore });
    }
  }

  const buckets = { notStarted: 0, b1_39: 0, b40_59: 0, b60_69: 0, b70_plus: 0 };
  const studentRows = [];
  const attemptedScores = [];
  const pullGroups = { ready: [], nearCutoff: [], reteach: [], notStarted: [] };

  let passedCount = 0;
  let missingCount = 0;
  let blankCount = 0;
  let makeupClearedCount = 0;
  let nearCutoffCount = 0;
  let below60Count = 0;

  for (const student of sectionRoster) {
    const entry = matchedByUser.get(student.username) || null;
    const smartScore = entry?.smartScore ?? null;
    const questions = entry?.questions ?? null;
    const correct = entry?.correct ?? null;
    const existingCell = existingCells[`${targetSection}/${columnKey}/${student.username}`] || null;
    const wasMissing = Boolean(existingCell?.missing);

    if (smartScore == null) buckets.notStarted += 1;
    else if (smartScore < 40) buckets.b1_39 += 1;
    else if (smartScore < 60) buckets.b40_59 += 1;
    else if (smartScore < 70) buckets.b60_69 += 1;
    else buckets.b70_plus += 1;

    if (smartScore != null) attemptedScores.push(smartScore);
    if (smartScore == null || smartScore < 60) below60Count += 1;

    let passed = false;
    let points = 0;
    let nearCutoff = false;

    if (isGroupJam) {
      // Live jam reports use a correct/total fraction. A later skill-status row
      // (SmartScore, maybe questions, no jam fraction) is make-up, not live credit.
      const liveParticipated = Boolean(entry) && correct != null;
      const makeupPts = groupJamMakeupPoints(maxPoints, jamRules);
      const reachedMakeup = smartScore != null && smartScore >= requiredThreshold;
      if (wasMissing) {
        if (reachedMakeup) {
          passed = true;
          points = makeupPts;
        }
      } else if (liveParticipated) {
        passed = true;
        points = isFlatJam ? maxPoints : maxPoints + Math.max(0, Number(correct || 0));
      } else if (reachedMakeup) {
        // Non-participant at or above the threshold (no prior Missing cell).
        passed = true;
        points = makeupPts;
      }
    } else {
      passed = smartScore != null && smartScore >= requiredThreshold;
      nearCutoff = smartScore != null && smartScore >= requiredThreshold - 10 && smartScore < requiredThreshold;
      points = passed ? maxPoints : 0;
    }

    const leaveBlank = !passed && effective.nonStarterPolicy === 'blank';
    const makeupCleared = passed && wasMissing;
    const gradeAction = makeupCleared ? 'MAKEUP_CLEARED' : (passed ? 'PASS' : (leaveBlank ? 'BLANK' : 'MISSING'));
    if (leaveBlank) points = null;

    if (passed) passedCount += 1;
    else if (leaveBlank) blankCount += 1;
    else missingCount += 1;
    if (makeupCleared) makeupClearedCount += 1;
    if (nearCutoff) nearCutoffCount += 1;

    const effortFlags = [];
    if (isGroupJam) {
      if (!passed) effortFlags.push('not_started');
    } else if (smartScore == null) {
      effortFlags.push('not_started');
    } else {
      if (questions != null && questions >= 20 && smartScore < requiredThreshold) effortFlags.push('rollback_frustration');
      if (questions != null && questions > 0 && questions <= 3 && smartScore < 40) effortFlags.push('quick_quit');
    }

    const rowOut = {
      username: student.username,
      realName: student.realName,
      smartScore,
      questions,
      correct,
      timeMin: entry?.timeMin ?? null,
      gradeAction,
      nearCutoff,
      points,
      missing: !passed && !leaveBlank,
      cleared: leaveBlank,
      effortFlags,
    };
    studentRows.push(rowOut);

    if (passed) pullGroups.ready.push(student.realName);
    else if (nearCutoff) pullGroups.nearCutoff.push(student.realName);
    else if (smartScore == null) pullGroups.notStarted.push(student.realName);
    else pullGroups.reteach.push(student.realName);
  }

  const activeCount = sectionRoster.length;
  const attemptedCount = attemptedScores.length;
  const medianSmartScore = median(attemptedScores);
  const pctBelow60 = activeCount > 0 ? Math.round((below60Count / activeCount) * 100) : 0;

  const promotionReasons = [];
  if (medianSmartScore != null && medianSmartScore < 55) {
    promotionReasons.push(`Attempted median SmartScore is ${medianSmartScore} (< 55).`);
  }
  if (activeCount > 0 && below60Count / activeCount > 0.40) {
    promotionReasons.push(`${below60Count}/${activeCount} (${pctBelow60}%) students are below SmartScore 60 (> 40%).`);
  }
  const promotionWatch = {
    recommended: promotionReasons.length > 0 && targetMode === 'engagement',
    reasons: promotionReasons,
  };

  const curriculum = resolveCurriculumImpact(code, { skillMap, lessonSkills, topicAssessments });
  const digest = {
    schemaVersion: 'a2-ixl-digest/v1',
    section: targetSection,
    date: targetDate,
    mode: targetMode,
    maxPoints,
    threshold: requiredThreshold,
    columnKey,
    code,
    appliedPreferences: {
      category: effective.category,
      maxPoints: effective.maxPoints,
      nonStarterPolicy: effective.nonStarterPolicy,
      jamScoring: effective.jamScoring,
      titleStyle: effective.titleStyle,
    },
    curriculum,
    metrics: {
      activeCount,
      attemptedCount,
      passedCount,
      missingCount,
      blankCount,
      makeupClearedCount,
      nearCutoffCount,
      medianSmartScore,
      pctBelow60,
      buckets,
    },
    promotionWatch,
    pullGroups,
    students: studentRows,
    unmatched,
    ambiguous,
  };
  digest.planSnippet = renderSanitizedSummary(digest);
  return digest;
}

/** Verify pending student make-up claims against observed IXL SmartScores. */
export function verifyMakeupClaims(claims = [], digest) {
  const byUser = new Map((digest.students || []).map((s) => [s.username, s]));
  const byName = new Map((digest.students || []).map((s) => [normalizeNameBasic(s.realName), s]));
  const req = digest.threshold;

  return (claims || []).map((claim) => {
    const username = claim.username ? String(claim.username).trim() : null;
    const student = (username && byUser.get(username))
      || (claim.rawName && byName.get(normalizeNameBasic(flipLastFirst(claim.rawName))))
      || null;

    if (!student) {
      return {
        claim,
        status: 'UNMATCHED_STUDENT',
        observedSmartScore: null,
        requiredThreshold: req,
        readyToUpdate: false,
      };
    }
    if (student.smartScore == null) {
      return {
        claim,
        username: student.username,
        status: 'NOT_FOUND_ON_IXL',
        observedSmartScore: null,
        requiredThreshold: req,
        readyToUpdate: false,
      };
    }
    const ok = student.smartScore >= req;
    return {
      claim,
      username: student.username,
      status: ok ? 'VERIFIED' : 'BELOW_THRESHOLD',
      observedSmartScore: student.smartScore,
      requiredThreshold: req,
      readyToUpdate: ok,
    };
  });
}

/** Commit an IXL digest into the local gradebook ledger (respecting never-lower-grade & teacher-pin guards). */
export function commitIxlDigestToLedger(ledger, digest, { forceLower = false, nowIso = new Date().toISOString() } = {}) {
  const kind = digest.mode === 'assignment' ? 'ixl_assignment' : 'ixl_engagement';
  const effective = getEffectiveKindRules(ledger, kind, digest.section);
  const skillName = digest.curriculum?.skillName || '';
  const skillNames = skillName ? { [digest.code]: skillName } : {};
  const ixlUrls = digest.curriculum?.url ? { [digest.code]: digest.curriculum.url } : {};
  const firstLesson = digest.curriculum?.lessonMatches?.[0]?.lesson || null;
  const title = formatIxlTitle({
    code: digest.code,
    skillName,
    date: digest.date,
    mode: digest.mode,
    titleStyle: effective.titleStyle,
  });

  let next = upsertColumn(ledger, {
    section: digest.section,
    columnKey: digest.columnKey,
    title,
    kind,
    category: effective.category,
    maxPoints: effective.maxPoints,
    dueDate: digest.date,
    lesson: firstLesson,
    ixlCodes: [digest.code],
    ixlSkillNames: skillNames,
    ixlUrls,
    nowIso,
    mode: digest.mode,
  }).ledger;

  const counts = {
    updated: 0,
    unchanged: 0,
    blockedLower: 0,
    blockedTeacherPin: 0,
    skippedBlank: 0,
    makeupCleared: 0,
    markedMissing: 0,
    passed: 0,
  };
  for (const s of digest.students || []) {
    if (s.gradeAction === 'BLANK' || s.cleared) {
      counts.skippedBlank += 1;
      continue;
    }
    const res = setCellScore(next, {
      section: digest.section,
      columnKey: digest.columnKey,
      username: s.username,
      score: s.points,
      missing: s.missing,
      source: 'ixl-digest',
      evidence: [{ type: 'ixl-digest', ref: `${digest.date}:${digest.code}`, smartScore: s.smartScore }],
      forceLower,
      nowIso,
    });
    next = res.ledger;
    if (res.blockedTeacherPin) counts.blockedTeacherPin += 1;
    else if (res.blockedLower) counts.blockedLower += 1;
    else if (res.changed) counts.updated += 1;
    else counts.unchanged += 1;

    if (s.gradeAction === 'MAKEUP_CLEARED') counts.makeupCleared += 1;
    if (s.missing) counts.markedMissing += 1;
    else counts.passed += 1;
  }

  return { ledger: next, columnKey: columnRecordKey(digest.section, digest.columnKey), counts };
}

/** Zero-name summary safe for Class Log plans, walkthroughs, and stdout. */
export function renderSanitizedSummary(digest) {
  const m = digest.metrics;
  const skillLabel = digest.curriculum?.skillName ? `${digest.code} (${digest.curriculum.skillName})` : digest.code;
  const lines = [
    `Period ${digest.section} — ${digest.date} — IXL ${skillLabel} [${digest.mode}, cutoff ${digest.threshold}]`,
    `- Completion: ${m.passedCount}/${m.activeCount} passed (${m.makeupClearedCount} make-ups cleared), ${m.missingCount} Missing (${m.nearCutoffCount} near cutoff ${digest.threshold - 10}–${digest.threshold - 1}).`,
    `- Attempted median SmartScore: ${m.medianSmartScore ?? 'N/A'} | Buckets: 0=${m.buckets.notStarted}, 1-39=${m.buckets.b1_39}, 40-59=${m.buckets.b40_59}, 60-69=${m.buckets.b60_69}, 70+=${m.buckets.b70_plus}.`,
  ];
  if (digest.promotionWatch?.recommended) {
    lines.push(`- PROMOTION WATCH (Assignments recommendation): ${digest.promotionWatch.reasons.join(' ')}`);
  }
  const topicItems = digest.curriculum?.atRiskTopicItems || [];
  if (topicItems.length) {
    const itemSummary = topicItems.slice(0, 6).map((t) => `T${t.topic} #${t.itemNumber} (${t.lesson}, DOK ${t.dok ?? '?'})`).join(', ');
    lines.push(`- Topic Assessment links: ${itemSummary}${topicItems.length > 6 ? ` (+${topicItems.length - 6} more)` : ''}.`);
  }
  if (digest.unmatched?.length || digest.ambiguous?.length) {
    lines.push(`- Name matching alerts: ${digest.unmatched.length} unmatched, ${digest.ambiguous.length} ambiguous (resolve in ixl-aliases.json).`);
  }
  return lines.join('\n');
}

/** Full private Markdown digest (written ONLY under roster-local/). */
export function renderDigestMarkdown(digest) {
  const lines = [
    `# IXL Digest — Period ${digest.section} — ${digest.date} — ${digest.code}`,
    '',
    renderSanitizedSummary(digest),
    '',
    '## Small-Group Pull Lists (Private)',
    `- **Near Cutoff (${digest.threshold - 10}–${digest.threshold - 1}):** ${digest.pullGroups.nearCutoff.join(', ') || 'None'}`,
    `- **Reteach (< ${digest.threshold - 10}):** ${digest.pullGroups.reteach.join(', ') || 'None'}`,
    `- **Not Started:** ${digest.pullGroups.notStarted.join(', ') || 'None'}`,
    '',
    '## Student Table',
    '| Student | SmartScore | Questions | Action | Flags |',
    '|---|---:|---:|---|---|',
  ];
  for (const s of digest.students) {
    lines.push(`| ${s.realName} | ${s.smartScore ?? '—'} | ${s.questions ?? '—'} | ${s.gradeAction}${s.nearCutoff ? ' (near)' : ''} | ${s.effortFlags.join(', ') || '—'} |`);
  }
  if (digest.unmatched.length || digest.ambiguous.length) {
    lines.push('', '## Unresolved Names');
    for (const u of digest.unmatched) lines.push(`- Unmatched: \`${u.rawName}\` (SmartScore ${u.smartScore ?? '—'})`);
    for (const a of digest.ambiguous) lines.push(`- Ambiguous: \`${a.rawName}\` (SmartScore ${a.smartScore ?? '—'})`);
  }
  return lines.join('\n') + '\n';
}
