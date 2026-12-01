// The single writer of application status and dates (PRD 7.1 steps 5-10).
// Email rules, the Gemini agent, the browser extension and manual edits all send evidence here.
import { dbAll, dbGet, dbRun, dbTx } from '../db/database';
import { generateId } from '../utils/crypto';
import {
  EventType, Status, isEventType, toStatus, nextStatus, responseTypeOf,
  EVENT_TO_STATUS, EVENT_KEY, SUBMISSION_EVENTS, PROGRESSION_EVENTS, STATUS_LABELS,
} from '../domain/status';

export type EvidenceSource = 'email' | 'agent' | 'portal' | 'user';

export interface Evidence {
  source: EvidenceSource;
  /** Stable ID of the evidence (Gmail message row ID, portal observation key, …); dedupes repeats. */
  sourceId: string;
  event: EventType;
  /** Explicit status for USER_CORRECTION. */
  status?: Status;
  company?: string;
  jobTitle?: string;
  requisitionId?: string;
  portalUrl?: string;
  portalTenant?: string;
  threadId?: string;
  location?: string;
  /** When the event happened (email received time, portal date, …). */
  occurredAt: string;
  /** An explicitly stated application date (portal "Applied on", email "you applied on …"). */
  appliedAt?: string;
  evidence?: string;
  reason?: string;
  /** 0-1 for model or fuzzy decisions; undefined = deterministic rule/user. */
  confidence?: number;
  modelVersion?: string;
  rawStatus?: string;
  subject?: string;
  /** Link to this application directly (review queue, manual edit). */
  applicationId?: string;
  /** STATUS_UNCLEAR that only adds a timeline entry to a matched application (no review item, never creates). */
  recordOnly?: boolean;
  /** The user chose "create a new application" in the review queue: skip matching. */
  forceNew?: boolean;
}

export type EvidenceResult = {
  result: 'created' | 'updated' | 'duplicate' | 'recorded' | 'review_required' | 'ignored';
  applicationId?: string;
  previousStatus?: Status;
  newStatus?: Status;
  statusChanged: boolean;
  reviewId?: string;
};

export const AUTO_APPLY_CONFIDENCE = 0.9;
export const REVIEW_CONFIDENCE = 0.65;
export const GENERIC_TITLE = 'Position Applied';
const ACK_MERGE_WINDOW_MS = 7 * 24 * 3600 * 1000;
const REAPPLY_AFTER_MS = 30 * 24 * 3600 * 1000;
const CLOSED: Status[] = ['rejected', 'withdrawn', 'inactive'];

// ── Matching helpers ───────────────────────────────────────────
const normTitle = (s: string) => s.toLowerCase().replace(/\brole\b|\bposition\b/g, '').replace(/[^a-z0-9]/g, '');

export function titleSimilarity(a: string, b: string): number {
  const words = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 1));
  const wa = words(a), wb = words(b);
  if (!wa.size || !wb.size) return 0;
  let common = 0;
  for (const w of wa) if (wb.has(w)) common++;
  return (2 * common) / (wa.size + wb.size);
}

const hostOf = (url?: string) => { try { return url ? new URL(url).host.toLowerCase() : ''; } catch { return ''; } };
const isCandidateHome = (u?: string | null) => !!u && /\/userHome$|\/my-applications\//.test(u);

type App = Record<string, any>;

/**
 * Finds the application this evidence belongs to (PRD 8.1 order). `weak` = matched on company alone
 * while several applications are open at that company, so the user should confirm the link.
 */
