export const PREFERENCES_SCHEMA_VERSION = 'a2-preferences/v1';

export const BASE_KIND_RULES = {
  ixl_engagement: { category: 'Engagement', maxPoints: 100, smartScoreCutoff: 60, allowExtraCredit: true },
  ixl_assignment: { category: 'Assignments', maxPoints: 10, smartScoreCutoff: 70, allowExtraCredit: false },
  try_it: { category: 'Assignments', maxPoints: 10, allowExtraCredit: false },
  quiz: { category: 'Assessments', maxPoints: 20, allowExtraCredit: false },
  topic_assessment: { category: 'Assessments', maxPoints: 100, allowExtraCredit: false },
};

/** Create an empty preference store for the Algebra 2 gradebook ledger. */
export function createEmptyPreferences() {
  return {
    schemaVersion: PREFERENCES_SCHEMA_VERSION,
    minObservations: 2,
    byKind: {},
    bySection: {},
    rules: [],
    observations: [],
  };
}

/** Normalize raw or legacy preference data into a safe v1 structure. */
export function normalizePreferences(raw) {
  const base = createEmptyPreferences();
  if (!raw || typeof raw !== 'object') return base;
  return {
    schemaVersion: PREFERENCES_SCHEMA_VERSION,
    minObservations: Number.isFinite(Number(raw.minObservations)) && Number(raw.minObservations) >= 1
      ? Number(raw.minObservations)
      : base.minObservations,
    byKind: raw.byKind && typeof raw.byKind === 'object' ? structuredClone(raw.byKind) : {},
    bySection: raw.bySection && typeof raw.bySection === 'object' ? structuredClone(raw.bySection) : {},
    rules: Array.isArray(raw.rules) ? structuredClone(raw.rules) : [],
    observations: Array.isArray(raw.observations) ? structuredClone(raw.observations) : [],
  };
}

/**
 * Resolve effective grading rules for a column kind (and optional section) by
 * overlaying active learned preferences on top of the built-in defaults.
 */
export function getEffectiveKindRules(ledger, kind, section = null, baseRules = BASE_KIND_RULES) {
  const def = baseRules[kind] || { category: 'Assignments', maxPoints: 10, allowExtraCredit: false };
  const merged = {
    category: def.category,
    maxPoints: def.maxPoints,
    smartScoreCutoff: def.smartScoreCutoff ?? null,
    allowExtraCredit: Boolean(def.allowExtraCredit),
    nonStarterPolicy: 'missing_zero',
    jamScoring: kind === 'ixl_engagement' ? 'plus_correct' : null,
    titleStyle: null,
    scoreFloor: null,
  };

  const prefs = normalizePreferences(ledger?.preferences);
  const kindPatch = prefs.byKind?.[kind];
  if (kindPatch && typeof kindPatch === 'object') {
    Object.assign(merged, kindPatch);
  }
  const secPatch = section ? prefs.bySection?.[section]?.[kind] : null;
  if (secPatch && typeof secPatch === 'object') {
    Object.assign(merged, secPatch);
  }

  if (merged.jamScoring === 'flat_100') {
    merged.allowExtraCredit = false;
  } else if (merged.jamScoring === 'plus_correct') {
    merged.allowExtraCredit = true;
  }

  return merged;
}

/** Infer an A2 ledger column kind from a Schoology column's title, category, and points. */
export function inferColumnKind(scol = {}) {
  const title = String(scol.title || '');
  const category = String(scol.category || '');
  const points = scol.points != null && scol.points !== '' ? Number(scol.points) : null;

  if (/\b(ixl|web\s*jam|group\s*jam)\b/i.test(title)) {
    if (category === 'Assignments' || points === 10) return 'ixl_assignment';
    return 'ixl_engagement';
  }
  if (/try\s*it/i.test(title)) return 'try_it';
  if (category === 'Assessments' || /\b(quiz|assessment|test)\b/i.test(title)) {
    if ((points != null && Number.isFinite(points) && points >= 50) || /\b(topic|unit|test)\b/i.test(title)) {
      return 'topic_assessment';
    }
    return 'quiz';
  }
  if (category === 'Engagement') return 'ixl_engagement';
  return 'try_it';
}

