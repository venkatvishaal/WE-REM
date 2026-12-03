// Mail authentication tiers (§21).
// Webhook ingest: the raw MIME is verified with mailauth (real DKIM/ARC crypto); header text alone is never trusted.
// Gmail: Google already verified at delivery, so we read its own Authentication-Results (record only, never re-verify:
// re-verifying old mail fails once senders retire their DKIM selectors).
import * as crypto from 'crypto';
import { authenticate } from 'mailauth';
import type { AuthenticateResult, DNSResolver } from 'mailauth';
import { dbRun } from '../db/database';
import { activeKeyId, encrypt } from '../utils/crypto';

// `low` is kept in the vocabulary (stored rows, other sources) even though webhook verification no longer emits it.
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

export const RAW_MIME_MAX_BYTES = 1_000_000;
/** Route parser limit: 1 MB base64-encoded (~1.37 MB) plus headroom for JSON escaping of text/html fields. */
export const RAW_ENVELOPE_MAX_BYTES = 2_400_000;

// RFC 4648 §4 alphabet in 4-char groups with correct padding. Buffer.from(x, 'base64') never throws: it accepts the
// URL-safe alphabet, skips garbage and truncates, so the shape is checked first and a canonical round trip second.
const B64_SHAPE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function clientError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status, expose: true });
}