export async function findMatch(userId: string, ev: Evidence): Promise<{ app?: App; weak: boolean }> {
  const one = (sql: string, params: any[]) => dbGet<App>(sql, params);
  if (ev.forceNew) return { weak: false };

  if (ev.applicationId) return { app: await one('SELECT * FROM applications WHERE id = ? AND user_id = ?', [ev.applicationId, userId]), weak: false };

  // Gmail thread already linked to an application
  if (ev.threadId) {
    const byThread = await one(
      `SELECT a.* FROM email_messages e JOIN applications a ON a.id = e.application_id
       WHERE e.user_id = ? AND e.thread_id = ? AND a.user_id = ? ORDER BY e.received_at DESC LIMIT 1`,
      [userId, ev.threadId, userId],
    );
    if (byThread) return { app: byThread, weak: false };
  }

  if (ev.requisitionId) {
    const byReq = await dbAll<App>('SELECT * FROM applications WHERE user_id = ? AND requisition_id = ?', [userId, ev.requisitionId]);
    const sameCompany = ev.company ? byReq.filter((a) => a.company_name.toLowerCase() === ev.company!.toLowerCase()) : byReq;
    if (sameCompany.length) return { app: sameCompany[0], weak: false };
    if (byReq.length === 1 && ev.source === 'portal') return { app: byReq[0], weak: false };
  }

  const hasTitle = !!ev.jobTitle && ev.jobTitle !== GENERIC_TITLE;

  // Portal page: same portal host + similar title
  const host = hostOf(ev.portalUrl);
  if (ev.source === 'portal' && host && hasTitle) {
    const sameHost = (await dbAll<App>('SELECT * FROM applications WHERE user_id = ? AND portal_url LIKE ?', [userId, `%${host}%`]))
      .map((a) => ({ a, s: titleSimilarity(a.job_title, ev.jobTitle!) }))
      .filter((x) => x.s >= 0.75)
      .sort((x, y) => y.s - x.s);
    if (sameHost.length) return { app: sameHost[0].a, weak: false };
  }

  const apps = ev.company
    ? await dbAll<App>('SELECT * FROM applications WHERE user_id = ? AND lower(company_name) = lower(?) ORDER BY last_activity_at DESC', [userId, ev.company])
    : [];

  if (!apps.length) {
    // Portal pages without a reliable company: one clearly matching title across all applications
    if (ev.source === 'portal' && hasTitle) {
      const all = (await dbAll<App>('SELECT * FROM applications WHERE user_id = ?', [userId]))
        .map((a) => ({ a, s: titleSimilarity(a.job_title, ev.jobTitle!) }))
        .filter((x) => x.s >= 0.85);
      if (all.length === 1) return { app: all[0].a, weak: false };
    }
    return { weak: false };
  }

  const isAck = SUBMISSION_EVENTS.has(ev.event);
  const t = Date.parse(ev.appliedAt || ev.occurredAt);

  if (hasTitle) {
    const evNorm = normTitle(ev.jobTitle!);
    // A fresh acknowledgement for the same title >30 days later, or after a closed outcome, is a re-application
    const byTitle = apps.find((a) => {
      const appNorm = normTitle(String(a.job_title));
      const same = String(a.job_title).toLowerCase() === ev.jobTitle!.toLowerCase() ||
        (!isAck && !!evNorm && !!appNorm && (appNorm === evNorm || appNorm.includes(evNorm) || evNorm.includes(appNorm))) ||
        (ev.source === 'portal' && titleSimilarity(a.job_title, ev.jobTitle!) >= 0.75);
      return same && (!isAck || (!CLOSED.includes(a.status) && Math.abs(Date.parse(a.applied_at) - t) <= REAPPLY_AFTER_MS));
    });
    if (byTitle) return { app: byTitle, weak: false };

    if (!isAck) {
      // A role-specific update also fills an open placeholder ("Position Applied") at the same company
      const placeholder = apps.find((a) => !CLOSED.includes(a.status) && a.job_title === GENERIC_TITLE &&
        !(ev.requisitionId && a.requisition_id && a.requisition_id !== ev.requisitionId));
      if (placeholder) return { app: placeholder, weak: false };
    }
  }

  if (isAck) {
    // Duplicate confirmation of an application from the last 7 days
    const dup = apps.find((a) => Math.abs(Date.parse(a.applied_at) - t) <= ACK_MERGE_WINDOW_MS &&
      (!hasTitle || a.job_title === GENERIC_TITLE) &&
      !(ev.requisitionId && a.requisition_id && a.requisition_id !== ev.requisitionId));
    return { app: dup, weak: false };
  }

  // Applied-date proximity for portal rows (same company, within 3 days)
  if (ev.source === 'portal' && ev.appliedAt) {
    const near = apps.filter((a) => Math.abs(Date.parse(a.applied_at) - t) <= 3 * 24 * 3600 * 1000);
    if (near.length === 1) return { app: near[0], weak: false };
  }

  if (ev.source === 'portal' && hasTitle) return { weak: false }; // a different role at this company → new application

  // Company-only: the most recently active open application. Several open → the link needs confirming.
  const open = apps.filter((a) => !CLOSED.includes(a.status));
  if (open.length === 1) return { app: open[0], weak: false };
  if (open.length > 1) return { app: open[0], weak: true };
  return { app: apps[0], weak: false };
}

