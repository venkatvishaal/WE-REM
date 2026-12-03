// Alternative ingest gateways (§6): forwarding-address ingestion & IMAP app-password config.
import * as crypto from 'crypto';
import { Router, Request, Response } from 'express';
import { dbGet, dbRun } from '../db/database';
import { generateId } from '../utils/crypto';
import { ah, uid } from '../middleware/auth';
import { parseEmail, upsertApplication } from '../services/parser.service';
import { storedBodyParts } from '../services/monitor.service';
import { clearImapConfig, loadImapConfig, saveImapConfig, testImapConnection } from '../services/imap.service';
import * as net from 'net';
import PostalMime from 'postal-mime';
import { decodeRawBase64, keepRawForAudit, purgeExpiredRawAudit, RAW_MIME_MAX_BYTES, verifyRawMessage } from '../services/mail-auth.service';
import { EVENT_TO_STATUS, isTerminal } from '../domain/status';

const router = Router();
const FORWARD_DOMAIN = process.env.INGEST_FORWARD_DOMAIN || 'ingest.jobtracker.local';

async function ensureForwardingToken(userId: string): Promise<string> {
  const row = await dbGet<{ forwarding_token: string | null }>(`SELECT forwarding_token FROM users WHERE id = ?`, [userId]);
  if (row?.forwarding_token) return row.forwarding_token;
  const token = crypto.randomBytes(12).toString('hex');
  await dbRun(`UPDATE users SET forwarding_token = ? WHERE id = ?`, [token, userId]);
  return token;
}

export async function handleForwardedEmailWebhook(req: Request, res: Response): Promise<void> {
  const expectedSecret = process.env.INGEST_WEBHOOK_SECRET;
  if (expectedSecret && req.get('X-Ingest-Secret') !== expectedSecret) {
    res.status(403).json({ error: 'Invalid ingest webhook secret' });
    return;
  }

  // eslint-disable-next-line prefer-const -- display fields are back-filled from the raw MIME below
  let { to, token: bodyToken, from, sender, subject, text, html, bodyText, bodyHtml, messageId, receivedAt, raw, rawBase64, senderIp } = req.body || {};
  // rawBase64 wins over raw: it is byte-exact, while a JSON string can't carry an 8-bit non-UTF-8 body (DKIM would fail).
  // Both become bytes and are measured decoded, before any token work. Bad base64 throws a 400 (exposed by the error handler).
  const rawBytes = typeof rawBase64 === 'string' ? decodeRawBase64(rawBase64) : typeof raw === 'string' ? Buffer.from(raw, 'utf8') : undefined;
  const rawMime = rawBytes?.length ? rawBytes : undefined; // empty = no raw message (unverified claim)
  if (rawMime && rawMime.byteLength > RAW_MIME_MAX_BYTES) {
    res.status(413).json({ error: `raw message exceeds ${RAW_MIME_MAX_BYTES} bytes` });
    return;
  }
  let token = typeof bodyToken === 'string' ? bodyToken.trim() : '';
  if (!token && typeof to === 'string') {
    const m = to.match(/applications\+([a-f0-9]{16,48})@/i);
    if (m) token = m[1];
  }
  if (!token) {
    res.status(400).json({ error: 'Missing forwarding token' });
    return;
  }

  const user = await dbGet<{ id: string }>(`SELECT id FROM users WHERE forwarding_token = ?`, [token]);
  if (!user) {
    res.status(404).json({ error: 'Unknown forwarding address' });
    return;
  }

  // A relay may send only the raw message (e.g. a Cloudflare Email Worker): fill what it left out from the MIME itself.
  // Same trust as posted fields (display and parsing only); trust still comes from verifyRawMessage alone.
  if (rawMime) {
    const mail = await PostalMime.parse(rawMime).catch((err: unknown) => {
      console.warn('[Ingest] raw MIME could not be parsed:', (err as Error)?.message);
      return null;
    });
    if (mail) {
      if (!bodyText && !text && !bodyHtml && !html) {
        text = mail.text || '';
        html = mail.html || '';
      }
      subject = subject || mail.subject;
      if (!from && !sender && mail.from?.address) from = mail.from.name ? `${mail.from.name} <${mail.from.address}>` : mail.from.address;
      messageId = messageId || mail.messageId;
      receivedAt = receivedAt || mail.date;
    }
  }

  const now = new Date().toISOString();
  // 19 Webhook stamps receipt time as internalDateSource='ingest'
  const receiptTime = now;
  const displayTime = receivedAt && !Number.isNaN(Date.parse(String(receivedAt))) ? new Date(String(receivedAt)).toISOString() : now;
  // Trust comes only from verifying the raw MIME; posted header text is never trusted (§21).
  const relayIp = typeof senderIp === 'string' && net.isIP(senderIp.trim()) ? senderIp.trim() : undefined;
  const authSummary = await verifyRawMessage(rawMime, undefined, relayIp);
  await purgeExpiredRawAudit().catch((err) => console.warn('[Ingest] raw audit purge failed:', err));
  const extMsgId = String(messageId || `fwd_${crypto.createHash('sha1').update(`${from || sender}|${subject}|${displayTime}`).digest('hex')}`);
  const emailRowId = generateId();
  const rawText = String(bodyText || text || '');
  const rawHtml = String(bodyHtml || html || '');
  const parts = storedBodyParts(rawText, rawHtml);

  await dbRun(
    `INSERT INTO email_messages
      (id, user_id, gmail_message_id, thread_id, subject, sender, received_at, internal_date, internal_date_source,
       auth_tier, dkim_result, arc_result, auth_result_json, raw_sha256, body_text, body_tail, body_split, parsed)
     VALUES (?, ?, ?, NULL, ?, ?, ?, ?, 'ingest', ?, ?, ?, ?, ?, ?, ?, ?, FALSE)
     ON CONFLICT (user_id, gmail_message_id) DO NOTHING`,
    [
      emailRowId,
      user.id,
      extMsgId,
      String(subject || '(no subject)'),
      String(sender || from || ''),
      displayTime,
      receiptTime,
      authSummary.authTier,
      authSummary.dkimResult,
      authSummary.arcResult,
      JSON.stringify(authSummary.detail),
      authSummary.rawSha256 || null,
      parts.head,
      parts.tail,
      Boolean(parts.bodySplit),
    ],
  );

  const stored = await dbGet<{ id: string }>(`SELECT id FROM email_messages WHERE user_id = ? AND gmail_message_id = ?`, [user.id, extMsgId]);
  const msgId = stored?.id || emailRowId;
  const parsed = parseEmail({
    id: extMsgId,
    threadId: '',
    subject: String(subject || ''),
    sender: String(sender || from || ''),
    receivedAt: receiptTime,
    internalDate: receiptTime,
    headerDate: displayTime,
    bodyText: rawText,
    bodyHtml: rawHtml,
    labelIds: ['FORWARDED'],
  });

  if (!parsed) {
    res.json({ accepted: true, emailId: msgId, authTier: authSummary.authTier, action: 'stored_unmatched' });
    return;
  }

  // 22 Enforce ingest tier cap & terminal routing via internalDateSource + authTier
  const result = await upsertApplication(user.id, parsed, msgId, undefined, {
    internalDateSource: 'ingest',
    authTier: authSummary.authTier,
  });
  await dbRun(`UPDATE email_messages SET parsed = TRUE, application_id = COALESCE(?, application_id) WHERE id = ? AND user_id = ?`, [result.applicationId || null, msgId, user.id]);
  // Raw is kept only where a human may need to re-check the chain: terminal verdicts resting on ARC alone.
  const proposed = EVENT_TO_STATUS[parsed.event];
  if (rawMime && authSummary.viaArc && proposed && isTerminal(proposed)) await keepRawForAudit(msgId, rawMime);
  res.json({ accepted: true, emailId: msgId, applicationId: result.applicationId, authTier: authSummary.authTier, dkim: authSummary.dkimResult, action: result.result });
}

