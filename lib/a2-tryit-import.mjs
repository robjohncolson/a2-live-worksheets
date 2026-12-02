import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  normalizeSection,
  setCellScore,
  todayNY,
  upsertColumn,
} from './a2-gradebook-store.mjs';
import { matchStudentToRoster } from './a2-ixl-digest.mjs';

const ROOT = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');

/** Read a balanced {...} group starting at `openBraceIdx`. Returns { text, endIdx } or null. */
export function readBraceGroup(str, openBraceIdx) {
  if (str[openBraceIdx] !== '{') return null;
  let depth = 0;
  for (let i = openBraceIdx; i < str.length; i++) {
    if (str[i] === '\\' && i + 1 < str.length) {
      i += 1;
      continue;
    }
    if (str[i] === '{') depth += 1;
    else if (str[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        return { text: str.slice(openBraceIdx + 1, i), endIdx: i };
      }
    }
  }
  return null;
}

function findCommandArgs(src, command, argCount) {
  const results = [];
  const token = `\\${command}`;
  let pos = 0;
  while (pos < src.length) {
    const idx = src.indexOf(token, pos);
    if (idx < 0) break;
    const after = src[idx + token.length] || '';
    if (/[A-Za-z]/.test(after)) {
      pos = idx + token.length;
      continue;
    }
    let cursor = idx + token.length;
    const args = [];
    let ok = true;
    for (let k = 0; k < argCount; k++) {
      while (cursor < src.length && /\s/.test(src[cursor])) cursor += 1;
      const g = readBraceGroup(src, cursor);
      if (!g) { ok = false; break; }
      args.push(g.text);
      cursor = g.endIdx + 1;
    }
    if (ok) {
      results.push({ index: idx, endIdx: cursor, args });
      pos = cursor;
    } else {
      pos = idx + token.length;
    }
  }
  return results;
}

