// Mail authentication tiers (§21).
// Webhook ingest: the raw MIME is verified with mailauth (real DKIM/ARC crypto); header text alone is never trusted.
// Gmail: Google already verified at delivery, so we read its own Authentication-Results (record only, never re-verify:
// re-verifying old mail fails once senders retire their DKIM selectors).
import * as crypto from 'crypto';
import { authenticate } from 'mailauth';
import type { AuthenticateResult, DNSResolver } from 'mailauth';
import { dbRun } from '../db/database';
import { activeKeyId, encrypt } from '../utils/crypto';

export type MailAuthTier = 'medium' | 'low' | 'lowest' | 'unknown';

export interface MailAuthSummary {
  authTier: MailAuthTier;
  dkimResult: string;
  arcResult: string;
  /** Per-signature results, ARC instance/cv/sealer/oda, DMARC — persisted as auth_result_json. */
  detail: Record<string, unknown>;
}

/** Confidence cap applied to forwarded-ingest evidence per tier. */
export function tierCap(tier?: MailAuthTier): number {
  return tier === 'medium' ? 0.85 : tier === 'low' ? 0.8 : 0.75;
}

// Sealers whose ARC we accept as the forwarding hop. gmail.com is a mailbox, not a sealer.
export const ARC_SEALER_ALLOWLIST_VERSION = 1;
export const ARC_SEALER_ALLOWLIST = [
  'google.com', 'outlook.com', 'microsoft.com', 'onmicrosoft.com',
  'pphosted.com', 'proofpoint.com', 'mimecast.com', 'iphmx.com', 'ironport.com',
];

export const RAW_MIME_MAX_BYTES = 1024 * 1024;
const RAW_AUDIT_TTL_MS = 7 * 24 * 3600 * 1000;

function onAllowlist(domain: string): boolean {
  const d = domain.toLowerCase();
  return ARC_SEALER_ALLOWLIST.some((s) => d === s || d.endsWith(`.${s}`));
}

/** Unfolded header fields of a raw message, top to bottom. */
export function rawHeaderFields(raw: string): Array<{ name: string; value: string }> {
  const end = raw.search(/\r?\n\r?\n/);
  const block = (end === -1 ? raw : raw.slice(0, end)).replace(/\r?\n[ \t]+/g, ' ');
  return block.split(/\r?\n/).flatMap((line) => {
    const i = line.indexOf(':');
    return i > 0 ? [{ name: line.slice(0, i).trim().toLowerCase(), value: line.slice(i + 1).trim() }] : [];
  });
}

function tag(value: string, name: string): string | undefined {
  return value.match(new RegExp(`(?:^|[;\\s])${name}=([^;\\s]+)`, 'i'))?.[1];
}

/** Applies the ARC policy on top of mailauth's chain verdict. Exported for the self-check. */
export function arcAccepted(raw: string, arcResult: string): { ok: boolean; why: string; sealer?: string; i?: number; cv?: string; oda?: boolean } {
  if (arcResult !== 'pass') return { ok: false, why: `arc=${arcResult}` };
  const fields = rawHeaderFields(raw);
  const seals = fields.filter((f) => f.name === 'arc-seal');
  const nums = seals.map((s) => Number(tag(s.value, 'i'))).filter(Number.isFinite).sort((a, b) => a - b);
  if (!nums.length || nums.some((n, idx) => n !== idx + 1)) return { ok: false, why: 'instance gap' };
  const max = nums[nums.length - 1];
  const top = seals.find((s) => Number(tag(s.value, 'i')) === max)!;
  const sealer = (tag(top.value, 'd') || '').toLowerCase();
  const cv = (tag(top.value, 'cv') || '').toLowerCase();
  const aar = fields.find((f) => f.name === 'arc-authentication-results' && Number(tag(f.value, 'i')) === max);
  const oda = !!aar && /(?:^|[;\s.])oda=1\b/i.test(aar.value);
  const base = { sealer, i: max, cv, oda };
  // cv=none is only valid at i=1; for i>1 it must be pass
  if (!(cv === 'pass' || (max === 1 && cv === 'none'))) return { ok: false, why: `cv=${cv}`, ...base };
  if (!onAllowlist(sealer)) return { ok: false, why: `sealer ${sealer} not allowlisted`, ...base };
  if (!oda) return { ok: false, why: 'no oda=1', ...base };
  return { ok: true, why: 'arc accepted', ...base };
}

