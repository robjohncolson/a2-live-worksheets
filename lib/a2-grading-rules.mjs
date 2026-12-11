import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');

/** Load data/grading-rules.json (Robert's decided rules). */
export function loadGradingRules(root = ROOT) {
  const path = join(root, 'data', 'grading-rules.json');
  if (!existsSync(path)) {
    throw new Error(`grading-rules.json not found: ${path}`);
  }
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function gradingRuleParams(rulesDoc, ruleId) {
  const rule = (rulesDoc?.rules || []).find((r) => r.id === ruleId);
  if (!rule) throw new Error(`no rule ${ruleId} in grading rules`);
  return rule.params || {};
}

/** Fraction of maxPoints awarded for a missed Group Jam later made up at the SmartScore threshold. */
export function groupJamMakeupFraction(rulesDoc = loadGradingRules()) {
  const makeup = gradingRuleParams(rulesDoc, 'group-jam').makeup || {};
  if (makeup.fraction != null && Number.isFinite(Number(makeup.fraction))) {
    return Number(makeup.fraction);
  }
  if (makeup.credit === 'full') return 1;
  throw new Error('group-jam makeup needs params.makeup.fraction or credit="full"');
}

export function groupJamMakeupPoints(maxPoints, rulesDoc = loadGradingRules()) {
  const mp = maxPoints == null || maxPoints === ''
    ? Number(gradingRuleParams(rulesDoc, 'group-jam').maxPoints)
    : Number(maxPoints);
  return Math.round(groupJamMakeupFraction(rulesDoc) * mp);
}

export function groupJamMakeupLabel(maxPoints, rulesDoc = loadGradingRules()) {
  const mp = maxPoints == null || maxPoints === ''
    ? Number(gradingRuleParams(rulesDoc, 'group-jam').maxPoints)
    : Number(maxPoints);
  return `${groupJamMakeupPoints(mp, rulesDoc)}/${mp}`;
}
