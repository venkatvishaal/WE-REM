// Portal Sync Service — turns what the browser extension saw on a career portal into evidence.
// Certain wording is mapped by rules; anything that needs context ("Claim offer", "Offer", "Interview",
// "In process") is judged by the agent with the card text; without the agent it waits in the review queue.
import * as crypto from 'crypto';
import { dbAll, dbGet, dbRun } from '../db/database';
import { generateId } from '../utils/crypto';
import { formatTenantName } from '../utils/workday-patterns';
import { notifyStatusChange, dispatch } from './notification.service';
import { applyEvidence, Evidence, EvidenceResult, queueReview, AUTO_APPLY_CONFIDENCE } from './evidence.service';
import { certainPortalEvent, EventType, EVENT_TO_STATUS, isTerminal, STATUS_LABELS, Status } from '../domain/status';
import { classifyPortalObservation, isGeminiEnabled, ClassifierUnavailable } from './gemini-classifier.service';
import { getSetting, setSetting } from './user.service';

// ── Types ──────────────────────────────────────────────────────
export interface ExtensionApplication {
  jobTitle: string;
  requisitionId?: string;
  statusRaw: string;
  normalizedStatus?: string;
  /** Which kind of element the status text came from; buttons/links are actions, not statuses. */
  statusElement?: 'status_field' | 'badge' | 'button' | 'link' | 'text';
  /** Visible text of the card/row (≤1500 chars) so the agent can judge wording in context. */
  context?: string;
  appliedDate?: string;
  updatedDate?: string;
  movedForwardDate?: string;
  interviewDate?: string;
  rejectedDate?: string;
  location?: string;
  portalUrl?: string;
  /** 8.4 Exact vs heuristic column mapping confidence; non-exact holds extracted dates for review. */
  headerConfidence?: 'exact' | 'inferred' | 'none';
}

export interface SyncPayload {
  sourceUrl: string;
  platform: string;
  companyHint?: string;
  applications: ExtensionApplication[];
}

export type SyncAction = 'created' | 'updated' | 'duplicate' | 'recorded' | 'review_required' | 'ignored' | 'held';

export interface SyncResult {
  matched: number;
  updated: number;
  unmatched: number;
  newlyImported: number;
  review: number;
  details: Array<{
    jobTitle: string;
    action: SyncAction;
    previousStatus?: string;
    newStatus?: string;
    statusRaw?: string;
    reason?: string;
  }>;
}

// ── Status wording ─────────────────────────────────────────────
/** Rule-only reading of portal wording (certain cases only); used by /normalize-status and tests. */
export function normalizePortalStatus(rawText: string): string | undefined {
  const ev = certainPortalEvent(rawText);
  if (ev === null) return 'not_a_status';
  if (!ev) return undefined;
  return ({
    REJECTION_RECEIVED: 'rejected', APPLICATION_WITHDRAWN: 'withdrawn', ROLE_CLOSED: 'role_closed', PROCESS_ON_HOLD: 'on_hold',
    APPLICATION_SUBMITTED: 'applied', APPLICATION_UNDER_REVIEW: 'under_review'
  } as Record<string, string>)[ev];
}

/**
 * 8.5 Semantic key of one observed row: app/header identity + canonical event + date bucket.
 * Wording tweaks that map to the same canonical event in the same date bucket dedupe cleanly;
 * real milestone/status progressions produce new semantic observations.
 */
export function observationKey(
  payload: SyncPayload,
  app: ExtensionApplication,
  canonicalEvent = 'STATUS_UNCLEAR',
  appId?: string,
): string {
  let host = '';
  try { host = new URL(app.portalUrl || payload.sourceUrl).host; } catch { /* keep empty */ }
  const dateBucket =
    parseDateToIsoDate(app.rejectedDate) ||
    parseDateToIsoDate(app.interviewDate) ||
    parseDateToIsoDate(app.movedForwardDate) ||
    parseDateToIsoDate(app.updatedDate) ||
    parseDateToIsoDate(app.appliedDate) ||
    'undated';
  const identity = appId || [host, app.requisitionId || '', app.jobTitle.toLowerCase().replace(/\s+/g, ' ').trim()].join('|');
  const parts = [identity, canonicalEvent, dateBucket];
  return 'portal:' + crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 24);
}

