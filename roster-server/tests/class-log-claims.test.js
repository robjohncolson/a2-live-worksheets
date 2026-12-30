import { beforeAll, afterAll, beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import express from 'express';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { mountClassLogClaims, createClaimStore, validateClaim } from '../class-log-claims.js';

function fakeSupabase(pg) {
  return { from(table) {
    const where = []; const params = []; const orders = [];
    let op = 'select', payload = null, conflict = null;
    const builder = {
      select() { return builder; },
      order(col) { orders.push(col); return builder; },
      eq(col, value) { params.push(value); where.push(`${col} = $${params.length}`); return builder; },
      upsert(row, options) { op = 'upsert'; payload = row; conflict = options.onConflict; return builder; },
      async run() {
        try {
          const clause = where.length ? ` where ${where.join(' and ')}` : '';
          if (op === 'select') {
            return { data: (await pg.query(`select * from ${table}${clause}` + (orders.length ? ` order by ${orders.join(', ')}` : ''), params)).rows, error: null };
          }
          const keys = Object.keys(payload);
          const values = keys.map(key => (payload[key] && typeof payload[key] === 'object' ? JSON.stringify(payload[key]) : payload[key]));
          let sql = `insert into ${table} (${keys.join(', ')}) values (${keys.map((_, i) => '$' + (i + 1)).join(', ')})`;
          if (op === 'upsert') sql += ` on conflict (${conflict}) do update set ${keys.map(key => `${key} = excluded.${key}`).join(', ')}`;
          await pg.query(sql, values);
          return { data: null, error: null };
        } catch (error) { return { data: null, error: { code: error.code, message: error.message } }; }
      },
      then(resolve, reject) { return builder.run().then(resolve, reject); },
    };
    return builder;
  } };
}

const TOKEN = 'class-log-test-token-0123456789abcdef';
const auth = { Authorization: 'Bearer ' + TOKEN };
const MIGRATION = readFileSync(new URL('../migrations/0050_class_log_claims.sql', import.meta.url), 'utf8');
let pg, server, base, clock, store;

async function listen(app) {
  const listener = await new Promise(resolve => { const l = app.listen(0, '127.0.0.1', () => resolve(l)); });
  return { listener, url: 'http://127.0.0.1:' + listener.address().port };
}
async function close(listener) { listener.closeAllConnections(); await new Promise(resolve => listener.close(resolve)); }

const claim = (over = {}) => ({
  date: '2027-01-04', course: 'algebra2', section: 'C', device: 'jetson', status: 'published',
  usable: true, quality: 'good', usablePct: 86, plannedStart: '09:55', plannedEnd: '10:55',
  actualStart: '2027-01-04T09:55:04-05:00', actualEnd: '2027-01-04T10:55:01-05:00',
  transcriptPath: 'transcripts/algebra2/2027-01-04/C.md', summaryPath: 'summaries/algebra2/2027-01-04/C.md',
  reason: null, claimedAt: '2027-01-04T10:57:12-05:00', ...over,
});

async function postRaw(text, headers = auth, url = base) {
  const response = await fetch(url + '/class-log/claims', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: text });
  const body = await response.text();
  return { status: response.status, text: body, body: body ? JSON.parse(body) : null };
}
const post = (body, headers, url) => postRaw(JSON.stringify(body), headers, url);
async function list(date = '2027-01-04', headers = auth) {
  const response = await fetch(base + '/class-log/claims?date=' + date, { headers });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

beforeAll(async () => {
  pg = new PGlite({ parsers: { 1184: x => x } });
  await pg.exec('create role anon; create role authenticated; create role service_role; create schema a2;');
  await pg.exec(MIGRATION);
  await pg.exec(MIGRATION);
  await pg.exec('set search_path to a2; set timezone to UTC');
});
afterAll(async () => { await pg.close(); });
beforeEach(async () => {
  await pg.exec('truncate a2.class_log_claims');
  clock = new Date('2027-01-04T16:00:00.000Z');
  store = createClaimStore(fakeSupabase(pg));
  const app = express();
  mountClassLogClaims(app, { store, env: { CLASS_LOG_TOKEN: TOKEN }, now: () => clock, healthStore: { listCurrent: async () => [] } });
  ({ listener: server, url: base } = await listen(app));
});
afterEach(async () => { await close(server); vi.unstubAllEnvs(); });

describe('validateClaim', () => {
  it('accepts the spec body and rejects a bad status', () => {
    expect(validateClaim(claim()).usable).toBe(true);
    expect(() => validateClaim(claim({ status: 'done' }))).toThrow(/status/);
    expect(() => validateClaim(claim({ usable: 'yes' }))).toThrow(/usable/);
  });
});

describe('auth', () => {
  it('503 when CLASS_LOG_TOKEN is not configured, before parsing', async () => {
    const app = express();
    mountClassLogClaims(app, { store, env: {} });
    const other = await listen(app);
    try {
      expect((await post(claim(), auth, other.url)).status).toBe(503);
      expect((await postRaw('{not json', {}, other.url)).status).toBe(503);
    } finally { await close(other.listener); }
  });
  it('401 with no body without a valid token', async () => {
    expect((await post(claim(), {})).status).toBe(401);
    expect((await postRaw('{not json', { Authorization: 'Bearer wrong' })).status).toBe(401);
  });
});

describe('POST and GET /class-log/claims', () => {
  it('upserts one claim per device and lists the date', async () => {
    expect(await post(claim())).toMatchObject({ status: 200, body: { ok: true } });
    expect((await post(claim({ usable: false, status: 'silent', reason: 'mic silent' }))).status).toBe(200);
    expect((await post(claim({ device: 's24', status: 'published' }))).status).toBe(200);
    const listed = await list();
    expect(listed.status).toBe(200);
    expect(listed.body.claims).toHaveLength(2);
    const jetson = listed.body.claims.find(row => row.device === 'jetson');
    expect(jetson.usable).toBe(false);
    expect(jetson.reason).toBe('mic silent');
    expect(listed.body.jetsonHealth).toBe(null);
  });
  it('400 for a bad date or body', async () => {
    expect((await list('2027-02-30')).status).toBe(400);
    expect((await post(claim({ date: 'Monday' }))).status).toBe(400);
  });
  it('503 when the table is missing', async () => {
    const app = express();
    const broken = { upsertClaim: async () => { throw new Error('missing'); }, listDate: async () => { throw new Error('missing'); } };
    mountClassLogClaims(app, { store: broken, env: { CLASS_LOG_TOKEN: TOKEN }, healthStore: { listCurrent: async () => [] } });
    const other = await listen(app);
    try {
      expect((await post(claim(), auth, other.url)).status).toBe(503);
    } finally { await close(other.listener); }
  });
});
