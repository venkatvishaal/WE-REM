// Self-check for the Phase 0 spike: outcome rules, report math, operator-token gate, encrypted storage.
// Run: npx ts-node --transpile-only src/services/session-life.selfcheck.ts  (in-memory DB, no browser, no network)
import * as assert from 'assert';
import type { AddressInfo } from 'net';

process.env.DATABASE_URL = '';
process.env.NO_SERVER = '1';
process.env.SESSION_SECRET = 'selfcheck-session-secret-0123456789abcdef';
process.env.TOKEN_ENCRYPTION_KEY = 'selfcheck-token-key-0123456789';
process.env.TELEGRAM_BOT_TOKEN = '';
process.env.ENABLE_SESSION_LIFE = 'true';
process.env.SESSION_LIFE_TOKEN = 'selfcheck-spike-token-0123456789abcdef';

/* eslint-disable @typescript-eslint/no-var-requires */
const { initDb, dbAll, closeDb } = require('../db/database');
const { classify, summarize } = require('./session-life.service');
const { tokenOk } = require('../routes/spike');
const app = require('../index').default;

assert.strictEqual(classify({ challenge: true, login: false, apps: 3 }), 'challenge');
assert.strictEqual(classify({ challenge: false, login: true, apps: 2 }), 'ok');
assert.strictEqual(classify({ challenge: false, login: true, apps: 0 }), 'login');
assert.strictEqual(classify({ challenge: false, login: false, apps: 0 }), 'unknown');

const t = (h: number) => new Date(Date.UTC(2026, 0, 1) + h * 36e5).toISOString();
const base = { host: 'x', apps: 1, path: '', ms: 1, cookie_expires_min: null };
const s = summarize([
  { ...base, at: t(6), name: 'a', outcome: 'ok' }, { ...base, at: t(12), name: 'a', outcome: 'ok' },
  { ...base, at: t(18), name: 'a', outcome: 'login' }, { ...base, at: t(6), name: 'b', outcome: 'ok' },
], { a: t(0), b: t(0) });
assert.deepStrictEqual([s[0].aliveHours, s[0].endedBy, s[1].endedBy], [12, 'login after 18h', 'still alive']);

assert.ok(!tokenOk('Bearer x', undefined), 'no secret configured = closed');
assert.ok(!tokenOk('Bearer short', 'short'), 'short secret = closed');
assert.ok(!tokenOk('Bearer wrong-token-0123456789abcdef0123', process.env.SESSION_LIFE_TOKEN));
assert.ok(tokenOk(`Bearer ${process.env.SESSION_LIFE_TOKEN}`, process.env.SESSION_LIFE_TOKEN));

(async () => {
  await initDb('memory://');
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/spike`;
  const call = (method: string, path: string, token: string | null, body?: object) => fetch(base + path, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const T = process.env.SESSION_LIFE_TOKEN!;
  try {
    assert.strictEqual((await call('GET', '/report', null)).status, 401, 'no token');
    assert.strictEqual((await call('GET', '/report', 'nope-nope-nope-nope-nope-nope-nope-nope')).status, 401, 'wrong token');

    const secretCookie = 'COOKIE-VALUE-MUST-NOT-BE-STORED-IN-PLAINTEXT';
    const state = { cookies: [{ name: 'PLAY_SESSION', value: secretCookie, domain: 'acme.wd5.myworkdayjobs.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }], origins: [] };
    // Bigger than the global 100 KB JSON limit, like a real storage state with localStorage
    const big = { ...state, origins: [{ origin: 'https://acme.wd5.myworkdayjobs.com', localStorage: [{ name: 'k', value: 'x'.repeat(300_000) }] }] };
    assert.strictEqual((await call('POST', '/sessions', T, { name: 'Bad Name', url: 'https://a.b', state })).status, 400);
    assert.strictEqual((await call('POST', '/sessions', T, { name: 'acme', url: 'http://a.b', state })).status, 400, 'https only');
    const up = await call('POST', '/sessions', T, { name: 'acme', url: 'https://acme.wd5.myworkdayjobs.com/en-US/External/userHome', state: big });
    assert.strictEqual(up.status, 200, await up.text());

    const rows = await dbAll('SELECT name, refresh, state_enc FROM spike_sessions ORDER BY name');
    assert.deepStrictEqual(rows.map((r: any) => [r.name, r.refresh]), [['acme', true], ['acme.raw', false]]);
    assert.ok(rows.every((r: any) => !r.state_enc.includes(secretCookie)), 'cookies are encrypted at rest');

    const rep: any = await (await call('GET', '/report', T)).json();
    assert.deepStrictEqual(rep.summary.map((x: any) => x.endedBy), ['still alive', 'still alive']);

    assert.strictEqual((await call('POST', '/login-test', T, { name: 'acme', url: 'https://a.b', username: 'u' })).status, 400, 'password required');

    assert.strictEqual((await call('DELETE', '/sessions', T)).status, 200);
    assert.strictEqual((await dbAll('SELECT name FROM spike_sessions')).length, 0, 'wipe removes sessions');
    console.log('session-life self-check passed');
  } finally {
    server.close();
    await closeDb();
  }
})().catch((e) => { console.error(e); process.exit(1); });