interface Judged { event: EventType; confidence?: number; evidence?: string; reason?: string; modelVersion?: string; recordOnly?: boolean }

/** Decides what the status text means: rules when certain, the agent when it needs context, review otherwise. */
async function judgeStatus(userId: string, payload: SyncPayload, app: ExtensionApplication): Promise<Judged> {
  const isAction = app.statusElement === 'button' || app.statusElement === 'link';
  const certain = certainPortalEvent(app.statusRaw, { isAction });
  if (certain) return { event: certain, evidence: app.statusRaw, reason: 'Portal status field' };

  if (isGeminiEnabled()) {
    try {
      const v = await classifyPortalObservation({
        userId, pageUrl: app.portalUrl || payload.sourceUrl, platform: payload.platform, company: payload.companyHint,
        jobTitle: app.jobTitle, rawStatus: app.statusRaw, statusElement: app.statusElement, context: app.context,
      });
      if (v) {
        return {
          event: v.event, confidence: v.confidence, evidence: v.evidence.map((e) => e.text).join(' · '),
          reason: v.downgraded ? `${v.reason} [${v.downgraded}]` : v.reason, modelVersion: `${v.model}/${v.promptVersion}`,
        };
      }
    } catch (err) {
      if (!(err instanceof ClassifierUnavailable)) throw err;
      // fall through: no guessing while the agent is down
    }
  }
  // A button/promo ("Claim offer") on a listed application only records the row; real ambiguity goes to review
  if (certain === null) return { event: 'STATUS_UNCLEAR', recordOnly: true, reason: `"${app.statusRaw}" is an action or promotion, not a status` };
  return { event: 'STATUS_UNCLEAR', reason: `Portal wording "${app.statusRaw}" needs a decision` };
}

/** One portal row → evidence events in date order, enforcing headerConfidence gates on dates AND status (§8.4, §27). */
async function rowToEvidence(
  userId: string,
  payload: SyncPayload,
  app: ExtensionApplication,
  company?: string,
): Promise<{ evidence: Evidence[]; key: string; holdDatesForReview: boolean; gateStatusReason?: string; judged: Judged }> {
  const judged = await judgeStatus(userId, payload, app);
  const key = observationKey(payload, app, judged.event);
  const conf = app.headerConfidence;
  const datesUncertain = conf === 'inferred' || conf === 'none';
  const hasExtractedDates = Boolean(
    app.appliedDate || app.updatedDate || app.movedForwardDate || app.interviewDate || app.rejectedDate,
  );
  const holdDatesForReview = datesUncertain && hasExtractedDates;

  const proposedStatus = EVENT_TO_STATUS[judged.event];
  const isTerminalJudged = Boolean(proposedStatus && isTerminal(proposedStatus));
  // 27 Gate status too: 'none' holds ALL status writes for Review; 'inferred' permits non-terminals but holds terminals
  let gateStatusReason: string | undefined;
  if (conf === 'none' && !judged.recordOnly) {
    gateStatusReason = `Portal header confidence is "none" — status "${app.statusRaw}" held for Review`;
  } else if (conf === 'inferred' && isTerminalJudged) {
    gateStatusReason = `Terminal portal status "${app.statusRaw}" requires exact header confidence (got "inferred")`;
  }

  const applied = holdDatesForReview ? undefined : (parseDateToIsoTimestamp(app.appliedDate) || undefined);
  const updated = holdDatesForReview ? undefined : (parseDateToIsoTimestamp(app.updatedDate) || undefined);
  const base = {
    source: 'portal' as const, company, jobTitle: app.jobTitle, requisitionId: app.requisitionId, location: app.location,
    portalUrl: app.portalUrl || payload.sourceUrl, portalTenant: payload.platform ? formatTenantName(payload.platform) : undefined,
    rawStatus: app.statusRaw, appliedAt: applied,
  };
  const out: Evidence[] = [];
  if (applied) out.push({ ...base, sourceId: `${key}:applied`, event: 'APPLICATION_SUBMITTED', occurredAt: applied, evidence: `Applied ${app.appliedDate}` });
  const moved = holdDatesForReview ? undefined : parseDateToIsoTimestamp(app.movedForwardDate);
  if (moved) out.push({ ...base, sourceId: `${key}:moved`, event: 'STAGE_ADVANCED', occurredAt: moved, evidence: `Moved forward ${app.movedForwardDate}` });
  const interview = holdDatesForReview ? undefined : parseDateToIsoTimestamp(app.interviewDate);
  if (interview) out.push({ ...base, sourceId: `${key}:interview`, event: 'INTERVIEW_SCHEDULED', occurredAt: interview, evidence: `Interview ${app.interviewDate}` });

  const statusAt = (judged.event === 'REJECTION_RECEIVED' && !holdDatesForReview && parseDateToIsoTimestamp(app.rejectedDate)) || updated ||
    (judged.event === 'APPLICATION_SUBMITTED' ? applied : undefined) || new Date().toISOString();
  if (!(judged.event === 'APPLICATION_SUBMITTED' && applied) && !gateStatusReason) {
    out.push({
      ...base, sourceId: key, event: judged.event, occurredAt: statusAt, confidence: judged.confidence,
      evidence: judged.evidence || app.statusRaw, reason: judged.reason, modelVersion: judged.modelVersion, recordOnly: judged.recordOnly
    });
  }
  return { evidence: out, key, holdDatesForReview, gateStatusReason, judged };
}

