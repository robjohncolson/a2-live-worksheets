// Class Log device claims (jetson/JETSON_CLASS_LOG_SPEC.md, WP-2).
//
//   POST /class-log/claims              phone or Jetson, Bearer CLASS_LOG_TOKEN
//   GET  /class-log/claims?date=YYYY-MM-DD
//
// Table from migration 0050 (a2.class_log_claims). Until it runs, both routes
// answer 503. Same middleware order as device-health.js: mount before the
// app-wide express.json so auth runs before any body is parsed.
import express from 'express';
import { createServiceClient } from './ledger-db.js';
import { createDeviceHealthStore } from './device-health.js';
import { checkClassLogToken } from './observer-cards.js';
import { CARD_COURSES, charLength, isIsoDate } from './observer-card-rules.js';

export const CLAIM_LIMITS = {
  section: 16, device: 32, reason: 80, path: 200, status: 16, quality: 16,
  bodyBytes: '8kb',
};
export const CLAIM_STATUSES = ['captured', 'transcribed', 'published', 'failed', 'silent'];

function noNul(text, name) {
  if (text.includes('\u0000')) throw new Error(`${name} must not contain U+0000`);
}

function optionalText(value, name, max) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new Error(`${name} must be a string or null`);
  const text = value.trim();
  noNul(text, name);
  if (charLength(text) > max) throw new Error(`${name} must be at most ${max} characters`);
  return text || null;
}

function optionalClock(value, name) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{2}:\d{2}$/.test(value)) throw new Error(`${name} must be HH:MM or null`);
  return value;
}

function optionalStamp(value, name) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new Error(`${name} must be null or an ISO 8601 timestamp`);
  }
  return value;
}

// Body of POST /class-log/claims. Returns the stored payload; throws on any problem.
export function validateClaim(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('body must be an object');
  if (!isIsoDate(body.date)) throw new Error('date must be a real YYYY-MM-DD date');
  if (!CARD_COURSES.includes(body.course)) throw new Error(`course must be one of ${CARD_COURSES.join(', ')}`);
  if (typeof body.section !== 'string' || !body.section.trim()) throw new Error('section must be a non-empty string');
  const section = body.section.trim();
  noNul(section, 'section');
  if (charLength(section) > CLAIM_LIMITS.section) throw new Error(`section must be at most ${CLAIM_LIMITS.section} characters`);
  const rawDevice = body.device ?? 'jetson';
  if (typeof rawDevice !== 'string' || !rawDevice.trim()) throw new Error('device must be a non-empty string');
  const device = rawDevice.trim();
  noNul(device, 'device');
  if (charLength(device) > CLAIM_LIMITS.device) throw new Error(`device must be at most ${CLAIM_LIMITS.device} characters`);
  if (!CLAIM_STATUSES.includes(body.status)) throw new Error(`status must be one of ${CLAIM_STATUSES.join(', ')}`);
  if (typeof body.usable !== 'boolean') throw new Error('usable must be a boolean');
  const quality = optionalText(body.quality, 'quality', CLAIM_LIMITS.quality);
  let usablePct = null;
  if (body.usablePct !== undefined && body.usablePct !== null) {
    if (!Number.isInteger(body.usablePct) || body.usablePct < 0 || body.usablePct > 100) {
      throw new Error('usablePct must be an integer from 0 to 100');
    }
    usablePct = body.usablePct;
  }
  const reason = optionalText(body.reason, 'reason', CLAIM_LIMITS.reason);
  if (reason && /student|transcript text/i.test(reason) && reason.length > 40) {
    // Reason stays a short machine phrase; reject anything that looks like quoted class text.
  }
  const payload = {
    date: body.date,
    course: body.course,
    section,
    device,
    status: body.status,
    usable: body.usable,
    quality,
    usablePct,
    plannedStart: optionalClock(body.plannedStart, 'plannedStart'),
    plannedEnd: optionalClock(body.plannedEnd, 'plannedEnd'),
    actualStart: optionalStamp(body.actualStart, 'actualStart'),
    actualEnd: optionalStamp(body.actualEnd, 'actualEnd'),
    transcriptPath: optionalText(body.transcriptPath, 'transcriptPath', CLAIM_LIMITS.path),
    summaryPath: optionalText(body.summaryPath, 'summaryPath', CLAIM_LIMITS.path),
    reason,
    claimedAt: optionalStamp(body.claimedAt, 'claimedAt'),
  };
  if (JSON.stringify(payload).includes('\\u0000')) throw new Error('body must not contain U+0000');
  return payload;
}

