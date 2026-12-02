import {
  SECTIONS,
  normalizeSection,
  todayNY,
} from './a2-gradebook-store.mjs';

/** Add integer days to an ISO YYYY-MM-DD date string (pure calendar math). */
export function addDays(isoDate, days) {
  const [y, m, d] = String(isoDate).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + Number(days)));
  return dt.toISOString().slice(0, 10);
}

function dayOfWeekUTC(isoDate) {
  const [y, m, d] = String(isoDate).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** Return the first meeting date strictly after `isoDate` for section C, D, or G. */
export function nextMeetingDate(section, isoDate) {
  const sec = normalizeSection(section);
  const days = new Set(SECTIONS[sec].meetingDays);
  for (let offset = 1; offset <= 14; offset++) {
    const candidate = addDays(isoDate, offset);
    if (days.has(dayOfWeekUTC(candidate))) return candidate;
  }
  throw new Error(`Could not find next meeting date for section ${sec} after ${isoDate}`);
}

/** Return YYYY-MM-DD when a Missing cell becomes eligible for a Schoology nudge. */
export function nudgeEligibleDate(column, section) {
  const sec = normalizeSection(section);
  const due = column?.dueDate;
  if (!due) return null;
  if (column.kind === 'ixl_engagement') {
    return nextMeetingDate(sec, due);
  }
  return addDays(due, 7);
}

function daysBetween(olderIso, newerIso) {
  const a = Date.parse(`${olderIso}T00:00:00Z`);
  const b = Date.parse(`${newerIso}T00:00:00Z`);
  return Math.floor((b - a) / 86400000);
}

function formatConsolidatedMessage(section, student, items) {
  const firstName = String(student?.realName || student?.username || 'there').split(/\s+/)[0];
  const ixlItems = items.filter((i) => i.kind === 'ixl_engagement' || i.kind === 'ixl_assignment');
  const tryItItems = items.filter((i) => i.kind === 'try_it');
  const assessItems = items.filter((i) => i.kind === 'quiz' || i.kind === 'topic_assessment');

  const lines = [`Hi ${firstName},`, '', 'Quick check-in on missing Algebra 2 work in Schoology:', ''];

  if (ixlItems.length) {
    lines.push('IXL Practice:');
    for (const item of ixlItems) {
      const target = item.kind === 'ixl_assignment' ? 70 : 60;
      const pts = item.maxPoints || (item.kind === 'ixl_assignment' ? 10 : 100);
      const outOf = `${pts}/${pts}`;
      const codes = item.ixlCodes || [];
      const codePart = codes.length ? codes.join(', ') : item.title;
      const urls = codes
        .map((c) => item.ixlUrls?.[c] || `https://www.ixl.com/search?q=${encodeURIComponent(c)}`)
        .join(' , ');
      const linkPart = urls ? ` Link: ${urls}` : '';
      lines.push(`- ${item.title} (IXL ${codePart}, due ${item.dueDate}): reach SmartScore ${target} and reply with a screenshot so I can verify on IXL and update to ${outOf}.${linkPart}`);
    }
    lines.push('');
  }

  if (tryItItems.length) {
    lines.push('Packet Try-Its:');
    for (const item of tryItItems) {
      lines.push(`- ${item.title} (due ${item.dueDate}): show full work in your packet and turn it in anytime to replace the Missing (0).`);
    }
    lines.push('');
  }

  if (assessItems.length) {
    lines.push('Assessments:');
    for (const item of assessItems) {
      const codes = item.ixlCodes || [];
      const codePart = codes.length ? ` using IXL ${codes.join(', ')}` : '';
      const urls = codes
        .map((c) => item.ixlUrls?.[c] || `https://www.ixl.com/search?q=${encodeURIComponent(c)}`)
        .join(' , ');
      const linkPart = urls ? ` Link: ${urls}` : '';
      lines.push(`- ${item.title} (due ${item.dueDate}): make up${codePart} and reply with a screenshot for verification.${linkPart}`);
    }
    lines.push('');
  }

  lines.push('Reply here if you need help or already finished any of these!');
  return {
    subject: `Algebra 2 (Period ${section}) — Missing Work Check-In`,
    body: lines.join('\n').trim(),
  };
}

/**
 * Group eligible Missing items per student into consolidated Schoology nudge drafts,
 * suppressing repeat nudges within `suppressionDays`.
 */
export function buildNudgeQueue(
  ledger,
  { section, today = todayNY(), roster = [], suppressionDays = 7, uidMap = {} }
) {
  const sec = normalizeSection(section);
  const byUser = new Map(roster.map((s) => [s.username, s]));

  const lastNudgeByUser = new Map();
  for (const n of ledger.nudges || []) {
    if (n.section !== sec || !n.username || !n.sentAt) continue;
    const sentDate = String(n.sentAt).slice(0, 10);
    const prev = lastNudgeByUser.get(n.username);
    if (!prev || sentDate > prev) lastNudgeByUser.set(n.username, sentDate);
  }

  const eligibleByUser = new Map();
  let notYetDueCount = 0;

  for (const cell of Object.values(ledger.cells || {})) {
    if (cell.section !== sec || !cell.missing || cell.cleared) continue;
    const col = ledger.columns?.[`${sec}/${cell.columnKey}`];
    if (!col) continue;
    const eligibleOn = nudgeEligibleDate(col, sec);
    if (!eligibleOn || eligibleOn > today) {
      notYetDueCount += 1;
      continue;
    }
    const list = eligibleByUser.get(cell.username) || [];
    list.push({
      columnKey: col.columnKey,
      title: col.title,
      kind: col.kind,
      maxPoints: col.maxPoints,
      dueDate: col.dueDate,
      eligibleOn,
      ixlCodes: col.ixlCodes || [],
      ixlUrls: col.ixlUrls || {},
    });
    eligibleByUser.set(cell.username, list);
  }

  const drafts = [];
  const suppressed = [];

  for (const [username, items] of eligibleByUser.entries()) {
    items.sort((a, b) => (a.dueDate || '').localeCompare(b.dueDate || '') || a.columnKey.localeCompare(b.columnKey));
    const lastSent = lastNudgeByUser.get(username);
    if (lastSent && daysBetween(lastSent, today) < suppressionDays) {
      suppressed.push({ username, lastSent, itemCount: items.length });
      continue;
    }
    const student = byUser.get(username) || { username, realName: username };
    const { subject, body } = formatConsolidatedMessage(sec, student, items);
    drafts.push({
      section: sec,
      courseId: SECTIONS[sec].courseId,
      username,
      schoologyUid: uidMap[username] || student.schoologyUid || null,
      realName: student.realName,
      subject,
      body,
      items,
    });
  }

  drafts.sort((a, b) => a.username.localeCompare(b.username));
  return {
    schemaVersion: 'a2-nudge-queue/v1',
    section: sec,
    today,
    suppressionDays,
    drafts,
    suppressed,
    counts: {
      draftStudents: drafts.length,
      suppressedStudents: suppressed.length,
      eligibleItems: drafts.reduce((sum, d) => sum + d.items.length, 0),
      notYetDueCells: notYetDueCount,
    },
  };
}

/** Append sent nudge audit records to ledger.nudges (immutable return). */
export function recordSentNudges(ledger, sentList = [], { nowIso = new Date().toISOString() } = {}) {
  const appended = (sentList || []).map((entry, idx) => ({
    id: entry.id || `${nowIso}-${entry.section}-${entry.username}-${idx}`,
    section: normalizeSection(entry.section),
    username: entry.username,
    sentAt: entry.sentAt || nowIso,
    columnKeys: entry.columnKeys || (entry.items || []).map((i) => i.columnKey),
    subject: entry.subject || '',
  }));
  return {
    ...ledger,
    updatedAt: nowIso,
    nudges: [...(ledger.nudges || []), ...appended],
  };
}