/** Applies one portal row; returns the decisive result (the status event's, else the last one's). */
async function applyRow(userId: string, payload: SyncPayload, app: ExtensionApplication, company?: string): Promise<{ r: EvidenceResult; key: string }> {
  const { evidence, key, holdDatesForReview, gateStatusReason, judged } = await rowToEvidence(userId, payload, app, company);
  let decisive: EvidenceResult = { result: 'ignored', statusChanged: false };
  let applicationId: string | undefined;
  let created = false;
  for (const ev of evidence) {
    const r = await applyEvidence(userId, applicationId ? { ...ev, applicationId } : ev);
    if (r.applicationId) applicationId = r.applicationId;
    if (r.result === 'created') created = true;
    if (r.result !== 'duplicate' || decisive.result === 'ignored') decisive = r;
  }
  if (created && decisive.result !== 'review_required') decisive = { ...decisive, result: 'created', applicationId };

  if (gateStatusReason) {
    const reviewId = await queueReview(
      userId,
      {
        source: 'portal',
        sourceId: `${key}#gated`,
        event: judged.event,
        company,
        jobTitle: app.jobTitle,
        requisitionId: app.requisitionId,
        portalUrl: app.portalUrl || payload.sourceUrl,
        rawStatus: app.statusRaw,
        occurredAt: new Date().toISOString(),
        appliedAt: parseDateToIsoTimestamp(app.appliedDate) || undefined,
        evidence: judged.evidence || app.statusRaw,
        reason: gateStatusReason,
        applicationId,
      },
      'header_uncertain',
      applicationId,
    );
    decisive = { result: 'review_required', applicationId, statusChanged: false, reviewId };
  } else if (holdDatesForReview) {
    await queueReview(
      userId,
      {
        source: 'portal',
        sourceId: `${key}#dates`,
        event: 'USER_CORRECTION',
        company,
        jobTitle: app.jobTitle,
        requisitionId: app.requisitionId,
        portalUrl: app.portalUrl || payload.sourceUrl,
        occurredAt: new Date().toISOString(),
        appliedAt: parseDateToIsoTimestamp(app.appliedDate) || undefined,
        evidence: [app.appliedDate && `Applied: ${app.appliedDate}`, app.updatedDate && `Updated: ${app.updatedDate}`, app.rejectedDate && `Rejected: ${app.rejectedDate}`].filter(Boolean).join(' · '),
        reason: `Header mapping confidence is "${app.headerConfidence}" — confirm extracted portal dates`,
        applicationId,
      },
      'header_uncertain',
      applicationId,
    );
  }

  if (applicationId) {
    await dbRun(
      `INSERT INTO portal_snapshots (id, application_id, snapshot_data, verification_mode, status_detected, observation_key, captured_at)
       VALUES (?, ?, ?, 'extension', ?, ?, ?) ON CONFLICT DO NOTHING`,
      [generateId(), applicationId, JSON.stringify({ statusRaw: app.statusRaw, statusElement: app.statusElement, sourceUrl: payload.sourceUrl, headerConfidence: app.headerConfidence }).slice(0, 2000),
      decisive.newStatus || null, key, new Date().toISOString()],
    );
  }
  return { r: { ...decisive, applicationId: applicationId || decisive.applicationId }, key };
}