/** Verifies a raw RFC 5322 message. No raw → unverified_claim (lowest). */
export async function verifyRawMessage(raw: string | undefined, resolver?: DNSResolver): Promise<MailAuthSummary & { rawSha256?: string }> {
  if (!raw || Buffer.byteLength(raw) > RAW_MIME_MAX_BYTES) {
    return { authTier: 'lowest', dkimResult: 'none', arcResult: 'none', detail: { unverified_claim: true, reason: raw ? 'raw too large' : 'no raw message' } };
  }
  let res: AuthenticateResult;
  try {
    res = await authenticate(raw, { trustReceived: true, strict: true, disableBimi: true, ...(resolver ? { resolver } : {}) });
  } catch (err: any) {
    return { authTier: 'lowest', dkimResult: 'temperror', arcResult: 'none', detail: { unverified_claim: true, error: String(err?.message || err) } };
  }
  const sigs = (res.dkim?.results || []).map((r) => ({ domain: r.signingDomain, result: r.status?.result }));
  const dkimPass = sigs.some((s) => s.result === 'pass');
  const arcResult = res.arc ? String(res.arc.status?.result || 'none') : 'none';
  const arc = arcAccepted(raw, arcResult);
  const authTier: MailAuthTier = dkimPass ? 'medium' : arc.ok ? 'low' : 'lowest';
  return {
    authTier,
    dkimResult: dkimPass ? 'pass' : sigs[0]?.result || 'none',
    arcResult,
    rawSha256: crypto.createHash('sha256').update(raw).digest('hex'),
    detail: {
      dkim: sigs,
      arc: { result: arcResult, ...arc, allowlistVersion: ARC_SEALER_ALLOWLIST_VERSION },
      dmarc: res.dmarc ? res.dmarc.status?.result : 'none',
      unverified_claim: authTier === 'lowest',
    },
  };
}

/**
 * Gmail's own delivery-time verdict: topmost Authentication-Results whose authserv-id is exactly mx.google.com.
 * Lower headers were written before Google and may be attacker-controlled. SPF is recorded but never decides.
 */
export function gmailAuthFromHeaders(authResults: string[]): MailAuthSummary {
  const top = authResults[0];
  const servId = top?.split(';')[0].trim().split(/\s+/)[0].toLowerCase();
  if (!top || servId !== 'mx.google.com') {
    return { authTier: 'unknown', dkimResult: 'none', arcResult: 'none', detail: { source: 'gmail', reason: top ? `authserv-id ${servId}` : 'no Authentication-Results' } };
  }
  const result = (k: string) => top.match(new RegExp(`\\b${k}=([a-z]+)`, 'i'))?.[1]?.toLowerCase() || 'none';
  const dkim = result('dkim');
  const dmarc = result('dmarc');
  const authTier: MailAuthTier = dkim === 'fail' || dmarc === 'fail' ? 'lowest' : dkim === 'pass' ? 'medium' : 'unknown';
  return { authTier, dkimResult: dkim, arcResult: result('arc'), detail: { source: 'gmail', dkim, dmarc, spf: result('spf'), headerD: tag(top, 'header.d') } };
}

function encryptionKey(): string {
  const key = process.env.TOKEN_ENCRYPTION_KEY;
  if (!key || key.length < 16) throw new Error('Set TOKEN_ENCRYPTION_KEY (at least 16 characters) in .env');
  return key;
}

/** Keeps the encrypted raw message for 7 days (terminal verdicts at `low` tier only), for audit. */
export async function keepRawForAudit(emailId: string, raw: string): Promise<void> {
  const keyId = activeKeyId();
  await dbRun(
    `INSERT INTO email_raw_audit (email_id, raw_enc, key_id, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT (email_id) DO NOTHING`,
    [emailId, encrypt(raw, encryptionKey(), keyId), keyId, new Date(Date.now() + RAW_AUDIT_TTL_MS).toISOString()],
  );
}

export async function purgeExpiredRawAudit(): Promise<void> {
  await dbRun(`DELETE FROM email_raw_audit WHERE expires_at < ?`, [new Date().toISOString()]);
}
