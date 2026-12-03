// Items 14-18 self-check: SQL tokenizer, BOOLEAN columns, fresh bootstrap (schema -> 0013 -> 0014), dialect guards, health probe
import assert from 'assert';
import type { AddressInfo } from 'net';
import { initDb, closeDb, dbAll, dbGet, dbRun, dbExec, toPgParams, getDialect, checkpointIfPglite } from './database';

process.env.NO_SERVER = '1';
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'selfcheck-session-secret-0123456789abcdef';
process.env.TOKEN_ENCRYPTION_KEY = process.env.TOKEN_ENCRYPTION_KEY || 'selfcheck-token-key-0123456789';

/* eslint-disable @typescript-eslint/no-var-requires */
const app = require('../index').default;

(async () => {
  // 15 Tokenizer tests: literals, dollar quotes, comments, and mixed placeholder rejection
  assert.strictEqual(
    toPgParams(`SELECT * FROM applications WHERE notes = 'what? really?' AND company_name = ?`),
    `SELECT * FROM applications WHERE notes = 'what? really?' AND company_name = $1`,
    '15 single-quoted ? literal untouched',
  );
  assert.strictEqual(
    toPgParams(`SELECT $$is this? safe?$$ AS s, ? AS x -- trailing ? comment\n/* block ? comment */`),
    `SELECT $$is this? safe?$$ AS s, $1 AS x -- trailing ? comment\n/* block ? comment */`,
    '15 dollar-quoted and comment ? untouched',
  );
  assert.strictEqual(
    toPgParams(`SELECT * FROM applications WHERE jsonb_exists(to_jsonb(notes), 'k') AND user_id = ?`),
    `SELECT * FROM applications WHERE jsonb_exists(to_jsonb(notes), 'k') AND user_id = $1`,
    '15 jsonb_exists function form works with ? param',
  );
  assert.strictEqual(toPgParams(`SELECT /* a /* ? */ ? */ ?`), `SELECT /* a /* ? */ ? */ $1`, '15 nested block comments');
  assert.strictEqual(toPgParams(String.raw`SELECT E'a\'?' , ?`), String.raw`SELECT E'a\'?' , $1`, "15 E'' backslash-escaped quote");
  assert.strictEqual(toPgParams(String.raw`SELECT U&'d\0061t?' , ?`), String.raw`SELECT U&'d\0061t?' , $1`, "15 U&'' string (backslash is not an escape)");
  assert.strictEqual(toPgParams(String.raw`SELECT U&'x?' UESCAPE '!' , ?`), String.raw`SELECT U&'x?' UESCAPE '!' , $1`, '15 U& with UESCAPE');
  assert.strictEqual(toPgParams(String.raw`SELECT time'1\' , ?`), String.raw`SELECT time'1\' , $1`, "15 typed literal ending in e is not E''");
  assert.throws(
    () => toPgParams(`SELECT * FROM applications WHERE user_id = $1 AND status = ?`),
    /mixes \? placeholders and \$n/i,
    '15 forbids mixing ? and $n in one query',
  );

  // 17 Fresh bootstrap -> schema.sql -> 0013 -> 0014 -> verify migrations + BOOLEAN column types
  await initDb(process.env.DATABASE_URL ? undefined : 'memory://');
  const dialect = getDialect();
  console.log(`[Bootstrap SelfCheck] Testing dialect=${dialect}`);

  const migs = await dbAll<{ id: string }>('SELECT id FROM schema_migrations ORDER BY id ASC');
  const migIds = migs.map((m: any) => m.id);
  assert.ok(migIds.includes('0013_hardening_v2.sql'), '17 0013 migration applied');
  assert.ok(migIds.includes('0014_booleans_and_hardening.sql'), '17 0014 migration applied');

  // 16 Verify all flag columns are native boolean in catalog
  const cols = await dbAll<{ table_name: string; column_name: string; data_type: string }>(
    `SELECT table_name, column_name, data_type FROM information_schema.columns
     WHERE table_schema = 'public'
       AND (table_name, column_name) IN (
         ('users', 'reconnect_reminded'),
         ('applications', 'needs_review'),
         ('applications', 'on_hold_flag'),
         ('timeline_events', 'is_user_corrected'),
         ('email_messages', 'parsed'),
         ('email_messages', 'body_split'),
         ('email_messages', 'body_damaged'),
         ('email_messages', 'body_lost'),
         ('notifications', 'read')
       )`,
  );
  assert.strictEqual(cols.length, 9, `16 expected all 9 boolean columns in catalog, found ${cols.length}`);
  for (const c of cols) {
    assert.strictEqual(c.data_type, 'boolean', `16 ${c.table_name}.${c.column_name} must be boolean, got ${c.data_type}`);
  }

  // 17 Re-running every migration file must be a no-op (guards against schema.sql having already applied the change)
  const snapshot = async () => JSON.stringify(await dbAll(
    `SELECT table_name, column_name, data_type, column_default, is_nullable FROM information_schema.columns
     WHERE table_schema = 'public' ORDER BY table_name, column_name`,
  ));
  const before = await snapshot();
  const fs = await import('fs');
  const path = await import('path');
  const migDir = path.resolve(__dirname, 'migrations');
  for (const f of fs.readdirSync(migDir).filter((n) => /^\d{4}_.+\.sql$/.test(n)).sort()) {
    await dbExec(fs.readFileSync(path.join(migDir, f), 'utf-8'));
  }
  assert.strictEqual(await snapshot(), before, '17 second migration run changes no column');
  assert.ok(migIds.includes('0015_mail_auth.sql'), '17 0015 migration applied');
  // Raw-audit purge removes only expired copies (it now runs at boot and daily, independent of background sync)
  {
    const { upsertUser } = require('../services/user.service');
    const { purgeExpiredRawAudit } = require('../services/mail-auth.service');
    const pu = await upsertUser('bootstrap-purge@example.com');
    for (const [id, days] of [['purge-old', -1], ['purge-new', 6]] as const) {
      await dbRun(`INSERT INTO email_messages (id, user_id, gmail_message_id, subject, sender, received_at) VALUES (?, ?, ?, 's', 'f', ?)`, [id, pu, id, new Date().toISOString()]);
      await dbRun(`INSERT INTO email_raw_audit (email_id, raw_enc, key_id, expires_at) VALUES (?, 'x', 'k1', ?)`, [id, new Date(Date.now() + days * 86_400_000).toISOString()]);
    }
    await purgeExpiredRawAudit();
    const left = (await dbAll<{ email_id: string }>(`SELECT email_id FROM email_raw_audit WHERE email_id IN ('purge-old', 'purge-new')`)).map((r) => r.email_id);
    assert.deepStrictEqual(left, ['purge-new'], 'raw audit purge drops only expired rows');
    await dbRun(`DELETE FROM users WHERE id = ?`, [pu]);
  }
  // SPF/DMARC are decorative: the column itself says so, for anyone reading the schema
  const colComment = await dbGet<{ c: string | null }>(
    `SELECT col_description(c.oid, a.attnum) AS c FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
     WHERE c.relname = 'email_messages' AND a.attname = 'auth_result_json'`,
  );
  assert.ok(/DECORATIVE: never filter, score or enforce/.test(colComment?.c || ''), `auth_result_json column comment marks spf/dmarc decorative: ${colComment?.c}`);

  // 15 Live DB query test for 'what? really?' + jsonb_exists
  const qRes = await dbGet<{ txt: string; has_k: boolean }>(
    `SELECT 'what? really?' AS txt, jsonb_exists('{"a": 1}'::jsonb, ?) AS has_k`,
    ['a'],
  );
  assert.strictEqual(qRes?.txt, 'what? really?');
  assert.strictEqual(qRes?.has_k, true);

  // 18 Dialect guard helper safely logs no-op on Postgres, checkpoints on PGlite
  await checkpointIfPglite();

  // 17 Boot server and hit /api/health & verify 32 unauthenticated /api/agent/models-health -> 401
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const health = await fetch(`${base}/api/health`);
    assert.strictEqual(health.status, 200, '17 fresh server boots cleanly and responds /api/health');
    const unauthModels = await fetch(`${base}/api/agent/models-health`);
    assert.strictEqual(unauthModels.status, 401, '32 /api/agent/models-health requires authentication');
    // Forwarding webhook: its own parser takes a 200 KB envelope (global default is 100 KB); raw over 1 MB is a 413
    const post = (body: unknown) => fetch(`${base}/api/ingest/forward`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.strictEqual((await post({ raw: 'x'.repeat(200_000) })).status, 400, 'webhook parses a 200 KB envelope (then wants a token)');
    // Boundary cases with a real forwarding token, so the size check is what decides
    const { upsertUser } = require('../services/user.service');
    const fwdUser = await upsertUser('bootstrap-forward@example.com');
    const fwdToken = 'a1b2c3d4e5f6a7b8c9d0e1f2';
    await dbRun(`UPDATE users SET forwarding_token = ? WHERE id = ?`, [fwdToken, fwdUser]);
    const head = Buffer.from('From: a@b.example\r\nSubject: s\r\n\r\n');
    const mime = (total: number) => Buffer.concat([head, Buffer.alloc(total - head.length, 0x61)]);
    const exactly1MB = mime(1_000_000);
    assert.strictEqual(exactly1MB.length, 1_000_000);
    const atLimit = await post({ token: fwdToken, rawBase64: exactly1MB.toString('base64'), subject: 's' });
    assert.notStrictEqual(atLimit.status, 413, 'rawBase64 decoding to exactly 1 MB is accepted (1.33 MB encoded)');
    assert.strictEqual(atLimit.status, 200, `rawBase64 at the limit is processed (got ${atLimit.status})`);
    assert.strictEqual((await post({ token: fwdToken, rawBase64: mime(1_010_000).toString('base64') })).status, 413, 'rawBase64 decoding to 1.01 MB -> 413 from the handler');
    assert.strictEqual((await post({ token: fwdToken, raw: 'x'.repeat(1_010_000) })).status, 413, 'raw string of 1.01 MB -> 413 from the handler');
    assert.strictEqual((await post({ token: fwdToken, rawBase64: 'not*base64!' })).status, 400, 'invalid base64 -> 400, never silently truncated');
    assert.strictEqual((await post({ token: fwdToken, rawBase64: '!!!' })).status, 400, "'!!!' -> 400, not an empty message");
    assert.strictEqual((await post({ token: fwdToken, rawBase64: 'QR==' })).status, 400, 'non-canonical pad bits -> 400');
    assert.strictEqual((await post({ token: fwdToken, rawBase64: '', subject: 's' })).status, 200, 'empty rawBase64 = no raw, still processed');
    // raw (JSON string) path: same decoded-byte cap
    const rawAt1MB = head.toString() + 'a'.repeat(1_000_000 - head.length);
    assert.strictEqual((await post({ token: fwdToken, raw: rawAt1MB, subject: 's' })).status, 200, 'raw of exactly 1 MB -> 200');
    // Mount order: a 200 KB raw must get past the global 100 KB parser and be processed by the webhook
    const raw200k = head.toString() + 'b'.repeat(200_000);
    assert.strictEqual((await post({ token: fwdToken, raw: raw200k, subject: 's' })).status, 200, '200 KB raw survives the global 100 KB parser');
    assert.strictEqual((await post({ token: fwdToken, rawBase64: 'x'.repeat(2_500_000) })).status, 413, 'envelope over 2.4 MB -> 413 from body-parser');
    // Raw-only relay (e.g. Cloudflare Email Worker): body, subject, sender and Message-ID come from the MIME itself
    const rejection = Buffer.from([
      'From: Acme Careers <careers@acme.example>', 'To: me@example.org', 'Subject: Your application to Acme',
      'Message-ID: <raw-only-1@acme.example>', 'Date: Tue, 01 Dec 2026 10:00:00 +0000', 'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8', '',
      'Unfortunately, we will not be moving forward with your application for Software Engineer.', '',
    ].join('\r\n'));
    assert.strictEqual((await post({ to: `applications+${fwdToken}@x.example`, rawBase64: rejection.toString('base64') })).status, 200, 'raw-only delivery accepted');
    const rawOnly = await dbGet<{ subject: string; sender: string; body_text: string }>(
      `SELECT subject, sender, body_text FROM email_messages WHERE user_id = ? AND gmail_message_id = ?`, [fwdUser, '<raw-only-1@acme.example>'],
    );
    assert.strictEqual(rawOnly?.subject, 'Your application to Acme', 'subject back-filled from raw');
    assert.strictEqual(rawOnly?.sender, 'Acme Careers <careers@acme.example>', 'sender back-filled from raw');
    assert.ok(/not be moving forward/.test(rawOnly?.body_text || ''), 'body text back-filled from raw');
    const latin1 = require('fs').readFileSync(require('path').join(__dirname, '../services/fixtures/mail/latin1-8bit.eml'));
    assert.strictEqual((await post({ token: fwdToken, rawBase64: latin1.toString('base64') })).status, 200);
    const latin1Row = await dbGet<{ body_text: string }>(`SELECT body_text FROM email_messages WHERE user_id = ? AND gmail_message_id = ?`, [fwdUser, '<a1b2c3.iso@company.com>']);
    assert.ok((latin1Row?.body_text || '').includes('été retenue'), `ISO-8859-1 body decoded to UTF-8: ${latin1Row?.body_text?.slice(0, 80)}`);
    // Posted fields still win over the raw ones
    assert.strictEqual((await post({ token: fwdToken, rawBase64: rejection.toString('base64'), messageId: 'posted-id-1', subject: 'Posted subject', text: 'posted body' })).status, 200);
    const posted = await dbGet<{ subject: string; body_text: string }>(`SELECT subject, body_text FROM email_messages WHERE user_id = ? AND gmail_message_id = 'posted-id-1'`, [fwdUser]);
    assert.strictEqual(posted?.subject, 'Posted subject');
    assert.strictEqual(posted?.body_text, 'posted body');
    await dbRun(`DELETE FROM users WHERE id = ?`, [fwdUser]);
    assert.strictEqual((await fetch(`${base}/api/health`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ x: 'y'.repeat(200_000) }) })).status, 413, 'other routes keep the 100 KB default');
  } finally {
    server.close();
  }

  await dbRun(`DELETE FROM users WHERE email = 'bootstrap-probe@example.com'`).catch(() => {});
  await closeDb();
  console.log('[Bootstrap SelfCheck] All database/boolean/tokenizer/dialect checks passed!');
})().catch((err) => {
  console.error('[Bootstrap SelfCheck] FAILED:', err);
  process.exit(1);
});