// ── Review queue ───────────────────────────────────────────────
export async function queueReview(
  userId: string, ev: Evidence, kind: string, suggestedApplicationId?: string,
): Promise<string> {
  const id = generateId();
  await dbRun(
    `INSERT INTO review_items (id, user_id, source, source_id, kind, payload_json, suggested_application_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id, source, source_id) DO UPDATE SET kind = excluded.kind, payload_json = excluded.payload_json,
       suggested_application_id = excluded.suggested_application_id
     WHERE review_items.status = 'open'`,
    [id, userId, ev.source, ev.sourceId, kind, JSON.stringify(ev), suggestedApplicationId || null],
  );
  return (await dbGet<{ id: string }>('SELECT id FROM review_items WHERE user_id = ? AND source = ? AND source_id = ?', [userId, ev.source, ev.sourceId]))?.id || id;
}

// ── The pipeline ───────────────────────────────────────────────
const validDate = (s?: string) => !!s && !Number.isNaN(Date.parse(s));

/**
 * Validates, dedupes, matches and applies one piece of evidence, in one transaction.
 * Never throws for bad evidence; it is ignored or queued for review instead.
 */
export async function applyEvidence(userId: string, input: Evidence): Promise<EvidenceResult> {
  const none: EvidenceResult = { result: 'ignored', statusChanged: false };
  if (!isEventType(input.event) || !input.sourceId) return none;
  const ev: Evidence = {
    ...input,
    company: input.company?.trim() || undefined,
    jobTitle: input.jobTitle?.trim() || undefined,
    // Keep the caller's timestamp text (ISO strings compare in time order); only replace unparseable ones
    occurredAt: validDate(input.occurredAt) ? input.occurredAt : new Date().toISOString(),
    appliedAt: validDate(input.appliedAt) ? input.appliedAt : undefined,
  };
  if (ev.event === 'USER_CORRECTION' && !toStatus(ev.status)) return none;

  return dbTx(async () => {
    // 1. Already recorded? (same source, same evidence ID, same event)
    const seen = await dbGet<{ application_id: string }>(
      `SELECT t.application_id FROM timeline_events t JOIN applications a ON a.id = t.application_id
       WHERE a.user_id = ? AND t.source = ? AND t.source_id = ? AND t.canonical_event = ? LIMIT 1`,
      [userId, ev.source, ev.sourceId, ev.event],
    );
    if (seen && ev.event !== 'USER_CORRECTION') return { result: 'duplicate', applicationId: seen.application_id, statusChanged: false };

    // 2. Confidence policy (model / fuzzy evidence only)
    if (ev.confidence !== undefined) {
      if (ev.confidence < REVIEW_CONFIDENCE) return none;
      if (ev.confidence < AUTO_APPLY_CONFIDENCE) {
        const { app } = await findMatch(userId, ev);
        return { result: 'review_required', applicationId: app?.id, statusChanged: false, reviewId: await queueReview(userId, ev, 'uncertain', app?.id) };
      }
    }

    const proposed: Status | null = ev.event === 'USER_CORRECTION' ? toStatus(ev.status)! : EVENT_TO_STATUS[ev.event];

    // 3. Match
    const { app, weak } = await findMatch(userId, ev);

    // 4. Ambiguous wording never changes anything by itself
    if (ev.event === 'STATUS_UNCLEAR') {
      if (ev.recordOnly) return app ? updateFromEvidence(userId, app, ev, null) : none;
      return { result: 'review_required', applicationId: app?.id, statusChanged: false, reviewId: await queueReview(userId, ev, 'ambiguous_status', app?.id) };
    }

    if (!app) {
      // Reminders / discovery never create an application; a missing company can't either
      if (ev.event === 'APPLICATION_STARTED' || ev.event === 'JOB_DISCOVERED' || !proposed) return none;
      if (!ev.company) {
        return { result: 'review_required', statusChanged: false, reviewId: await queueReview(userId, ev, 'no_company') };
      }
      return createFromEvidence(userId, ev, proposed);
    }

    const result = await updateFromEvidence(userId, app, ev, proposed);
    if (weak) {
      result.reviewId = await queueReview(userId, { ...ev, sourceId: `${ev.sourceId}#link` }, 'weak_match', app.id);
      await dbRun('UPDATE applications SET needs_review = 1 WHERE id = ?', [app.id]);
    }
    return result;
  });
}