// ── Shape check ────────────────────────────────────────────────
// A detector that misreads a portal returns plausible-looking wrong rows, and those would become the new truth
// (and future match keys) without anyone noticing. Each page's last accepted row set is kept per exact URL
// (tabs like ?tab=inactive are different pages); a sync that keeps under half of it is held for review.
const rowIdentity = (app: Pick<ExtensionApplication, 'requisitionId' | 'jobTitle'>) =>
  app.requisitionId?.trim().toLowerCase() || app.jobTitle.toLowerCase().replace(/\s+/g, ' ').trim();

function shapeKey(sourceUrl: string): string | undefined {
  try {
    const u = new URL(sourceUrl);
    u.hash = '';
    return `portal_shape:${crypto.createHash('sha1').update(u.toString()).digest('hex').slice(0, 20)}`;
  } catch {
    return undefined;
  }
}

export function shapeChanged(before: string[], incoming: string[]): boolean {
  if (before.length < 2) return false;
  const now = new Set(incoming);
  return before.filter((id) => now.has(id)).length * 2 < before.length;
}

// ── Sync from extension ─────────────────────────────────────────
export async function syncExtensionApplications(userId: string, payload: SyncPayload, opts: { trustShape?: boolean } = {}): Promise<SyncResult> {
  const result: SyncResult = { matched: 0, updated: 0, unmatched: 0, newlyImported: 0, review: 0, details: [] };
  const rows = payload.applications.slice(0, 200).filter((app) => app?.jobTitle && typeof app.statusRaw === 'string');
  const incoming = [...new Set(rows.map(rowIdentity))].sort();
  const key = shapeKey(payload.sourceUrl);
  if (key && !opts.trustShape) {
    const before: string[] = JSON.parse((await getSetting(userId, key)) || '[]');
    if (shapeChanged(before, incoming)) {
      const kept = before.filter((id) => incoming.includes(id)).length;
      await queueReview(userId, {
        source: 'portal',
        sourceId: `shape:${key}:${crypto.createHash('sha1').update(incoming.join('|')).digest('hex').slice(0, 12)}`,
        event: 'STATUS_UNCLEAR',
        company: payload.companyHint,
        portalUrl: payload.sourceUrl,
        occurredAt: new Date().toISOString(),
        reason: `Portal page changed shape: ${incoming.length} rows, ${kept} of ${before.length} match what we saw before`,
        syncPayload: payload,
        shapeBefore: before,
        shapeIncoming: incoming,
      } as Evidence, 'portal_shape_changed');
      result.review = 1;
      result.details = rows.map((app) => ({ jobTitle: app.jobTitle, action: 'held' as SyncAction, statusRaw: app.statusRaw, reason: 'page changed shape; waiting for your review' }));
      return result;
    }
  }
  if (key && incoming.length) await setSetting(userId, key, JSON.stringify(incoming));
  for (const app of payload.applications.slice(0, 200)) {
    if (!app?.jobTitle || typeof app.statusRaw !== 'string') continue;
    const { r } = await applyRow(userId, payload, app, payload.companyHint?.trim() || undefined);
    const action: SyncAction = r.result;
    if (action === 'created') result.newlyImported++;
    else if (action === 'updated') { result.updated++; result.matched++; }
    else if (action === 'recorded' || action === 'duplicate') result.matched++;
    else if (action === 'review_required') result.review++;
    else result.unmatched++;
    result.details.push({
      jobTitle: app.jobTitle, action, statusRaw: app.statusRaw,
      previousStatus: r.previousStatus, newStatus: r.newStatus,
    });

    if (r.applicationId && action === 'updated' && r.statusChanged && r.previousStatus && r.newStatus) {
      const row = await dbGet<{ company_name: string }>('SELECT company_name FROM applications WHERE id = ?', [r.applicationId]);
      await notifyStatusChange(userId, r.applicationId, row?.company_name || payload.companyHint || '', app.jobTitle, r.previousStatus, r.newStatus);
    }
    if (r.applicationId && action === 'created') {
      await dispatch(userId, {
        applicationId: r.applicationId, type: 'status_change', title: 'New application from portal',
        body: `${app.jobTitle} — ${STATUS_LABELS[(r.newStatus || 'applied') as Status]} (${payload.platform})`,
      });
    }
  }
  await dbRun(
    `INSERT INTO sync_log (id, user_id, sync_type, status, apps_created, apps_updated, completed_at) VALUES (?, ?, 'extension', 'success', ?, ?, ?)`,
    [generateId(), userId, result.newlyImported, result.updated, new Date().toISOString()],
  );
  return result;
}