router.get('/status', ah(async (req: Request, res: Response) => {
  const userId = uid(req);
  const token = await ensureForwardingToken(userId);
  const imap = await loadImapConfig(userId);
  const user = await dbGet<{ gmail_tokens_enc: string | null; sync_status: string }>(
    `SELECT gmail_tokens_enc, sync_status FROM users WHERE id = ?`,
    [userId],
  );
  res.json({
    forwardingAddress: `applications+${token}@${FORWARD_DOMAIN}`,
    forwardingToken: token,
    gmail: {
      connected: Boolean(user?.gmail_tokens_enc),
      status: user?.sync_status || 'idle',
      verificationMode: process.env.GOOGLE_OAUTH_VERIFIED === 'true' ? 'verified' : 'testing_100_user_cap',
    },
    imap: imap ? { configured: true, host: imap.host, port: imap.port, username: imap.username } : { configured: false },
  });
}));

router.post('/forward-token/rotate', ah(async (req: Request, res: Response) => {
  const token = crypto.randomBytes(12).toString('hex');
  await dbRun(`UPDATE users SET forwarding_token = ? WHERE id = ?`, [token, uid(req)]);
  res.json({ forwardingAddress: `applications+${token}@${FORWARD_DOMAIN}`, forwardingToken: token });
}));

router.post('/imap', ah(async (req: Request, res: Response) => {
  const { host, port, username, password, test } = req.body || {};
  if (!host || !username || !password) {
    res.status(400).json({ error: 'host, username, and app password are required' });
    return;
  }
  const cfg = { host: String(host), port: Number(port) || 993, username: String(username), password: String(password), tls: true };
  if (test) {
    const probe = await testImapConnection(cfg);
    if (!probe.ok) {
      res.status(400).json({ error: probe.error || 'IMAP handshake failed' });
      return;
    }
  }
  await saveImapConfig(uid(req), cfg);
  res.json({ success: true, configured: true, host: cfg.host, port: cfg.port, username: cfg.username });
}));

router.delete('/imap', ah(async (req: Request, res: Response) => {
  await clearImapConfig(uid(req));
  res.json({ success: true, configured: false });
}));

export default router;