function appliedSource(ev: Evidence): { at: string; source: string; precision: string } {
  if (ev.appliedAt) return { at: ev.appliedAt, source: ev.source === 'portal' ? 'portal' : 'email_explicit', precision: 'date' };
  if (SUBMISSION_EVENTS.has(ev.event)) {
    return {
      at: ev.occurredAt,
      source: ev.source === 'portal' ? 'portal' : ev.event === 'APPLICATION_SUBMITTED' ? 'email_submitted' : 'email_ack',
      precision: ev.source === 'portal' ? 'date' : 'exact',
    };
  }
  // Created from a later-stage event: the real applied date is unknown (before this event)
  return { at: ev.occurredAt, source: 'unknown', precision: 'unknown' };
}

async function createFromEvidence(userId: string, ev: Evidence, status: Status): Promise<EvidenceResult> {
  const id = generateId();
  const now = new Date().toISOString();
  const applied = appliedSource(ev);
  const response = responseTypeOf(status);
  await dbRun(
    `INSERT INTO applications
      (id, user_id, company_name, job_title, requisition_id, portal_url, portal_tenant, location, status, status_source, status_at,
       applied_at, applied_at_source, applied_at_precision, last_activity_at, moved_forward_at,
       first_response_at, last_response_type, last_response_at, portal_verification_mode, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id, userId, ev.company, ev.jobTitle || GENERIC_TITLE, ev.requisitionId || null, ev.portalUrl || null, ev.portalTenant || null,
      ev.location || null, status, ev.source, ev.occurredAt,
      applied.at, applied.source, applied.precision, ev.occurredAt,
      PROGRESSION_EVENTS.has(ev.event) ? ev.occurredAt : null,
      response ? ev.occurredAt : null, response || null, response ? ev.occurredAt : null,
      ev.source === 'portal' ? 'extension' : 'email_only', now, now,
    ],
  );
  await insertEvent(id, ev, null, status);
  return { result: 'created', applicationId: id, newStatus: status, statusChanged: true };
}

async function updateFromEvidence(userId: string, app: App, ev: Evidence, proposed: Status | null): Promise<EvidenceResult> {
  const now = new Date().toISOString();
  const current = toStatus(app.status) || 'unknown';
  const next = nextStatus(current, proposed, { eventAt: ev.occurredAt, statusAt: app.status_at || app.last_activity_at, isUser: ev.event === 'USER_CORRECTION' });
  const changed = next !== current;
  const sets: string[] = ['last_activity_at = GREATEST(last_activity_at, ?)', 'updated_at = ?'];
  const params: any[] = [ev.occurredAt, now];

  if (changed) {
    sets.push('status = ?', 'status_source = ?', 'status_at = ?');
    params.push(next, ev.source, ev.occurredAt);
  }

  // applied_at only from submission evidence or an explicit date; only ever earlier, or replacing an unknown one
  if (SUBMISSION_EVENTS.has(ev.event) || ev.appliedAt) {
    const applied = appliedSource(ev);
    if (app.applied_at_precision === 'unknown' || !app.applied_at || applied.at < app.applied_at) {
      sets.push('applied_at = ?', 'applied_at_source = ?', 'applied_at_precision = ?');
      params.push(applied.at, applied.source, applied.precision);
    }
  }

  if (PROGRESSION_EVENTS.has(ev.event)) {
    sets.push('moved_forward_at = CASE WHEN moved_forward_at IS NULL OR ? < moved_forward_at THEN ? ELSE moved_forward_at END');
    params.push(ev.occurredAt, ev.occurredAt);
  }

  const response = responseTypeOf(proposed);
  if (response && ev.event !== 'USER_CORRECTION') {
    sets.push(
      'first_response_at = CASE WHEN first_response_at IS NULL OR ? < first_response_at THEN ? ELSE first_response_at END',
      'last_response_type = CASE WHEN last_response_at IS NULL OR ? >= last_response_at THEN ? ELSE last_response_type END',
      'last_response_at = CASE WHEN last_response_at IS NULL OR ? >= last_response_at THEN ? ELSE last_response_at END',
    );
    params.push(ev.occurredAt, ev.occurredAt, ev.occurredAt, response, ev.occurredAt, ev.occurredAt);
  }

  if (ev.jobTitle && ev.jobTitle !== GENERIC_TITLE && app.job_title === GENERIC_TITLE) { sets.push('job_title = ?'); params.push(ev.jobTitle); }
  if (ev.requisitionId && !app.requisition_id) { sets.push('requisition_id = ?'); params.push(ev.requisitionId); }
  if (ev.location && !app.location) { sets.push('location = ?'); params.push(ev.location); }
  if (ev.portalUrl && (!app.portal_url || (isCandidateHome(ev.portalUrl) && !isCandidateHome(app.portal_url)))) {
    sets.push('portal_url = ?', 'portal_tenant = COALESCE(?, portal_tenant)');
    params.push(ev.portalUrl, ev.portalTenant || null);
  }
  if (ev.event === 'USER_CORRECTION') sets.push('needs_review = 0');

  await dbRun(`UPDATE applications SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`, [...params, app.id, userId]);
  await insertEvent(app.id, ev, current, changed ? next : current);
  return { result: changed ? 'updated' : 'recorded', applicationId: app.id, previousStatus: current, newStatus: next, statusChanged: changed };
}

async function insertEvent(applicationId: string, ev: Evidence, previous: Status | null, next: Status | null): Promise<void> {
  const label = ev.event === 'USER_CORRECTION' ? `Status set to ${STATUS_LABELS[next || 'unknown']}` : ev.event.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
  await dbRun(
    `INSERT INTO timeline_events
      (id, application_id, event_type, canonical_event, source, source_id, title, description, metadata,
       previous_status, new_status, evidence_excerpt, confidence, reason, model_version, is_user_corrected, occurred_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT DO NOTHING`,
    [
      generateId(), applicationId, ev.event === 'USER_CORRECTION' ? 'status_change' : EVENT_KEY[ev.event], ev.event, ev.source, ev.sourceId,
      label, ev.subject || ev.rawStatus || ev.reason || null,
      JSON.stringify({ raw_email_id: ev.source === 'email' || ev.source === 'agent' ? ev.sourceId : undefined, status_to: next, raw_status: ev.rawStatus }),
      previous, next, ev.evidence?.slice(0, 300) || null, ev.confidence ?? null, ev.reason?.slice(0, 300) || null,
      ev.modelVersion || null, ev.source === 'user' ? 1 : 0, ev.occurredAt,
    ],
  );
}

/** Saves a correction as a feedback example for this user's future agent prompts (subject + snippet only). */
export async function recordFeedback(userId: string, f: { source: string; sourceId?: string; text: string; predicted?: string; actualEvent?: string; actualStatus?: string }): Promise<void> {
  await dbRun(
    `INSERT INTO classification_feedback (id, user_id, source, source_id, text_excerpt, predicted_event, actual_event, actual_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [generateId(), userId, f.source, f.sourceId || null, f.text.slice(0, 400), f.predicted || null, f.actualEvent || null, f.actualStatus || null],
  );
}