/** Manual import of one row from the popup; idempotent (same row twice = duplicate, not a second application). */
export async function importExtensionApplication(
  userId: string,
  data: ExtensionApplication & { companyName: string },
): Promise<{ applicationId?: string; action: SyncAction }> {
  const payload: SyncPayload = { sourceUrl: data.portalUrl || '', platform: 'extension', companyHint: data.companyName, applications: [data] };
  const { r } = await applyRow(userId, payload, data, data.companyName?.trim() || undefined);
  return { applicationId: r.applicationId, action: r.result };
}

export function parseDateToIsoDate(rawDate?: string): string | null {
  if (!rawDate) return null;
  const trimmed = rawDate.replace(/(\d+)(st|nd|rd|th)\b/gi, '$1').trim();
  const dmy = trimmed.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/);
  if (dmy) {
    const p1 = Number(dmy[1]);
    const p2 = Number(dmy[2]);
    const year = Number(dmy[3]);
    // DD-MM-YYYY / DD/MM/YYYY unless second segment > 12 (MM/DD/YYYY)
    const [day, month] = p1 > 12 ? [p1, p2] : p2 > 12 ? [p2, p1] : [p1, p2];
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }
  try {
    const withYear = /\d{4}/.test(trimmed) ? trimmed : `${trimmed}, ${new Date().getFullYear()}`;
    const parsedMs = /^\d{4}-\d{2}-\d{2}$/.test(withYear)
      ? Date.parse(`${withYear}T12:00:00Z`)
      : Date.parse(`${withYear} 12:00:00 UTC`);
    const d = new Date(Number.isNaN(parsedMs) ? withYear : parsedMs);
    if (!isNaN(d.getTime())) {
      return d.toISOString().slice(0, 10);
    }
  } catch { }
  return null;
}

export function parseDateToIsoTimestamp(rawDate?: string): string | null {
  const isoDate = parseDateToIsoDate(rawDate);
  return isoDate ? new Date(`${isoDate}T12:00:00.000Z`).toISOString() : null;
}

// ── Extension pairing & per-device API tokens (§8.2-8.3, §29) ────
const TOKEN_TTL_DAYS = 90;
const PAIRING_TTL_MS = 10 * 60 * 1000;
const CROCKFORD_B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const hashToken = (t: string) => crypto.createHash('sha256').update(t).digest('hex');

function randomCrockfordCode(length = 8): string {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) out += CROCKFORD_B32[bytes[i] % 32];
  return out;
}

function normalizeCrockfordInput(raw: string): string {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
}

export async function createPairingCode(userId: string, deviceId?: string, label?: string): Promise<{ code: string; expiresAt: string }> {
  const code = randomCrockfordCode(8);
  const codeHash = hashToken(code);
  const expiresAt = new Date(Date.now() + PAIRING_TTL_MS).toISOString();
  await dbRun(
    `INSERT INTO pairing_codes (code, code_hash, user_id, device_id, label, expires_at) VALUES (?, ?, ?, ?, ?, ?)`,
    [codeHash, codeHash, userId, deviceId || null, label || 'Chrome Extension', expiresAt],
  );
  return { code, expiresAt };
}