/** Detect preferred IXL title formatting from a teacher-edited Schoology column title. */
export function detectTitleStyle(title, { kind, ixlCodes = [] } = {}) {
  if (kind !== 'ixl_engagement' && kind !== 'ixl_assignment') return null;
  const raw = String(title || '').trim();
  if (!raw) return null;

  const prefixes = ['IXL Group Jam', 'Web Jam', 'Group Jam', 'IXL'];
  const prefix = prefixes.find((p) => raw.toLowerCase().startsWith(p.toLowerCase())) || null;
  if (!prefix) return null;

  const codes = (Array.isArray(ixlCodes) ? ixlCodes : []).map((c) => String(c || '').trim().toUpperCase()).filter(Boolean);
  const afterPrefix = raw.slice(prefix.length).trim();
  const hasListedCode = codes.some((c) => new RegExp(`\\b${c}\\b`, 'i').test(raw));
  const hasPatternCode = /\b(?=[A-Z0-9]{3}\b)(?=.*[A-Z])(?=.*[0-9])[A-Z0-9]{3}\b/.test(afterPrefix)
    || /^[A-Z]{3}\b/.test(afterPrefix);
  const includeCode = hasListedCode || hasPatternCode;

  const colonIdx = raw.indexOf(':');
  const afterColon = colonIdx >= 0 ? raw.slice(colonIdx + 1).replace(/\([^)]*\)/g, '').trim() : '';
  const includeSkillName = afterColon.length >= 3;

  let dateStyle = 'none';
  if (/\(\d{1,2}\/\d{1,2}\)/.test(raw)) dateStyle = 'MM/DD';
  else if (/\d{4}-\d{2}-\d{2}/.test(raw)) dateStyle = 'YYYY-MM-DD';

  return { prefix, includeCode, includeSkillName, dateStyle };
}

/** Format an IXL column title honoring any active titleStyle preference. */
export function formatIxlTitle({ code, skillName = '', date = '', mode = 'engagement', titleStyle = null }) {
  const upperCode = String(code || '').trim().toUpperCase();
  const mmdd = /^\d{4}-(\d{2})-(\d{2})$/.exec(date || '');
  const shortDate = mmdd ? `${mmdd[1]}/${mmdd[2]}` : (date || '');

  if (!titleStyle) {
    const prefix = mode === 'group-jam' ? 'IXL Group Jam' : 'IXL';
    const base = skillName ? `${prefix} ${upperCode}: ${skillName}` : `${prefix} ${upperCode}`;
    return shortDate ? `${base} (${shortDate})` : base;
  }

  const parts = [titleStyle.prefix || (mode === 'group-jam' ? 'IXL Group Jam' : 'IXL')];
  if (titleStyle.includeCode !== false && upperCode) {
    parts.push(upperCode);
  }
  let head = parts.join(' ');
  if (titleStyle.includeSkillName !== false && skillName) {
    head = `${head}: ${skillName}`;
  }
  if (titleStyle.dateStyle === 'MM/DD' && shortDate) {
    return `${head} (${shortDate})`;
  }
  if (titleStyle.dateStyle === 'YYYY-MM-DD' && date) {
    return `${head} (${date})`;
  }
  return head;
}

/**
 * Extract privacy-safe preference signals from detected Schoology column and cell
 * overrides made by the teacher after a previous sync.
 */
