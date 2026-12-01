// Portal Sync Service — turns what the browser extension saw on a career portal into evidence.
// Certain wording is mapped by rules; anything that needs context ("Claim offer", "Offer", "Interview",
// "In process") is judged by the agent with the card text; without the agent it waits in the review queue.
import * as crypto from 'crypto';
import { dbGet, dbRun } from '../db/database';
import { generateId } from '../utils/crypto';
import { formatTenantName } from '../utils/workday-patterns';
import { notifyStatusChange, dispatch } from './notification.service';
import { applyEvidence, Evidence, EvidenceResult, AUTO_APPLY_CONFIDENCE } from './evidence.service';
import { certainPortalEvent, EventType, STATUS_LABELS, Status } from '../domain/status';
import { classifyPortalObservation, isGeminiEnabled, ClassifierUnavailable } from './gemini-classifier.service';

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
}

export interface SyncPayload {
  sourceUrl: string;
  platform: string;
  companyHint?: string;
  applications: ExtensionApplication[];
}

export type SyncAction = 'created' | 'updated' | 'duplicate' | 'recorded' | 'review_required' | 'ignored';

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
  return ({ REJECTION_RECEIVED: 'rejected', APPLICATION_WITHDRAWN: 'withdrawn', ROLE_CLOSED: 'inactive', PROCESS_ON_HOLD: 'on_hold',
    APPLICATION_SUBMITTED: 'applied', APPLICATION_UNDER_REVIEW: 'under_review' } as Record<string, string>)[ev];
}

/** Stable key of one observed row: same page + role + wording = same observation (sync is idempotent). */
export function observationKey(payload: SyncPayload, app: ExtensionApplication): string {
  let host = '';
  try { host = new URL(app.portalUrl || payload.sourceUrl).host; } catch { /* keep empty */ }
  const parts = [host, app.requisitionId || '', app.jobTitle.toLowerCase().replace(/\s+/g, ' ').trim(), app.statusRaw.trim().toLowerCase()];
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

/** One portal row → evidence events in date order (applied, interview/advance milestones, then the status). */
async function rowToEvidence(userId: string, payload: SyncPayload, app: ExtensionApplication, company?: string): Promise<Evidence[]> {
  const key = observationKey(payload, app);
  const applied = parseDateToIsoTimestamp(app.appliedDate) || undefined;
  const updated = parseDateToIsoTimestamp(app.updatedDate) || undefined;
  const base = {
    source: 'portal' as const, company, jobTitle: app.jobTitle, requisitionId: app.requisitionId, location: app.location,
    portalUrl: app.portalUrl || payload.sourceUrl, portalTenant: payload.platform ? formatTenantName(payload.platform) : undefined,
    rawStatus: app.statusRaw, appliedAt: applied,
  };
  const out: Evidence[] = [];
  if (applied) out.push({ ...base, sourceId: `${key}:applied`, event: 'APPLICATION_SUBMITTED', occurredAt: applied, evidence: `Applied ${app.appliedDate}` });
  const moved = parseDateToIsoTimestamp(app.movedForwardDate);
  if (moved) out.push({ ...base, sourceId: `${key}:moved`, event: 'STAGE_ADVANCED', occurredAt: moved, evidence: `Moved forward ${app.movedForwardDate}` });
  const interview = parseDateToIsoTimestamp(app.interviewDate);
  if (interview) out.push({ ...base, sourceId: `${key}:interview`, event: 'INTERVIEW_SCHEDULED', occurredAt: interview, evidence: `Interview ${app.interviewDate}` });

  const judged = await judgeStatus(userId, payload, app);
  const statusAt = (judged.event === 'REJECTION_RECEIVED' && parseDateToIsoTimestamp(app.rejectedDate)) || updated ||
    (judged.event === 'APPLICATION_SUBMITTED' ? applied : undefined) || new Date().toISOString();
  if (!(judged.event === 'APPLICATION_SUBMITTED' && applied)) {
    out.push({ ...base, sourceId: key, event: judged.event, occurredAt: statusAt, confidence: judged.confidence,
      evidence: judged.evidence || app.statusRaw, reason: judged.reason, modelVersion: judged.modelVersion, recordOnly: judged.recordOnly });
  }
  return out;
}

/** Applies one portal row; returns the decisive result (the status event's, else the last one's). */
async function applyRow(userId: string, payload: SyncPayload, app: ExtensionApplication, company?: string): Promise<{ r: EvidenceResult; key: string }> {
  const evidence = await rowToEvidence(userId, payload, app, company);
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
  const key = observationKey(payload, app);
  if (applicationId) {
    await dbRun(
      `INSERT INTO portal_snapshots (id, application_id, snapshot_data, verification_mode, status_detected, observation_key, captured_at)
       VALUES (?, ?, ?, 'extension', ?, ?, ?) ON CONFLICT DO NOTHING`,
      [generateId(), applicationId, JSON.stringify({ statusRaw: app.statusRaw, statusElement: app.statusElement, sourceUrl: payload.sourceUrl }).slice(0, 2000),
        decisive.newStatus || null, key, new Date().toISOString()],
    );
  }
  return { r: { ...decisive, applicationId: applicationId || decisive.applicationId }, key };
}

// ── Sync from extension ─────────────────────────────────────────
export async function syncExtensionApplications(userId: string, payload: SyncPayload): Promise<SyncResult> {
  const result: SyncResult = { matched: 0, updated: 0, unmatched: 0, newlyImported: 0, review: 0, details: [] };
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
  } catch {}
  return null;
}

export function parseDateToIsoTimestamp(rawDate?: string): string | null {
  const isoDate = parseDateToIsoDate(rawDate);
  return isoDate ? new Date(`${isoDate}T12:00:00.000Z`).toISOString() : null;
}

// ── Extension API token management ──────────────────────────────
export async function generateExtensionToken(userId: string): Promise<string> {
  const token = `jt_ext_${generateId().replace(/-/g, '')}`;
  await dbRun(
    `INSERT INTO settings (user_id, key, value, updated_at) VALUES (?, 'extension_token', ?, ?)
     ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [userId, token, new Date().toISOString()],
  );
  return token;
}

export async function validateExtensionToken(token: string): Promise<string | null> {
  if (!token || !token.startsWith('jt_ext_')) return null;
  const row = await dbGet<{ user_id: string }>(`SELECT user_id FROM settings WHERE key = 'extension_token' AND value = ?`, [token]);
  return row?.user_id || null;
}