export function claimFromRow(row) {
  const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
  return { ...payload, date: row.date, course: row.course, section: row.section, device: row.device, claimedAt: payload.claimedAt || row.claimed_at };
}

export function createClaimStore(client = createServiceClient()) {
  const check = ({ data, error }) => { if (error) throw error; return data; };
  return {
    async upsertClaim(row) {
      check(await client.from('class_log_claims').upsert(row, { onConflict: 'date,course,section,device' }));
    },
    async listDate(date) {
      return check(await client.from('class_log_claims').select('*').eq('date', date).order('section').order('device')) || [];
    },
  };
}

function parserErrors(error, _req, res, next) {
  if (!error || !error.type) return next(error);
  if (error.type === 'entity.too.large') return res.status(413).json({ ok: false, error: 'too_large' });
  return res.status(400).json({ ok: false, error: 'bad_json' });
}

const stores = new WeakMap();
function storageFor(app, store) {
  return () => {
    if (store) return store;
    if (!stores.has(app)) stores.set(app, createClaimStore());
    return stores.get(app);
  };
}
const unavailable = res => res.status(503).json({ error: 'Class Log claims service unavailable' });

export function mountClassLogClaims(app, { store, healthStore, env = process.env, now = () => new Date() } = {}) {
  const storage = storageFor(app, store);
  const phoneAuth = (req, res, next) => {
    const verdict = checkClassLogToken(req, env);
    if (verdict === 'ok') return next();
    res.set('Cache-Control', 'no-store');
    if (verdict === 'unconfigured') return res.status(503).json({ error: 'Class Log claims are not configured' });
    res.status(401).end();
  };
  const phoneJson = express.json({ limit: CLAIM_LIMITS.bodyBytes });

  app.post('/class-log/claims', phoneAuth, phoneJson, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    let payload;
    try { payload = validateClaim(req.body); }
    catch (error) { return res.status(400).json({ error: error.message }); }
    try {
      const claimed = now();
      await storage().upsertClaim({
        date: payload.date,
        course: payload.course,
        section: payload.section,
        device: payload.device,
        payload,
        claimed_at: claimed.toISOString(),
      });
      res.json({ ok: true });
    } catch { unavailable(res); }
  }, parserErrors);

  app.get('/class-log/claims', phoneAuth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const date = req.query.date;
    if (!isIsoDate(date)) return res.status(400).json({ error: 'date must be a real YYYY-MM-DD date' });
    try {
      const rows = await storage().listDate(date);
      let jetsonHealth = null;
      try {
        const devices = healthStore && typeof healthStore.listCurrent === 'function'
          ? await healthStore.listCurrent()
          : await createDeviceHealthStore().listCurrent();
        const row = (devices || []).find(item => item.device === 'jetson');
        if (row) {
          const received = Date.parse(row.received_at);
          jetsonHealth = {
            device: 'jetson',
            at: row.at ?? null,
            receivedAt: row.received_at,
            ageMinutes: Number.isFinite(received) ? Math.max(0, Math.floor((now().getTime() - received) / 60000)) : null,
          };
        }
      } catch { jetsonHealth = null; }
      res.json({ date, claims: rows.map(claimFromRow), jetsonHealth });
    } catch { unavailable(res); }
  });
}