export function extractPreferenceSignals({ columnOverrides = [], teacherOverrides = [] } = {}) {
  const signals = [];

  for (const ov of columnOverrides) {
    if (!ov || !ov.kind) continue;
    const isIxlPromotion = ov.kind === 'ixl_engagement'
      && ov.schoologyCategory === 'Assignments'
      && Number(ov.schoologyPoints) === 10;

    if (!isIxlPromotion) {
      if (ov.schoologyCategory && ov.schoologyCategory !== ov.prevCategory) {
        signals.push({
          kind: ov.kind,
          section: null,
          key: 'category',
          value: ov.schoologyCategory,
          example: ov.columnKey,
        });
      }
      if (ov.schoologyPoints != null && Number.isFinite(Number(ov.schoologyPoints))
        && Number(ov.schoologyPoints) !== Number(ov.prevMaxPoints)) {
        signals.push({
          kind: ov.kind,
          section: null,
          key: 'maxPoints',
          value: Number(ov.schoologyPoints),
          example: ov.columnKey,
        });
      }
    }

    if (ov.schoologyTitle && ov.schoologyTitle !== ov.prevTitle) {
      const style = detectTitleStyle(ov.schoologyTitle, { kind: ov.kind, ixlCodes: ov.ixlCodes });
      if (style) {
        signals.push({
          kind: ov.kind,
          section: null,
          key: 'titleStyle',
          value: style,
          example: ov.columnKey,
        });
      }
    }
  }

  for (const ov of teacherOverrides) {
    if (!ov || !ov.kind) continue;
    if (ov.subKind === 'teacher_cleared_missing') {
      signals.push({
        kind: ov.kind,
        section: null,
        key: 'nonStarterPolicy',
        value: 'blank',
        example: ov.columnKey,
      });
    } else if (ov.subKind === 'teacher_marked_missing') {
      signals.push({
        kind: ov.kind,
        section: null,
        key: 'nonStarterPolicy',
        value: 'missing_zero',
        example: ov.columnKey,
      });
    }

    const colMax = Number(ov.colMaxPoints || 100);
    if (ov.kind === 'ixl_engagement' && !ov.liveMissing && !ov.liveBlank && ov.syncedScore != null) {
      const synced = Number(ov.syncedScore);
      const live = Number(ov.liveScore);
      if (synced > colMax && Math.abs(live - colMax) < 1e-6) {
        signals.push({
          kind: 'ixl_engagement',
          section: null,
          key: 'jamScoring',
          value: 'flat_100',
          example: ov.columnKey,
        });
      } else if (Math.abs(synced - colMax) < 1e-6 && live > colMax && live <= colMax + 20) {
        signals.push({
          kind: 'ixl_engagement',
          section: null,
          key: 'jamScoring',
          value: 'plus_correct',
          example: ov.columnKey,
        });
      }
    }

    if ((ov.syncedMissing || Number(ov.syncedScore) === 0) && !ov.liveMissing && !ov.liveBlank) {
      const live = Number(ov.liveScore);
      if (Number.isFinite(live) && live >= 40 && live <= 70 && live < colMax) {
        signals.push({
          kind: ov.kind,
          section: null,
          key: 'scoreFloor',
          value: live,
          example: ov.columnKey,
          requireExplicitApprove: true,
        });
      }
    }
  }

  return signals;
}

function stableValueKey(value) {
  if (value !== null && typeof value === 'object') {
    const ordered = {};
    for (const k of Object.keys(value).sort()) ordered[k] = value[k];
    return JSON.stringify(ordered);
  }
  return String(value);
}

function buildRuleId(section, kind, key, value) {
  return `${section || '*'}:${kind}:${key}:${stableValueKey(value)}`;
}

function rebuildEffectiveMaps(prefs) {
  const byKind = {};
  const bySection = {};
  for (const rule of prefs.rules || []) {
    if (rule.status !== 'active') continue;
    if (rule.section) {
      bySection[rule.section] = bySection[rule.section] || {};
      bySection[rule.section][rule.kind] = bySection[rule.section][rule.kind] || {};
      bySection[rule.section][rule.kind][rule.key] = structuredClone(rule.value);
    } else {
      byKind[rule.kind] = byKind[rule.kind] || {};
      byKind[rule.kind][rule.key] = structuredClone(rule.value);
    }
  }
  return { ...prefs, byKind, bySection };
}

function supersedeConflictingActiveRules(rules, activeRule) {
  for (const r of rules) {
    if (r.id === activeRule.id) continue;
    if (r.status === 'active'
      && (r.section || null) === (activeRule.section || null)
      && r.kind === activeRule.kind
      && r.key === activeRule.key) {
      r.status = 'superseded';
    }
  }
}

/**
 * Record privacy-safe preference signals, promote patterns meeting threshold
 * (unless rejected or explicit-approval-only), and rebuild effective rule maps.
 */
