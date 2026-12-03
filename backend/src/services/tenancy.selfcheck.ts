// Self-check: one signed-in user can never read, change or delete another user's data.
// Run: npx ts-node --transpile-only src/services/tenancy.selfcheck.ts
import * as assert from 'assert';
import type { AddressInfo } from 'net';

process.env.DATABASE_URL = ''; // never touch a real database (an empty value also stops dotenv filling it)
process.env.NO_SERVER = '1';
process.env.SESSION_SECRET = 'selfcheck-session-secret-0123456789abcdef';
process.env.TELEGRAM_WEBHOOK_SECRET = 'selfcheck-webhook-secret';
process.env.TELEGRAM_BOT_TOKEN = ''; // dotenv won't override a set variable, so no real Telegram calls
process.env.TOKEN_ENCRYPTION_KEY = 'selfcheck-token-key-0123456789';

/* eslint-disable @typescript-eslint/no-var-requires */
const jwt = require('jsonwebtoken');
const { initDb, dbAll, dbRun, closeDb } = require('../db/database');
const { upsertUser } = require('./user.service');
const app = require('../index').default;

(async () => {
  await initDb('memory://');
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const A = await upsertUser('alice@example.com');
  const B = await upsertUser('bob@example.com');
  assert.notStrictEqual(A, B);
  assert.strictEqual(await upsertUser('Alice@Example.com'), A, 'same Google account = same user');

  const cookie = (id: string) => `session=${jwt.sign({ sub: id }, process.env.SESSION_SECRET, { expiresIn: '1h' })}`;
  const call = async (as: string | null, method: string, path: string, body?: object) => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(as ? { cookie: cookie(as) } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => null) as any };
  };

  // Not signed in / forged session / bad webhook secret
  assert.strictEqual((await call(null, 'GET', '/api/applications')).status, 401);
  const forged = await fetch(`${base}/api/applications`, { headers: { cookie: `session=${jwt.sign({ sub: A }, 'wrong-secret')}` } });
  assert.strictEqual(forged.status, 401, 'session signed with another key is rejected');
  assert.strictEqual((await fetch(`${base}/api/telegram/webhook`, { method: 'POST' })).status, 403);
  assert.strictEqual((await call(null, 'GET', '/api/health')).status, 200);

  // Each user adds an application
  const aApp = (await call(A, 'POST', '/api/applications', { company_name: 'AliceCo', job_title: 'Engineer' })).json;
  const bApp = (await call(B, 'POST', '/api/applications', { company_name: 'BobCo', job_title: 'Analyst' })).json;
  assert.ok(aApp.id && bApp.id);
  await dbRun(`INSERT INTO notifications (id, user_id, type, title, body) VALUES ('nb', ?, 'sync', 'Bob note', 'x')`, [B]);
  await dbRun(`INSERT INTO email_messages (id, user_id, gmail_message_id, subject, sender, received_at) VALUES ('eb', ?, 'g1', 's', 'f', '2026-01-01T00:00:00Z')`, [B]);

  // A sees only A's data
  const list = (await call(A, 'GET', '/api/applications')).json;
  assert.deepStrictEqual(list.data.map((x: any) => x.company_name), ['AliceCo']);
  assert.strictEqual((await call(A, 'GET', `/api/applications?search=Bob`)).json.data.length, 0);
  assert.strictEqual((await call(A, 'GET', `/api/applications/${bApp.id}`)).status, 404);
  assert.deepStrictEqual((await call(A, 'GET', `/api/applications/${bApp.id}/timeline`)).json, []);
  assert.strictEqual((await call(A, 'PATCH', `/api/applications/${bApp.id}`, { status: 'rejected' })).status, 404);

  // Undo a misclicked manual status: the terminal lock no longer blocks the true later signal
  const startStatus = (await call(A, 'GET', `/api/applications/${aApp.id}`)).json.status;
  assert.strictEqual((await call(A, 'PATCH', `/api/applications/${aApp.id}`, { status: 'rejected' })).json.status, 'rejected');
  assert.strictEqual((await call(B, 'POST', `/api/applications/${aApp.id}/undo-correction`)).status, 404, 'cannot undo another user\'s edit');
  const undone = await call(A, 'POST', `/api/applications/${aApp.id}/undo-correction`);
  assert.strictEqual(undone.status, 200);
  assert.strictEqual(undone.json.status, startStatus, 'undo restores the status the timeline implies');
  const { applyEvidence } = require('./evidence.service');
  await applyEvidence(A, { source: 'agent', sourceId: 'undo-later', event: 'INTERVIEW_INVITED', applicationId: aApp.id, occurredAt: new Date().toISOString(), confidence: 0.99 });
  assert.strictEqual((await call(A, 'GET', `/api/applications/${aApp.id}`)).json.status, 'interview', 'a real later event applies after the undo');

  // Held portal sync (shape changed): only confirm/ignore are valid; confirm applies the held rows
  {
    const { syncExtensionApplications } = require('./portal-sync.service');
    const H = await upsertUser('held-sync@example.com');
    const url = 'https://held.example/apps';
    const rowsOf = (ids: string[]) => ids.map((r) => ({ jobTitle: `Held ${r}`, requisitionId: r, statusRaw: 'Submitted', statusElement: 'status_field' }));
    await syncExtensionApplications(H, { sourceUrl: url, platform: 'Test', companyHint: 'HeldCo', applications: rowsOf(['H1', 'H2']) });
    await syncExtensionApplications(H, { sourceUrl: url, platform: 'Test', companyHint: 'HeldCo', applications: rowsOf(['H8', 'H9']) });
    const held = (await call(H, 'GET', '/api/reviews')).json.data.find((r: any) => r.kind === 'portal_shape_changed');
    assert.ok(held, 'held sync shows in the review queue');
    assert.strictEqual((await call(B, 'POST', `/api/reviews/${held.id}/resolve`, { action: 'confirm' })).status, 404, 'another user cannot resolve it');
    assert.strictEqual((await call(H, 'POST', `/api/reviews/${held.id}/resolve`, { action: 'link' })).status, 400, 'link is not a valid action for a held sync');
    assert.strictEqual((await call(H, 'POST', `/api/reviews/${held.id}/resolve`, { action: 'confirm' })).status, 200);
    const titles = (await call(H, 'GET', '/api/applications?search=Held')).json.data.map((x: any) => x.job_title).sort();
    assert.deepStrictEqual(titles, ['Held H1', 'Held H2', 'Held H8', 'Held H9'], 'confirm applied the held rows');
  }
  assert.strictEqual((await call(A, 'POST', `/api/applications/${bApp.id}/notes`, { content: 'hi' })).status, 404);
  assert.strictEqual((await call(A, 'DELETE', `/api/applications/${bApp.id}`)).status, 404);
  assert.strictEqual((await call(A, 'GET', '/api/stats')).json.total, 1);
  assert.ok((await call(A, 'GET', '/api/stats/companies')).json.every((c: any) => c.company === 'AliceCo'));
  assert.ok((await call(A, 'GET', '/api/stats/activity')).json.every((e: any) => e.company_name === 'AliceCo'));
  assert.strictEqual((await call(A, 'GET', '/api/notifications')).json.data.length, 0);
  await call(A, 'PATCH', '/api/notifications/nb/read');
  await call(A, 'DELETE', '/api/notifications/nb');
  assert.strictEqual(Boolean((await dbAll(`SELECT read FROM notifications WHERE id = 'nb'`))[0]?.read), false, "A can't touch B's notification");
  await call(A, 'PATCH', '/api/settings', { notify_telegram: 'true', not_allowed: 'x' });
  assert.strictEqual((await call(B, 'GET', '/api/settings')).json.notify_telegram, 'false', "A's settings don't leak to B");

  // B's application is untouched
  const bNow = (await call(B, 'GET', `/api/applications/${bApp.id}`)).json;
  assert.strictEqual(bNow.status, 'applied');
  assert.strictEqual(bNow.days_since_applied, 0);

  // Sync scheduler: only connected, due users; reconnect_needed users are skipped
  const { nextUserToSync, storedBody, storedBodyParts } = require('./monitor.service');
  const { BODY_HEAD_LIMIT, BODY_TAIL_LIMIT, TRUNCATED_SEAM } = require('./gemini-classifier.service');
  assert.strictEqual(await nextUserToSync(), undefined, 'no one has Gmail connected yet');
  await dbRun(`UPDATE users SET gmail_tokens_enc = 'x' WHERE id IN (?, ?)`, [A, B]);
  await dbRun(`UPDATE users SET last_synced_at = ? WHERE id = ?`, [new Date().toISOString(), A]);
  assert.strictEqual(await nextUserToSync(), B, 'B never synced, A just did');
  await dbRun(`UPDATE users SET sync_status = 'reconnect_needed' WHERE id = ?`, [B]);
  assert.strictEqual(await nextUserToSync(), undefined, 'expired Gmail access is not retried');
  assert.strictEqual(await nextUserToSync(Date.now() + 16 * 60000), A, 'A is due again after 15 min');
  const splitSample = storedBody('a'.repeat(4500) + 'b'.repeat(4500), '');
  assert.ok(splitSample.includes('aaaa') && splitSample.includes('bbbb') && splitSample.includes('⟦TRUNCATED⟧') && splitSample.length <= BODY_HEAD_LIMIT + TRUNCATED_SEAM.length + BODY_TAIL_LIMIT, 'stored email preserves 2KB head + seam + 2KB tail split');
  // 23 Redact BEFORE split: neither head nor tail contains email or phone literals
  const piiParts = storedBodyParts('Reach me at jane.doe@corp.io or +1 (415) 555-0199 ' + 'z'.repeat(4500) + ' reply to bob@company.org or +91 9876543210', '');
  const emailRe = /[\w.+-]+@[\w-]+\.[\w.]+/;
  const phoneRe = /\+?\d[\d\s().-]{8,}\d/;
  assert.ok(!emailRe.test(piiParts.head) && !phoneRe.test(piiParts.head), '23 head redacted before split');
  assert.ok(!emailRe.test(piiParts.tail || '') && !phoneRe.test(piiParts.tail || ''), '23 tail redacted before split');
  // 23 Redaction stays linear: a 1 MB unbroken token (inline base64, no '@') must not stall the server
  const { redactPiiBeforeStore } = require('./monitor.service');
  const t0 = Date.now();
  redactPiiBeforeStore('a'.repeat(1_000_000));
  redactPiiBeforeStore('1 '.repeat(500_000) + 'x');
  assert.ok(Date.now() - t0 < 1000, `23 redaction of 1 MB took ${Date.now() - t0} ms (must be linear)`);
  assert.strictEqual(redactPiiBeforeStore('mail first.last+jobs@mail.corp.example.co.uk now'), 'mail [email] now', '23 multi-label domain still redacted');
  assert.ok(storedBody('Thanks', '<a href="https://acme.wd1.myworkdayjobs.com/en-US/Ext/userHome">').endsWith('https://acme.wd1.myworkdayjobs.com/Ext/userHome'), 'portal link kept from HTML');

  // Key_id encryption rotation (§11.4) + Extension pairing & device token revocation (§8.2-8.3)
  const { encrypt, decrypt } = require('../utils/crypto');
  process.env.TOKEN_ENCRYPTION_KEYS = `k1=${process.env.TOKEN_ENCRYPTION_KEY},k2=rotated-secret-key-0123456789abcdef`;
  const c1 = encrypt('secret-v1', process.env.TOKEN_ENCRYPTION_KEY!, 'k1');
  const c2 = encrypt('secret-v2', 'rotated-secret-key-0123456789abcdef', 'k2');
  assert.strictEqual(decrypt(c1, process.env.TOKEN_ENCRYPTION_KEY!), 'secret-v1');
  assert.strictEqual(decrypt(c2, process.env.TOKEN_ENCRYPTION_KEY!), 'secret-v2');

  const pairCodeRes = (await call(B, 'POST', '/api/extension/pair-code', { label: 'Laptop Chrome' })).json;
  assert.ok(pairCodeRes.code && /^[0-9A-HJKMNP-TV-Z]{8}$/.test(pairCodeRes.code), '29 Crockford Base32 8-char pairing code');
  const pairFirst = await fetch(base + '/api/extension/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'TenancySelfCheck/1.0' },
    body: JSON.stringify({ code: pairCodeRes.code, deviceId: 'dev-b-1', label: 'Laptop Chrome' }),
  });
  assert.strictEqual(pairFirst.status, 200);
  const pairRes = (await pairFirst.json()) as any;
  assert.ok(pairRes.token?.startsWith('jt_ext_'), 'pairing exchanges code without cookie');
  // 29 Second redeem returns 409 Conflict
  const pairSecond = await fetch(base + '/api/extension/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: pairCodeRes.code, deviceId: 'dev-b-2', label: 'Replay' }),
  });
  assert.strictEqual(pairSecond.status, 409, '29 second pairing code redeem returns 409');
  const tokensB = (await call(B, 'GET', '/api/extension/tokens')).json;
  assert.strictEqual(tokensB.length, 1);
  // A cannot revoke B's extension token
  assert.strictEqual((await call(A, 'DELETE', `/api/extension/tokens/${tokensB[0].id}`)).status, 404);

  // Telegram linking: a one-time code ties a chat to exactly one user
  const { handleTelegramUpdate } = require('./notification.service');
  await dbRun(`UPDATE users SET telegram_link_code = ? WHERE id = ?`, ['a'.repeat(32), B]);
  await handleTelegramUpdate({ message: { text: `/start ${'b'.repeat(32)}`, chat: { id: 111 } } });
  await handleTelegramUpdate({ message: { text: `/start ${'a'.repeat(32)}`, chat: { id: 222 } } });
  const tg = (await dbAll(`SELECT telegram_chat_id, telegram_link_code FROM users WHERE id = ?`, [B]))[0];
  assert.deepStrictEqual(tg, { telegram_chat_id: '222', telegram_link_code: null }, 'code links once, then is cleared');
  assert.strictEqual((await call(B, 'GET', '/api/settings')).json.notify_telegram, 'true');

  // Delete A's account -> every row of A gone across all user tables, B intact, A's session dead (§7/§11)
  assert.strictEqual((await call(A, 'DELETE', '/api/account')).status, 200);
  for (const table of ['applications', 'email_messages', 'notifications', 'settings', 'sync_log', 'classification_feedback', 'review_items', 'extension_tokens', 'pairing_codes']) {
    assert.strictEqual((await dbAll(`SELECT 1 FROM ${table} WHERE user_id = ?`, [A])).length, 0, `${table} cleared for A`);
  }
  assert.strictEqual((await dbAll(`SELECT 1 FROM timeline_events WHERE application_id = ?`, [aApp.id])).length, 0);
  assert.strictEqual((await call(A, 'GET', '/api/applications')).status, 401, 'deleted user is signed out');
  assert.strictEqual((await call(B, 'GET', '/api/applications')).json.data.length, 1);
  assert.strictEqual((await dbAll(`SELECT 1 FROM email_messages WHERE user_id = ?`, [B])).length, 1);

  server.close();
  await closeDb();
  console.log('tenancy self-check: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