export async function issueExtensionTokenForDevice(
  userId: string,
  deviceId = 'default',
  label = 'Chrome Extension',
): Promise<{ id: string; token: string; deviceId: string; label: string; issuedAt: string; expiresAt: string }> {
  const id = generateId();
  const token = `jt_ext_${crypto.randomBytes(24).toString('hex')}`;
  const issuedAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + TOKEN_TTL_DAYS * 24 * 3600 * 1000).toISOString();
  await dbRun(
    `INSERT INTO extension_tokens (id, user_id, device_id, label, token_hash, issued_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [id, userId, deviceId, label, hashToken(token), issuedAt, expiresAt],
  );
  return { id, token, deviceId, label, issuedAt, expiresAt };
}

export type PairingExchangeResult =
  | { ok: true; token: string; userId: string; deviceId: string; issuedAt: string; expiresAt: string }
  | { ok: false; status: 401 | 409; error: string };

export async function exchangePairingCode(
  code: string,
  deviceId = 'chrome-ext',
  label = 'Chrome Extension',
  meta: { ipAddress?: string; userAgent?: string } = {},
): Promise<PairingExchangeResult> {
  const cleanCode = normalizeCrockfordInput(code);
  if (!cleanCode) return { ok: false, status: 401, error: 'Invalid or expired pairing code' };
  const codeHash = hashToken(cleanCode);
  const now = new Date().toISOString();

  // 29 Atomic single-use consume; logs IP and UA on redemption
  const consumed = await dbGet<{ user_id: string; device_id: string | null; label: string | null }>(
    `UPDATE pairing_codes
     SET consumed_at = ?, used_at = ?, ip_address = ?, user_agent = ?
     WHERE COALESCE(code_hash, code) = ? AND consumed_at IS NULL AND used_at IS NULL AND expires_at > ?
     RETURNING user_id, device_id, label`,
    [now, now, meta.ipAddress || null, (meta.userAgent || '').slice(0, 240) || null, codeHash, now],
  );

  if (!consumed) {
    const existing = await dbGet<{ consumed_at: string | null; used_at: string | null }>(
      `SELECT consumed_at, used_at FROM pairing_codes WHERE COALESCE(code_hash, code) = ?`,
      [codeHash],
    );
    if (existing && (existing.consumed_at || existing.used_at)) {
      return { ok: false, status: 409, error: 'Pairing code has already been redeemed' };
    }
    return { ok: false, status: 401, error: 'Invalid or expired pairing code' };
  }

  console.info(
    `[ExtensionAuth] Pairing code redeemed for user=${consumed.user_id} device=${deviceId || consumed.device_id || 'chrome-ext'} ua="${(meta.userAgent || '').slice(0, 120)}"`,
  );
  const issued = await issueExtensionTokenForDevice(
    consumed.user_id,
    deviceId || consumed.device_id || 'chrome-ext',
    label || consumed.label || 'Chrome Extension',
  );
  return { ok: true, ...issued, userId: consumed.user_id };
}

export async function generateExtensionToken(userId: string, deviceId = 'web-generated', label = 'Manual Token'): Promise<string> {
  const issued = await issueExtensionTokenForDevice(userId, deviceId, label);
  return issued.token;
}

export async function validateExtensionAuth(token: string): Promise<{ userId: string; deviceId: string; tokenId: string } | null> {
  if (!token || !token.startsWith('jt_ext_')) return null;
  const now = new Date().toISOString();
  const row = await dbGet<{ id: string; user_id: string; device_id: string }>(
    `SELECT id, user_id, device_id FROM extension_tokens WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?`,
    [hashToken(token), now],
  );
  if (row) {
    await dbRun(`UPDATE extension_tokens SET last_used_at = ? WHERE id = ?`, [now, row.id]).catch(() => { });
    return { userId: row.user_id, deviceId: row.device_id, tokenId: row.id };
  }
  // Legacy fallback for pre-migration tokens in settings
  const legacy = await dbGet<{ user_id: string }>(`SELECT user_id FROM settings WHERE key = 'extension_token' AND value = ?`, [token]);
  return legacy ? { userId: legacy.user_id, deviceId: 'legacy', tokenId: 'legacy' } : null;
}

export async function validateExtensionToken(token: string): Promise<string | null> {
  return (await validateExtensionAuth(token))?.userId || null;
}

export function listExtensionTokens(userId: string) {
  return dbAll<{ id: string; device_id: string; label: string; issued_at: string; expires_at: string; revoked_at: string | null; last_used_at: string | null }>(
    `SELECT id, device_id, label, issued_at, expires_at, revoked_at, last_used_at
     FROM extension_tokens WHERE user_id = ? ORDER BY issued_at DESC`,
    [userId],
  );
}

export async function revokeExtensionToken(userId: string, tokenId: string): Promise<boolean> {
  const existing = await dbGet<{ id: string }>(`SELECT id FROM extension_tokens WHERE id = ? AND user_id = ?`, [tokenId, userId]);
  if (!existing) return false;
  await dbRun(`UPDATE extension_tokens SET revoked_at = ? WHERE id = ? AND user_id = ?`, [new Date().toISOString(), tokenId, userId]);
  return true;
}