export function applyPreferenceSignals(preferences, signals = [], { nowIso = new Date().toISOString(), autoActivate = false } = {}) {
  const prefs = normalizePreferences(preferences);
  const minObs = prefs.minObservations;
  const newlyActivated = [];
  const updatedSuggestions = [];
  const seenSigIds = new Set();

  for (const sig of signals || []) {
    if (!sig || !sig.kind || !sig.key) continue;
    const section = sig.section || null;
    const id = buildRuleId(section, sig.kind, sig.key, sig.value);

    let rule = prefs.rules.find((r) => r.id === id);
    if (!rule) {
      rule = {
        id,
        section,
        kind: sig.kind,
        key: sig.key,
        value: structuredClone(sig.value),
        status: 'suggested',
        observedCount: 0,
        examples: [],
        requireExplicitApprove: Boolean(sig.requireExplicitApprove),
        firstObservedAt: nowIso,
        lastObservedAt: nowIso,
        activatedAt: null,
      };
      prefs.rules.push(rule);
    }

    rule.observedCount += 1;
    rule.lastObservedAt = nowIso;
    if (sig.requireExplicitApprove) rule.requireExplicitApprove = true;
    if (sig.example && !rule.examples.includes(sig.example) && rule.examples.length < 10) {
      rule.examples.push(sig.example);
    }

    const canAutoActivate = rule.status !== 'rejected'
      && !rule.requireExplicitApprove
      && (autoActivate || rule.observedCount >= minObs);

    if (canAutoActivate && rule.status !== 'active') {
      rule.status = 'active';
      rule.activatedAt = nowIso;
      supersedeConflictingActiveRules(prefs.rules, rule);
      newlyActivated.push(structuredClone(rule));
    } else if (!seenSigIds.has(id) && rule.status === 'suggested') {
      updatedSuggestions.push(structuredClone(rule));
    }
    seenSigIds.add(id);

    prefs.observations.push({
      at: nowIso,
      ruleId: id,
      kind: sig.kind,
      key: sig.key,
      example: sig.example || null,
    });
  }

  if (prefs.observations.length > 200) {
    prefs.observations = prefs.observations.slice(-200);
  }

  return {
    preferences: rebuildEffectiveMaps(prefs),
    newlyActivated,
    updatedSuggestions,
  };
}

/** Explicitly approve ('active') or reject ('rejected') a learned rule by ID. */
export function setPreferenceRuleStatus(preferences, ruleId, status, { nowIso = new Date().toISOString() } = {}) {
  if (status !== 'active' && status !== 'rejected') {
    throw new Error(`Invalid preference status "${status}"; expected active or rejected`);
  }
  const prefs = normalizePreferences(preferences);
  const rule = prefs.rules.find((r) => r.id === ruleId);
  if (!rule) {
    throw new Error(`Preference rule "${ruleId}" not found`);
  }
  rule.status = status;
  rule.lastObservedAt = nowIso;
  if (status === 'active') {
    rule.activatedAt = nowIso;
    supersedeConflictingActiveRules(prefs.rules, rule);
  }
  return rebuildEffectiveMaps(prefs);
}

/** Set an explicit active preference rule directly. */
export function setExplicitPreference(preferences, { kind, section = null, key, value, nowIso = new Date().toISOString() }) {
  if (!kind || !key) throw new Error('kind and key are required');
  const prefs = normalizePreferences(preferences);
  const id = buildRuleId(section, kind, key, value);
  let rule = prefs.rules.find((r) => r.id === id);
  if (!rule) {
    rule = {
      id,
      section: section || null,
      kind,
      key,
      value: structuredClone(value),
      status: 'active',
      observedCount: 1,
      examples: ['manual-set'],
      requireExplicitApprove: false,
      firstObservedAt: nowIso,
      lastObservedAt: nowIso,
      activatedAt: nowIso,
    };
    prefs.rules.push(rule);
  } else {
    rule.status = 'active';
    rule.value = structuredClone(value);
    rule.lastObservedAt = nowIso;
    rule.activatedAt = nowIso;
  }
  supersedeConflictingActiveRules(prefs.rules, rule);
  return rebuildEffectiveMaps(prefs);
}