function cleanLatexText(s) {
  return String(s || '')
    .replace(/\\blank\[[^\]]*\]/g, '____')
    .replace(/\\lines\[[^\]]*\]/g, '')
    .replace(/\\quad|\\qquad/g, '  ')
    .replace(/\\vspace\{[^}]*\}/g, '')
    .replace(/\\textbf\{([^}]*)\}/g, '$1')
    .replace(/\\emph\{([^}]*)\}/g, '$1')
    .replace(/\\\\/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Extract Try It sections, TE answers, and IXL skills from a fast-packet .tex file. */
export function extractTryItsFromLatex(texContent) {
  const src = String(texContent || '');
  const wsparts = findCommandArgs(src, 'wspart', 2);
  const tryIts = [];

  for (let i = 0; i < wsparts.length; i++) {
    const part = wsparts[i];
    const label = part.args[0].trim();
    const m = /^Try\s+It\s+(\d+[a-z]?)/i.exec(label);
    if (!m) continue;

    const rawNum = m[1];
    const n = /^\d+$/.test(rawNum) ? Number(rawNum) : rawNum;
    const nextStart = i + 1 < wsparts.length ? wsparts[i + 1].index : src.indexOf('\\end{document}', part.endIdx);
    const blockEnd = nextStart > part.endIdx ? nextStart : src.length;
    const block = src.slice(part.endIdx, blockEnd);

    const tnotes = findCommandArgs(block, 'tnote', 1).map((t) => cleanLatexText(t.args[0]));
    const ansMatches = findCommandArgs(block, 'ans', 2).map((a) => cleanLatexText(a.args[1]));
    const commentNotes = block
      .split(/\r?\n/)
      .filter((line) => /^\s*%\s*Teacher note:/i.test(line))
      .map((line) => line.replace(/^\s*%\s*Teacher note:\s*/i, '').trim());

    const promptSnippet = cleanLatexText(
      block
        .split(/\r?\n/)
        .filter((line) => !/^\s*%/.test(line))
        .join('\n')
        .replace(/\\tnote\{[\s\S]*$/m, '')
    ).slice(0, 600);

    tryIts.push({
      n,
      label,
      title: cleanLatexText(part.args[1]),
      promptSnippet,
      answers: [...ansMatches, ...tnotes].filter(Boolean),
      teacherNotes: commentNotes,
    });
  }

  const ixlSkills = findCommandArgs(src, 'ixlrow', 3).map((row) => {
    const rawCode = row.args[0];
    const codeMatch = /\b([A-Z0-9]{3})\b/.exec(rawCode);
    return {
      code: codeMatch ? codeMatch[1] : cleanLatexText(rawCode),
      starred: /bigstar/.test(rawCode),
      title: cleanLatexText(row.args[1]),
      note: cleanLatexText(row.args[2]),
    };
  });

  return { tryIts, ixlSkills };
}

/** Build a ready-to-paste Gemini Web App prompt from docs/GEMINI_WEBAPP_TRYIT_PROMPT.md + extracted keys. */
export function buildFilledGeminiPrompt({
  templateMd = null,
  section,
  lesson,
  quizDate = todayNY(),
  album = '',
  tryIts = [],
}) {
  const sec = normalizeSection(section);
  const templatePath = resolve(ROOT, 'docs/GEMINI_WEBAPP_TRYIT_PROMPT.md');
  const rawTemplate = templateMd ?? readFileSync(templatePath, 'utf8');
  const fenceStart = rawTemplate.indexOf('````markdown');
  const fenceEnd = fenceStart >= 0 ? rawTemplate.lastIndexOf('````') : -1;
  let promptBody = fenceStart >= 0 && fenceEnd > fenceStart
    ? rawTemplate.slice(fenceStart + '````markdown'.length, fenceEnd).trim()
    : rawTemplate.trim();

  const tryItList = tryIts.length ? tryIts.map((t) => `Try It ${t.n}`).join(', ') : 'Try It [N]';
  const tryItJsonArray = JSON.stringify(tryIts.length ? tryIts.map((t) => t.n) : [1]);
  const keyLines = tryIts.length
    ? tryIts.map((t) => {
      const ans = t.answers?.length ? t.answers.join(' | ') : '[Add TE answer key]';
      return `  - Try It ${t.n} (${t.title || 'Try It'}): ${ans}`;
    }).join('\n')
    : '  [Paste the expected final answer(s) AND required intermediate steps.]';

  const albumValue = album || `Album "A2 Period ${sec} ${lesson} Try-Its" on ${quizDate}`;

  promptBody = promptBody
    .replace('- Section: [C / D / G]', `- Section: ${sec}`)
    .replace('- Lesson: [e.g. 2-1]', `- Lesson: ${lesson}`)
    .replace('- Quiz / Due Date (YYYY-MM-DD): [e.g. 2026-12-04]', `- Quiz / Due Date (YYYY-MM-DD): ${quizDate}`)
    .replace('- Try-It(s) to Grade: [e.g. Try It 5  OR  Try It 1, Try It 4]', `- Try-It(s) to Grade: ${tryItList}`)
    .replace(
      '- Google Photos Album or Date/Time Window: [e.g. Album "A2 Period C 2-1 Try-Its" from Dec 4, 2026]',
      `- Google Photos Album or Date/Time Window: ${albumValue}`
    )
    .replace(
      '  [Paste the expected final answer(s) AND the key intermediate steps students must show for full depth of work.]',
      keyLines
    )
    .replace('"section": "C",', `"section": "${sec}",`)
    .replace('"lesson": "2-1",', `"lesson": "${lesson}",`)
    .replace('"quizDate": "2026-12-04",', `"quizDate": "${quizDate}",`)
    .replace('"tryIts": [5],', `"tryIts": ${tryItJsonArray},`);

  return promptBody + '\n';
}

/** Parse and validate a2-tryit-vision/v1 JSON (tolerates surrounding markdown code fences). */
export function parseTryItVisionJson(rawTextOrObj) {
  let parsed = rawTextOrObj;
  if (typeof rawTextOrObj === 'string') {
    let text = rawTextOrObj.trim();
    const fenceMatch = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(text);
    if (fenceMatch) text = fenceMatch[1].trim();
    parsed = JSON.parse(text);
  }
  if (!parsed || parsed.schemaVersion !== 'a2-tryit-vision/v1') {
    throw new Error('Expected schemaVersion "a2-tryit-vision/v1"');
  }
  const section = normalizeSection(parsed.section);
  const lesson = String(parsed.lesson || '').trim();
  if (!lesson) throw new Error('lesson is required in a2-tryit-vision/v1');
  if (!Array.isArray(parsed.entries)) throw new Error('entries array is required in a2-tryit-vision/v1');

  const entries = parsed.entries.map((entry, idx) => {
    const missing = Boolean(entry.missing) || entry.accuracy === 'blank' || entry.score === 0 && entry.workDepth === 'none';
    const rawScore = missing ? 0 : Number(entry.score);
    const score = Number.isFinite(rawScore) ? Math.min(10, Math.max(0, Math.round(rawScore))) : null;
    const flags = Array.isArray(entry.flags) ? entry.flags.map((f) => String(f)) : [];
    if (score == null && !flags.includes('needs-teacher-look')) flags.push('needs-teacher-look');
    return {
      entryIndex: idx,
      photoRef: String(entry.photoRef || `photo-${idx + 1}`),
      rawName: entry.rawName == null ? null : String(entry.rawName).trim() || null,
      tryIt: entry.tryIt ?? (Array.isArray(parsed.tryIts) ? parsed.tryIts[0] : 1),
      score,
      missing,
      accuracy: entry.accuracy || (missing ? 'blank' : 'minor-error'),
      workDepth: entry.workDepth || (missing ? 'none' : 'partial'),
      confidence: entry.confidence || (score == null ? 'low' : 'medium'),
      flags,
      rationale: String(entry.rationale || '').trim(),
      misconception: entry.misconception ?? null,
      studentFeedback: entry.studentFeedback ?? null,
    };
  });

  return {
    schemaVersion: 'a2-tryit-vision/v1',
    captureMode: parsed.captureMode || 'google-photos',
    section,
    lesson,
    quizDate: parsed.quizDate || todayNY(),
    tryIts: Array.isArray(parsed.tryIts) && parsed.tryIts.length
      ? parsed.tryIts
      : [...new Set(entries.map((e) => e.tryIt))],
    entries,
  };
}

/** Match vision entries to section roster (or anonymizeMap), detect duplicates/missing students, sort exceptions first. */
export function reconcileVisionEntries(visionDoc, { roster = [], aliases = {}, anonymizeMap = null } = {}) {
  const sectionRoster = roster.filter((s) => !s.section || s.section === visionDoc.section);
  const byUser = new Map(sectionRoster.map((s) => [s.username, s]));

  const resolved = [];
  const seenPairs = new Map();

  for (const entry of visionDoc.entries) {
    let matchStatus = 'unmatched';
    let student = null;
    let matchType = 'none';
    let photoCropPath = null;
    let nameCropPath = null;

    if (anonymizeMap && entry.rawName && anonymizeMap[entry.rawName]) {
      const mapped = anonymizeMap[entry.rawName];
      nameCropPath = mapped.nameCrop || null;
      photoCropPath = mapped.crops?.[String(entry.tryIt)] || mapped.crop || null;
      if (mapped.username && byUser.has(mapped.username)) {
        student = byUser.get(mapped.username);
        matchStatus = 'matched';
        matchType = 'anonymize-map';
      } else if (mapped.realName) {
        const m = matchStudentToRoster(mapped.realName, sectionRoster, aliases);
        student = m.student;
        matchStatus = m.status;
        matchType = `anonymize-${m.matchType}`;
      }
    } else if (entry.rawName) {
      const m = matchStudentToRoster(entry.rawName, sectionRoster, aliases);
      student = m.student;
      matchStatus = m.status;
      matchType = m.matchType;
    }

    const pairKey = student ? `${student.username}::${entry.tryIt}` : null;
    const duplicate = pairKey ? seenPairs.has(pairKey) : false;
    if (pairKey && !duplicate) seenPairs.set(pairKey, entry.entryIndex);

    const flags = [...entry.flags];
    if (duplicate && !flags.includes('duplicate-student')) flags.push('duplicate-student');
    if (matchStatus !== 'matched' && !flags.includes(`name-${matchStatus}`)) flags.push(`name-${matchStatus}`);

    const needsReview = entry.confidence !== 'high' || flags.length > 0 || matchStatus !== 'matched' || duplicate || entry.score == null;

    resolved.push({
      ...entry,
      flags,
      matchStatus,
      matchType,
      username: student?.username || null,
      realName: student?.realName || null,
      duplicate,
      needsReview,
      photoCropPath,
      nameCropPath,
    });
  }

  // Sort exceptions / low-confidence / unmatched first
  resolved.sort((a, b) => Number(b.needsReview) - Number(a.needsReview) || a.entryIndex - b.entryIndex);

  const missingFromBatch = [];
  for (const tryIt of visionDoc.tryIts) {
    for (const student of sectionRoster) {
      if (!seenPairs.has(`${student.username}::${tryIt}`)) {
        missingFromBatch.push({ username: student.username, realName: student.realName, tryIt });
      }
    }
  }

  return {
    schemaVersion: 'a2-tryit-reconciled/v1',
    captureMode: visionDoc.captureMode,
    section: visionDoc.section,
    lesson: visionDoc.lesson,
    quizDate: visionDoc.quizDate,
    tryIts: visionDoc.tryIts,
    entries: resolved,
    missingFromBatch,
    summary: {
      totalEntries: resolved.length,
      needsReviewCount: resolved.filter((e) => e.needsReview).length,
      matchedCount: resolved.filter((e) => e.matchStatus === 'matched').length,
      unmatchedOrAmbiguousCount: resolved.filter((e) => e.matchStatus !== 'matched').length,
      duplicateCount: resolved.filter((e) => e.duplicate).length,
      missingFromBatchCount: missingFromBatch.length,
    },
  };
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Generate standalone local HTML review UI sorted exceptions-first with 1-tap presets & JSON export. */
export function renderReviewHtml(reconciledDoc, { roster = [] } = {}) {
  const sectionRoster = roster.filter((s) => !s.section || s.section === reconciledDoc.section);
  const embeddedData = JSON.stringify({
    section: reconciledDoc.section,
    lesson: reconciledDoc.lesson,
    quizDate: reconciledDoc.quizDate,
    captureMode: reconciledDoc.captureMode,
    tryIts: reconciledDoc.tryIts,
    entries: reconciledDoc.entries,
    missingFromBatch: reconciledDoc.missingFromBatch,
    roster: sectionRoster.map((s) => ({ username: s.username, realName: s.realName })),
  }).replace(/</g, '\\u003c');

  const summary = reconciledDoc.summary;
  const rowsHtml = reconciledDoc.entries.map((entry, idx) => {
    const isImage = /\.(png|jpe?g|webp)$/i.test(entry.photoCropPath || entry.photoRef || '');
    const imgSrc = entry.photoCropPath || (isImage && !/^https?:/.test(entry.photoRef) ? entry.photoRef : null);
    const options = sectionRoster.map((s) => (
      `<option value="${escapeHtml(s.username)}"${s.username === entry.username ? ' selected' : ''}>${escapeHtml(s.realName)}</option>`
    )).join('');
    return `
    <article class="card ${entry.needsReview ? 'review' : 'ok'}" data-idx="${idx}">
      <header>
        <strong>#${idx + 1} · Try It ${escapeHtml(entry.tryIt)}</strong>
        <span class="badge">${escapeHtml(entry.confidence)} confidence</span>
        ${entry.flags.map((f) => `<span class="flag">${escapeHtml(f)}</span>`).join('')}
      </header>
      <div class="meta">
        <div>Handwritten name: <code>${escapeHtml(entry.rawName ?? '—')}</code> (${escapeHtml(entry.matchStatus)})</div>
        <label>Student:
          <select class="student-select" data-idx="${idx}">
            <option value="">-- Unassigned --</option>
            ${options}
          </select>
        </label>
        <div>Photo ref: <code>${escapeHtml(entry.photoRef)}</code></div>
        ${entry.nameCropPath ? `<div><img class="crop-name" src="${escapeHtml(entry.nameCropPath)}" alt="Name crop"></div>` : ''}
        ${imgSrc ? `<div><img class="crop-work" src="${escapeHtml(imgSrc)}" alt="Work crop"></div>` : ''}
      </div>
      <p><strong>AI:</strong> ${escapeHtml(entry.accuracy)} / ${escapeHtml(entry.workDepth)} · ${escapeHtml(entry.rationale)}</p>
      <div class="controls" data-idx="${idx}">
        ${[10, 8, 6, 0].map((val) => `<button type="button" class="preset" data-val="${val}">${val}</button>`).join('')}
        <button type="button" class="missing-btn" data-missing="1">Missing</button>
        <label>Score <input type="number" min="0" max="10" class="score-input" value="${entry.score ?? 0}"></label>
        <label><input type="checkbox" class="missing-check"${entry.missing ? ' checked' : ''}> Missing</label>
      </div>
    </article>`;
  }).join('\n');

  const missingHtml = reconciledDoc.missingFromBatch.map((m, idx) => `
    <label class="missing-row">
      <input type="checkbox" class="batch-missing" data-midx="${idx}" checked>
      ${escapeHtml(m.realName)} (Try It ${escapeHtml(m.tryIt)})
    </label>`).join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Review Try-Its · Period ${escapeHtml(reconciledDoc.section)} · Lesson ${escapeHtml(reconciledDoc.lesson)}</title>
<style>
  body { font: 15px/1.4 system-ui, sans-serif; margin: 20px; background: #f5f4ef; color: #1b1b18; }
  .summary { background: #fff; border: 1px solid #ccc; border-radius: 8px; padding: 12px 16px; margin-bottom: 16px; }
  .card { background: #fff; border: 1px solid #ccc; border-left: 6px solid #2b6cb0; border-radius: 8px; padding: 12px 16px; margin-bottom: 12px; }
  .card.review { border-left-color: #c53030; background: #fffaf5; }
  .card.ok { border-left-color: #2f855a; }
  .badge, .flag { display: inline-block; font-size: 12px; padding: 2px 6px; border-radius: 4px; margin-left: 6px; background: #edf2f7; }
  .flag { background: #fed7d7; color: #822727; }
  .controls { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 8px; }
  button { min-height: 36px; padding: 4px 12px; cursor: pointer; font: inherit; }
  .export-bar { position: sticky; bottom: 0; background: #1b1b18; color: #fff; padding: 12px 16px; border-radius: 8px; display: flex; gap: 12px; align-items: center; }
  .missing-row { display: block; margin: 4px 0; }
  img { max-width: 100%; border: 1px solid #ddd; margin-top: 6px; }
</style>
</head>
<body>
<h1>Try-It Review · Period ${escapeHtml(reconciledDoc.section)} · Lesson ${escapeHtml(reconciledDoc.lesson)}</h1>
<div class="summary">
  <strong>Quiz/Due Date:</strong> ${escapeHtml(reconciledDoc.quizDate)} ·
  <strong>Entries:</strong> ${summary.totalEntries} ·
  <strong>Needs Review:</strong> ${summary.needsReviewCount} ·
  <strong>Unmatched/Ambiguous:</strong> ${summary.unmatchedOrAmbiguousCount} ·
  <strong>Missing From Batch:</strong> ${summary.missingFromBatchCount}
</div>
${rowsHtml}
<section class="summary">
  <h2>Not in Batch (Mark Missing)</h2>
  ${missingHtml || '<p>All section students are accounted for.</p>'}
</section>
<div class="export-bar">
  <button type="button" id="export-btn">Export Approved JSON</button>
  <span id="export-status"></span>
</div>
<script>
(function(){
  var state = ${embeddedData};
  document.querySelectorAll('.card').forEach(function(card){
    var idx = Number(card.getAttribute('data-idx'));
    var entry = state.entries[idx];
    var scoreInput = card.querySelector('.score-input');
    var missingCheck = card.querySelector('.missing-check');
    var sel = card.querySelector('.student-select');
    sel.addEventListener('change', function(){ entry.username = sel.value || null; });
    card.querySelectorAll('.preset').forEach(function(btn){
      btn.addEventListener('click', function(){
        var val = Number(btn.getAttribute('data-val'));
        scoreInput.value = val;
        missingCheck.checked = false;
        entry.score = val;
        entry.missing = false;
      });
    });
    card.querySelector('.missing-btn').addEventListener('click', function(){
      scoreInput.value = 0;
      missingCheck.checked = true;
      entry.score = 0;
      entry.missing = true;
    });
    scoreInput.addEventListener('change', function(){ entry.score = Number(scoreInput.value); });
    missingCheck.addEventListener('change', function(){ entry.missing = missingCheck.checked; });
  });
  document.getElementById('export-btn').addEventListener('click', function(){
    var approved = [];
    state.entries.forEach(function(e){
      if (!e.username) return;
      approved.push({
        username: e.username,
        tryIt: e.tryIt,
        score: e.missing ? 0 : Number(e.score),
        missing: Boolean(e.missing),
        photoRef: e.photoRef,
        rationale: e.rationale,
        misconception: e.misconception
      });
    });
    document.querySelectorAll('.batch-missing').forEach(function(cb){
      if (!cb.checked) return;
      var m = state.missingFromBatch[Number(cb.getAttribute('data-midx'))];
      approved.push({ username: m.username, tryIt: m.tryIt, score: 0, missing: true, photoRef: 'absent-from-batch', rationale: 'Not turned in by quiz day' });
    });
    var payload = {
      schemaVersion: 'a2-tryit-approved/v1',
      section: state.section,
      lesson: state.lesson,
      quizDate: state.quizDate,
      captureMode: state.captureMode,
      entries: approved
    };
    var blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = state.lesson + '-' + state.section + '-approved.json';
    a.click();
    document.getElementById('export-status').textContent = 'Exported ' + approved.length + ' entries.';
  });
})();
</script>
</body>
</html>
`;
}

/** Commit approved Try-It scores into ledger.json (1 column per Try-It @ 10 pts). */
export function commitApprovedTryIts(ledger, approvedDoc, { forceLower = false, nowIso = new Date().toISOString() } = {}) {
  if (!approvedDoc || !['a2-tryit-approved/v1', 'a2-tryit-vision/v1'].includes(approvedDoc.schemaVersion)) {
    throw new Error('Expected a2-tryit-approved/v1 (or reconciled) document');
  }
  const section = normalizeSection(approvedDoc.section);
  const lesson = String(approvedDoc.lesson || '').trim();
  const quizDate = approvedDoc.quizDate || todayNY();
  const captureMode = approvedDoc.captureMode || 'google-photos';

  let next = ledger;
  const counts = { columnsCreated: 0, updated: 0, unchanged: 0, blockedLower: 0, skippedUnmatched: 0 };
  const ensuredCols = new Set();

  for (const entry of approvedDoc.entries || []) {
    if (!entry.username) {
      counts.skippedUnmatched += 1;
      continue;
    }
    const tryItNum = entry.tryIt;
    const columnKey = `TI:${lesson}:${tryItNum}`;
    if (!ensuredCols.has(columnKey)) {
      const colRes = upsertColumn(next, {
        section,
        columnKey,
        title: `${lesson} Try It ${tryItNum}`,
        kind: 'try_it',
        dueDate: quizDate,
        lesson,
        tryIt: tryItNum,
        nowIso,
      });
      next = colRes.ledger;
      if (colRes.created) counts.columnsCreated += 1;
      ensuredCols.add(columnKey);
    }

    const res = setCellScore(next, {
      section,
      columnKey,
      username: entry.username,
      score: entry.missing ? 0 : Number(entry.score),
      missing: Boolean(entry.missing),
      source: 'tryit-vision',
      evidence: [{
        type: captureMode,
        ref: entry.photoRef || 'manual-review',
        rationale: entry.rationale || '',
        misconception: entry.misconception ?? null,
      }],
      forceLower,
      nowIso,
    });
    next = res.ledger;
    if (res.blockedLower) counts.blockedLower += 1;
    else if (res.changed) counts.updated += 1;
    else counts.unchanged += 1;
  }

  return { ledger: next, counts };
}