/** Strict decode of the webhook's rawBase64. Throws a 400 (exposed) on anything a DKIM body can't trust. */
export function decodeRawBase64(input: string): Buffer {
  const clean = input.replace(/[\r\n\t ]+/g, ''); // RFC 4648 allows line breaks in transport
  if (!B64_SHAPE.test(clean)) throw clientError(400, 'rawBase64 is not valid base64');
  const buf = Buffer.from(clean, 'base64');
  // 'QR==' has the right shape and decodes like 'QQ==' but has non-zero pad bits: the sender emitted garbage
  if (buf.toString('base64') !== clean) throw clientError(400, 'rawBase64 is not canonical base64');
  return buf;
}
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
export function arcAccepted(raw: string | Buffer, arcResult: string): { ok: boolean; why: string; sealer?: string; i?: number; cv?: string; oda?: boolean } {
  if (arcResult !== 'pass') return { ok: false, why: `arc=${arcResult}` };
  const fields = rawHeaderFields(typeof raw === 'string' ? raw : raw.toString('latin1'));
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
/**
 * senderIp: the sending MTA's address as reported by the relay. Not req.ip — that is the relay itself, so SPF
 * would evaluate the wrong host. Without it, trustReceived falls back to the newest Received header.
 */
export async function verifyRawMessage(raw: string | Buffer | undefined, resolver?: DNSResolver, senderIp?: string): Promise<MailAuthSummary & { rawSha256?: string; viaArc?: boolean }> {
  if (!raw || Buffer.byteLength(raw) > RAW_MIME_MAX_BYTES) {
    return { authTier: 'lowest', dkimResult: 'none', arcResult: 'none', detail: { unverified_claim: true, reason: raw ? 'raw too large' : 'no raw message' } };
  }
  let res: AuthenticateResult;
  try {
    res = await authenticate(raw, { trustReceived: true, strict: true, disableBimi: true, ...(senderIp ? { ip: senderIp } : {}), ...(resolver ? { resolver } : {}) });
  } catch (err: any) {
    return { authTier: 'lowest', dkimResult: 'temperror', arcResult: 'none', detail: { unverified_claim: true, error: String(err?.message || err) } };
  }
  // Built by hand: arc.chain is non-enumerable, and the sealed Authentication-Results header is never stored.
  const sigs = (res.dkim?.results || []).map((r) => ({
    domain: r.signingDomain, selector: r.selector, result: r.status?.result, warnings: r.status?.warnings,
  }));
  // Signatures past mailauth's cap (maxSignatures=20) come back `neutral`, unverified: never read that as a pass.
  // The newest ARC-Message-Signature is exempt from the cap, so the ARC verdict is unaffected.
  const capNeutral = sigs.filter((s) => s.result === 'neutral').length;
  const dkimFail = sigs.some((s) => s.result === 'fail' || s.result === 'permerror');
  const dkimPass = !capNeutral && !dkimFail && sigs.some((s) => s.result === 'pass');
  const arcResult = res.arc ? String(res.arc.status?.result || 'none') : 'none';
  const sealErrors = res.arc ? res.arc.sealErrors || [] : [];
  const arc = arcAccepted(raw, arcResult);
  if (capNeutral) console.warn(`[MailAuth] dkim.cap_neutral=${capNeutral} (${sigs.length} DKIM-Signature fields)`);
  // A trusted sealer with oda=1 certifies it authenticated the origin, so it stands in for a DKIM signature that
  // forwarding broke (body mangling, retired selector): trusted ARC is `medium` whatever the original DKIM says.
  const trustedArc = arc.ok && !sealErrors.length;
  // The AMS is exempt from the signature cap, so capped-neutral DKIM with trusted ARC still holds: only without ARC is it lowest.
  const authTier: MailAuthTier = dkimPass || trustedArc ? 'medium' : 'lowest';
  return {
    authTier,
    dkimResult: dkimPass ? 'pass' : dkimFail ? 'fail' : sigs[0]?.result || 'none',
    arcResult,
    rawSha256: crypto.createHash('sha256').update(raw).digest('hex'),
    viaArc: authTier === 'medium' && !dkimPass,
    detail: {
      // SPF is recorded, never enforced. senderIp is unauthenticated relay input; without it mailauth may find no IP
      // at all (non-standard Received `from` clause), so an empty SPF is stored as null, never read as a pass.
      // No client-ip = mailauth had nothing to evaluate (it reports temperror): store null, not that.
      spf: res.spf && res.spf['client-ip'] ? res.spf.status?.result ?? null : null,
      spfIpSource: !(res.spf && res.spf['client-ip']) ? 'none' : senderIp ? 'relay-unverified' : 'received-header',
      dkim: sigs,
      dkimCapNeutral: capNeutral,
      arc: {
        result: arcResult, ...arc, allowlistVersion: ARC_SEALER_ALLOWLIST_VERSION,
        // shouldSeal keeps a broken chain distinguishable from an absent one; warnings carry non-strict leniencies
        shouldSeal: res.arc ? res.arc.status?.shouldSeal : undefined,
        sealErrors,
        warnings: res.arc ? res.arc.warnings : undefined,
        chain: res.arc ? (res.arc.chain || []).map((c) => ({ i: c.i, ams: c.messageSignature?.status?.result })) : [],
      },
      dmarc: res.dmarc ? { status: res.dmarc.status?.result, policy: (res.dmarc as any).policy } : 'none',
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
    return { authTier: 'unknown', dkimResult: 'none', arcResult: 'none', detail: { source: 'gmail', reason: top ? `authserv-id ${servId}` : 'no Authentication-Results', spf: null, spfIpSource: 'none' } };
  }
  const result = (k: string) => top.match(new RegExp(`\\b${k}=([a-z]+)`, 'i'))?.[1]?.toLowerCase() || 'none';
  const dkim = result('dkim');
  const dmarc = result('dmarc');
  const authTier: MailAuthTier = dkim === 'fail' || dmarc === 'fail' ? 'lowest' : dkim === 'pass' ? 'medium' : 'unknown';
  return { authTier, dkimResult: dkim, arcResult: result('arc'), detail: {
    source: 'gmail', dkim, dmarc, headerD: tag(top, 'header.d'),
    // Google's own delivery-time SPF (it saw the connecting IP). Recorded, never enforced; absent = null, not 'none'.
    spf: /\bspf=/i.test(top) ? result('spf') : null,
    spfIpSource: /\bspf=/i.test(top) ? 'google-delivery' : 'none',
  } };
}

function encryptionKey(): string {
  const key = process.env.TOKEN_ENCRYPTION_KEY;
  if (!key || key.length < 16) throw new Error('Set TOKEN_ENCRYPTION_KEY (at least 16 characters) in .env');
  return key;
}

/** Keeps the encrypted raw message for 7 days (terminal verdicts whose trust rests on ARC alone), for audit. */
export async function keepRawForAudit(emailId: string, raw: string | Buffer): Promise<void> {
  const keyId = activeKeyId();
  await dbRun(
    `INSERT INTO email_raw_audit (email_id, raw_enc, key_id, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT (email_id) DO NOTHING`,
    // stored as base64 of the exact bytes, so 8-bit bodies survive the round trip
    [emailId, encrypt(Buffer.from(raw).toString('base64'), encryptionKey(), keyId), keyId, new Date(Date.now() + RAW_AUDIT_TTL_MS).toISOString()],
  );
}

export async function purgeExpiredRawAudit(): Promise<void> {
  await dbRun(`DELETE FROM email_raw_audit WHERE expires_at < ?`, [new Date().toISOString()]);
}
