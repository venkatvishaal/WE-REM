// The single writer of application status and dates (PRD 7.1 steps 5-10).
// Email rules, the Gemini agent, the browser extension and manual edits all send evidence here.
import { dbAll, dbGet, dbRun, dbTx } from '../db/database';
import { generateId } from '../utils/crypto';
import { tierCap } from './mail-auth.service';
import type { MailAuthTier } from './mail-auth.service';
import {
  EventType, Status, isEventType, toStatus, nextStatus, responseTypeOf, isTerminal, statusClass,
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
  /** Sticky on-hold attribute flag (PRD v2.0 §2.3). */
  onHold?: boolean;
  /** Second clock axis for email ordering & tiered ingest trust (§19, §21, §22). */
  internalDateSource?: 'gmail' | 'imap' | 'ingest';
  authTier?: MailAuthTier;
  /** Batch callers sample drops themselves (max(1, ceil(5%)) per batch); true = queue this drop for audit. */
  sampleDropForAudit?: boolean;
  /** Suppress side-effect notifications during replay folds (§31). */
  suppressNotifications?: boolean;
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
export const REVIEW_QUEUE_CAP = Math.max(20, parseInt(process.env.REVIEW_QUEUE_CAP || '100', 10) || 100);
export const GENERIC_TITLE = 'Position Applied';
const ACK_MERGE_WINDOW_MS = 7 * 24 * 3600 * 1000;
const REAPPLY_AFTER_MS = 30 * 24 * 3600 * 1000;
const CLOSED: Status[] = ['rejected', 'withdrawn', 'role_closed', 'inactive'];

/** Explicit applied-date precedence ladder (PRD v2.0 §3.1). */
export const APPLIED_SOURCE_PRECEDENCE: Record<string, number> = {
  user: 100,
  email_explicit: 80,
  email_submitted: 60,
  portal: 40,
  email_ack: 20,
  unknown: 0,
};

/** Authority rank of the email clock source when two timestamps collide within 60s (§19, §20). */
export const ORDER_SOURCE_RANK: Record<'gmail' | 'imap' | 'ingest', number> = {
  gmail: 100,
  imap: 80,
  ingest: 40,
};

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

/** Extracts registrable domain / ATS tenant slug (e.g. careers.acme.com -> acme.com; acme.wd1.myworkdayjobs.com -> acme). */
export function registrableCompanyDomain(urlOrHost?: string | null, companyFallback?: string | null): string {
  const h = (urlOrHost || '').includes('://') ? hostOf(urlOrHost || undefined) : (urlOrHost || '').toLowerCase();
  if (h) {
    if (/(myworkdayjobs|myworkday|greenhouse|lever|ashbyhq|smartrecruiters|icims|jobvite|bamboohr|workable)\.com$|\.io$|\.co$/i.test(h)) {
      const sub = h.split('.')[0];
      if (sub && !/^(boards|jobs|wd\d+|app|apply|careers)$/.test(sub)) return sub;
    }
    const labels = h.split('.').filter(Boolean);
    if (labels.length >= 2) return labels.slice(-2).join('.');
    return h;
  }
  const c = (companyFallback || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return c ? `${c}.company` : '';
}

type App = Record<string, any>;

/**
 * Finds the application this evidence belongs to (PRD 8.1 order). `weak` = matched on company alone
 * while several applications are open at that company, so the user should confirm the link.
 */
/** Two different requisition IDs are two different jobs, however similar the titles: veto before any scoring. */
function reqConflict(a: App, ev: Evidence): boolean {
  const x = String(a.requisition_id || '').trim().toLowerCase();
  const y = String(ev.requisitionId || '').trim().toLowerCase();
  return !!x && !!y && x !== y;
}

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
    const sameCompany = ev.company
      ? byReq.filter((a) => {
          const c1 = String(a.company_name || '').toLowerCase();
          const c2 = ev.company!.toLowerCase();
          return c1 === c2 || c1.includes(c2) || c2.includes(c1);
        })
      : byReq;
    if (sameCompany.length) return { app: sameCompany[0], weak: false };
    // 9.1 Join across email & portal when a unique non-trivial requisition_id matches
    if (byReq.length === 1 && (ev.source === 'portal' || ev.requisitionId.length >= 5)) {
      return { app: byReq[0], weak: false };
    }
  }

  const hasTitle = !!ev.jobTitle && ev.jobTitle !== GENERIC_TITLE;

  // Portal page: same portal host + similar title
  const host = hostOf(ev.portalUrl);
  if (ev.source === 'portal' && host && hasTitle) {
    const sameHost = (await dbAll<App>('SELECT * FROM applications WHERE user_id = ? AND portal_url LIKE ?', [userId, `%${host}%`]))
      .filter((a) => !reqConflict(a, ev))
      .map((a) => ({ a, s: titleSimilarity(a.job_title, ev.jobTitle!) }))
      .filter((x) => x.s >= 0.75)
      .sort((x, y) => y.s - x.s);
    if (sameHost.length) return { app: sameHost[0].a, weak: false };
  }

  const apps = ev.company
    ? (await dbAll<App>('SELECT * FROM applications WHERE user_id = ? AND lower(company_name) = lower(?) ORDER BY last_activity_at DESC', [userId, ev.company]))
        .filter((a) => !reqConflict(a, ev))
    : [];

  if (!apps.length) {
    // Portal pages without a reliable company: one clearly matching title across all applications
    if (ev.source === 'portal' && hasTitle) {
      const all = (await dbAll<App>('SELECT * FROM applications WHERE user_id = ?', [userId]))
        .filter((a) => !reqConflict(a, ev))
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
      const placeholder = apps.find((a) => !CLOSED.includes(a.status) && a.job_title === GENERIC_TITLE);
      if (placeholder) return { app: placeholder, weak: false };
    }
  }

  if (isAck) {
    // Duplicate confirmation of an application from the last 7 days
    const dup = apps.find((a) => Math.abs(Date.parse(a.applied_at) - t) <= ACK_MERGE_WINDOW_MS &&
      (!hasTitle || a.job_title === GENERIC_TITLE));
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
/**
 * 28 Two-signal cross-source merge check: requires >= 2 of:
 * (1) matching requisition_id, (2) normalized exact title, (3) same registrable company domain.
 */
async function findCrossSourceMergeCandidate(
  userId: string,
  ev: Evidence,
): Promise<{ app: App; signals: string[] } | undefined> {
  const incomingIsPortal = ev.source === 'portal';
  const rows = await dbAll<App>(
    `SELECT * FROM applications WHERE user_id = ? AND status NOT IN ('unknown', 'discovered')`,
    [userId],
  );
  const evReq = (ev.requisitionId || '').trim().toLowerCase();
  const hasRealTitle = Boolean(ev.jobTitle && ev.jobTitle !== GENERIC_TITLE);
  const evNormTitle = hasRealTitle ? normTitle(ev.jobTitle!) : '';
  const evDom = registrableCompanyDomain(ev.portalUrl, ev.company);

  for (const a of rows) {
    const appIsPortal = a.status_source === 'portal' || a.portal_verification_mode === 'extension';
    if (appIsPortal === incomingIsPortal) continue;
    if (reqConflict(a, ev)) continue;

    const signals: string[] = [];
    if (evReq && a.requisition_id && String(a.requisition_id).trim().toLowerCase() === evReq) {
      signals.push('requisition_id');
    }
    if (evNormTitle && a.job_title && a.job_title !== GENERIC_TITLE && normTitle(String(a.job_title)) === evNormTitle) {
      signals.push('normalized_exact_title');
    }
    const appDom = registrableCompanyDomain(a.portal_url, a.company_name);
    if (evDom && appDom && evDom === appDom) {
      signals.push('registrable_domain');
    }

    if (signals.length >= 2) {
      return { app: a, signals };
    }
  }
  return undefined;
}

export async function queueReview(
  userId: string, ev: Evidence, kind: string, suggestedApplicationId?: string,
): Promise<string> {
  const existingOpen = await dbGet<{ id: string }>(
    `SELECT id FROM review_items WHERE user_id = ? AND source = ? AND source_id = ? AND status = 'open'`,
    [userId, ev.source, ev.sourceId],
  );
  // 10.3 FIFO admission cap: evict oldest open items before admitting beyond cap
  if (!existingOpen) {
    const openRows = await dbAll<{ id: string }>(
      // Random low-confidence audit samples go first; real items waiting longest are kept, not discarded
      `SELECT id FROM review_items WHERE user_id = ? AND status = 'open'
       ORDER BY CASE WHEN kind = 'low_confidence_sample' THEN 0 ELSE 1 END, created_at ASC`,
      [userId],
    );
    const excess = openRows.length - REVIEW_QUEUE_CAP + 1;
    if (excess > 0) {
      const evictIds = openRows.slice(0, excess).map((r) => r.id);
      const ph = evictIds.map(() => '?').join(', ');
      await dbRun(
        `UPDATE review_items SET status = 'resolved', resolution = 'fifo_evicted', resolved_at = ? WHERE user_id = ? AND id IN (${ph})`,
        [new Date().toISOString(), userId, ...evictIds],
      );
    }
  }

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

    // 22 Tiered trust by source: forwarded ingest gets confidence capped and terminal verdicts always go to Review
    if (ev.internalDateSource === 'ingest' && ev.event !== 'USER_CORRECTION') {
      const cap = tierCap(ev.authTier);
      ev.confidence = Math.min(ev.confidence ?? cap, cap);
      const proposedCheck = EVENT_TO_STATUS[ev.event];
      if (proposedCheck && isTerminal(proposedCheck)) {
        const { app } = await findMatch(userId, ev);
        return {
          result: 'review_required',
          applicationId: app?.id,
          statusChanged: false,
          reviewId: await queueReview(
            userId,
            { ...ev, reason: ev.reason || `Forwarded ingest (${ev.authTier || 'lowest'}) terminal verdict requires review` },
            'ingest_untrusted_terminal',
            app?.id,
          ),
        };
      }
    }

    // 2. Confidence policy (model / fuzzy evidence only) + 5% low-confidence drop sampling (§6)
    if (ev.confidence !== undefined) {
      if (ev.confidence < REVIEW_CONFIDENCE) {
        // Single-evidence callers (portal, ingest) have no batch, so they keep the 5% random sample.
        if (ev.sampleDropForAudit === true || (ev.sampleDropForAudit === undefined && Math.random() < 0.05)) {
          const { app } = await findMatch(userId, ev);
          await queueReview(
            userId,
            { ...ev, reason: 'low_confidence_sample', sourceId: `${ev.sourceId}#drop` },
            'low_confidence_sample',
            app?.id,
          );
        }
        return none;
      }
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
      if (ev.event === 'APPLICATION_STARTED' || ev.event === 'JOB_DISCOVERED' || (!proposed && ev.event !== 'PROCESS_ON_HOLD')) return none;
      if (!ev.company) {
        return { result: 'review_required', statusChanged: false, reviewId: await queueReview(userId, ev, 'no_company') };
      }
      // 28 Check for two-signal cross-source merge candidate before creating duplicate
      const mergeMatch = await findCrossSourceMergeCandidate(userId, ev);
      const created = await createFromEvidence(userId, ev, proposed || 'under_review');
      if (mergeMatch && created.applicationId) {
        created.reviewId = await queueReview(
          userId,
          {
            ...ev,
            sourceId: `${ev.sourceId}#merge:${created.applicationId}`,
            applicationId: created.applicationId,
            reason: `Matched 2+ signals [${mergeMatch.signals.join(', ')}] with existing "${mergeMatch.app.company_name} — ${mergeMatch.app.job_title}" (${mergeMatch.app.status})`,
          },
          'merge_proposal',
          mergeMatch.app.id,
        );
      }
      return created;
    }

    // 30 Resurrection proposal: forward event on terminal app with matching req_id & occurredAt > terminal status_at
    const currentAppStatus = toStatus(app.status) || 'unknown';
    if (
      ev.event !== 'USER_CORRECTION' &&
      isTerminal(currentAppStatus) &&
      proposed &&
      statusClass(proposed) === 'forward' &&
      ev.requisitionId &&
      app.requisition_id &&
      String(app.requisition_id).trim().toLowerCase() === ev.requisitionId.trim().toLowerCase() &&
      Date.parse(ev.occurredAt) > Date.parse(app.status_at || '')
    ) {
      const reviewId = await queueReview(
        userId,
        {
          ...ev,
          applicationId: app.id,
          sourceId: `${ev.sourceId}#resurrect`,
          terminalAt: app.status_at,
          terminalStatus: currentAppStatus,
          forwardAt: ev.occurredAt,
          reason: `Forward update (${proposed}) at ${ev.occurredAt} arrived after terminal "${currentAppStatus}" (${app.status_at}); confirming would undo "${currentAppStatus}".`,
        } as Evidence,
        'resurrection',
        app.id,
      );
      return { result: 'review_required', applicationId: app.id, previousStatus: currentAppStatus, newStatus: currentAppStatus, statusChanged: false, reviewId };
    }

    // Company-only match with several open roles: applying to the first row would silently update the wrong
    // application. Change nothing; the review's confirm/link/create applies it to the role you pick.
    if (weak) {
      // No applicationId in the result: callers would link the email to that (possibly wrong) role.
      const reviewId = await queueReview(userId, { ...ev, sourceId: `${ev.sourceId}#link` }, 'weak_match', app.id);
      return { result: 'review_required', statusChanged: false, reviewId };
    }
    return updateFromEvidence(userId, app, ev, proposed);
  });
}

export function appliedSource(ev: Evidence): { at: string; source: string; precision: string } {
  if (ev.event === 'USER_CORRECTION' && ev.appliedAt) {
    return { at: ev.appliedAt, source: 'user', precision: 'date' };
  }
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

export function shouldReplaceAppliedAt(
  oldAt: string | null | undefined,
  oldSource: string | null | undefined,
  oldPrecision: string | null | undefined,
  newAt: string,
  newSource: string,
): boolean {
  const newTier = APPLIED_SOURCE_PRECEDENCE[newSource] ?? 0;
  if (newTier <= 0) return false;
  const effectiveOldSource = !oldAt || oldPrecision === 'unknown' ? 'unknown' : (oldSource || 'unknown');
  const oldTier = APPLIED_SOURCE_PRECEDENCE[effectiveOldSource] ?? 0;
  if (newTier > oldTier) return true;
  if (newTier === oldTier) return newAt < String(oldAt);
  return false;
}

async function createFromEvidence(userId: string, ev: Evidence, status: Status): Promise<EvidenceResult> {
  const id = generateId();
  const now = new Date().toISOString();
  const applied = appliedSource(ev);
  const response = responseTypeOf(status);
  const onHoldFlag = Boolean(ev.event === 'PROCESS_ON_HOLD' || ev.onHold);
  const onHoldAt = onHoldFlag ? ev.occurredAt : null;
  await dbRun(
    `INSERT INTO applications
      (id, user_id, company_name, job_title, requisition_id, portal_url, portal_tenant, location, status, status_source, status_at,
       on_hold_flag, on_hold_at, applied_at, applied_at_source, applied_at_precision, last_activity_at, moved_forward_at,
       first_response_at, last_response_type, last_response_at, portal_verification_mode, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id, userId, ev.company, ev.jobTitle || GENERIC_TITLE, ev.requisitionId || null, ev.portalUrl || null, ev.portalTenant || null,
      ev.location || null, status, ev.source, ev.occurredAt,
      onHoldFlag, onHoldAt, applied.at, applied.source, applied.precision, ev.occurredAt,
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
  let next = nextStatus(current, proposed, { eventAt: ev.occurredAt, statusAt: app.status_at || app.last_activity_at, isUser: ev.event === 'USER_CORRECTION' });

  // 19 / 20 Clock source authority & cross-source window tie-breaker (60s)
  let crossSourceFallback = false;
  if (ev.internalDateSource && ev.event !== 'USER_CORRECTION') {
    const lastEv = await dbGet<{ metadata: string | null }>(
      `SELECT metadata FROM timeline_events WHERE application_id = ? ORDER BY occurred_at DESC LIMIT 1`,
      [app.id],
    );
    let prevClock: 'gmail' | 'imap' | 'ingest' | undefined;
    try { prevClock = JSON.parse(lastEv?.metadata || '{}').internalDateSource; } catch { /* ignore */ }
    if (prevClock && prevClock !== ev.internalDateSource) {
      crossSourceFallback = true;
      const diffMs = Math.abs(Date.parse(ev.occurredAt) - Date.parse(app.status_at || app.last_activity_at || ev.occurredAt));
      if (diffMs <= 60_000 && ORDER_SOURCE_RANK[ev.internalDateSource] < ORDER_SOURCE_RANK[prevClock]) {
        // Lower-ranked clock source arriving within 60s never overrides higher-ranked source
        next = current;
      }
    }
  }

  const changed = next !== current;
  const sets: string[] = ['last_activity_at = GREATEST(last_activity_at, ?)', 'updated_at = ?'];
  const params: any[] = [ev.occurredAt, now];

  if (changed) {
    sets.push('status = ?', 'status_source = ?', 'status_at = ?');
    params.push(next, ev.source, ev.occurredAt);
  }

  // 2.3 Sticky on_hold side-state: never overwrites underlying forward status; clears on resume/advance/terminal
  if (ev.event === 'PROCESS_ON_HOLD') {
    if (!isTerminal(current)) {
      sets.push('on_hold_flag = TRUE', 'on_hold_at = ?');
      params.push(ev.occurredAt);
    }
  } else if (ev.event === 'USER_CORRECTION') {
    if (ev.onHold !== undefined) {
      sets.push('on_hold_flag = ?', 'on_hold_at = ?');
      params.push(Boolean(ev.onHold), ev.onHold ? ev.occurredAt : null);
    } else if (app.on_hold_flag) {
      sets.push('on_hold_flag = FALSE');
    }
  } else if (
    app.on_hold_flag &&
    (changed || PROGRESSION_EVENTS.has(ev.event) || isTerminal(next) || ev.event === 'OFFER_RECEIVED' || ev.event === 'OFFER_ACCEPTED')
  ) {
    sets.push('on_hold_flag = FALSE');
  }

  // 3.1-3.3 Precedence-ladder applied_at updates + timeline_events mutation audit
  let appliedMutation: { oldAt: string | null; oldSource: string | null; newAt: string; newSource: string } | null = null;
  if (SUBMISSION_EVENTS.has(ev.event) || ev.appliedAt) {
    const applied = appliedSource(ev);
    if (shouldReplaceAppliedAt(app.applied_at, app.applied_at_source, app.applied_at_precision, applied.at, applied.source)) {
      appliedMutation = {
        oldAt: app.applied_at || null,
        oldSource: app.applied_at_source || null,
        newAt: applied.at,
        newSource: applied.source,
      };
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
  if (ev.event === 'USER_CORRECTION') sets.push('needs_review = FALSE');

  await dbRun(`UPDATE applications SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`, [...params, app.id, userId]);
  await insertEvent(app.id, ev, current, changed ? next : current, crossSourceFallback);

  if (appliedMutation) {
    await dbRun(
      `INSERT INTO timeline_events
        (id, application_id, event_type, canonical_event, source, source_id, title, description, metadata,
         previous_status, new_status, evidence_excerpt, confidence, reason, model_version, is_user_corrected, occurred_at)
       VALUES (?, ?, 'applied_date_changed', 'APPLIED_DATE_UPDATED', ?, ?, 'Applied date updated', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
      [
        generateId(),
        app.id,
        ev.source,
        `${ev.sourceId}#applied_at`,
        `${appliedMutation.oldSource || 'unknown'} (${appliedMutation.oldAt || 'none'}) -> ${appliedMutation.newSource} (${appliedMutation.newAt})`,
        JSON.stringify(appliedMutation),
        current,
        changed ? next : current,
        `Applied date updated from ${appliedMutation.oldAt || 'unknown'} (${appliedMutation.oldSource || 'unknown'}) to ${appliedMutation.newAt} (${appliedMutation.newSource})`,
        ev.confidence ?? null,
        `Precedence ladder (${appliedMutation.oldSource || 'unknown'} -> ${appliedMutation.newSource})`,
        ev.modelVersion || null,
        Boolean(ev.source === 'user'),
        ev.occurredAt,
      ],
    );
  }

  return { result: changed ? 'updated' : 'recorded', applicationId: app.id, previousStatus: current, newStatus: next, statusChanged: changed };
}

async function insertEvent(
  applicationId: string,
  ev: Evidence,
  previous: Status | null,
  next: Status | null,
  crossSourceFallback = false,
): Promise<void> {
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
      JSON.stringify({
        raw_email_id: ev.source === 'email' || ev.source === 'agent' ? ev.sourceId : undefined,
        status_to: next,
        raw_status: ev.rawStatus,
        applied_at: ev.appliedAt || undefined,
        internalDateSource: ev.internalDateSource,
        authTier: ev.authTier,
        crossSourceFallback: crossSourceFallback || undefined,
      }),
      previous, next, ev.evidence?.slice(0, 300) || null, ev.confidence ?? null, ev.reason?.slice(0, 300) || null,
      ev.modelVersion || null, Boolean(ev.source === 'user'), ev.occurredAt,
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

/**
 * 31 Pure replay fold over remaining timeline_events sorted chronologically by occurred_at.
 * Re-derives status, applied_at precedence ladder, sticky on_hold_flag, and response timestamps
 * identically to a clean forward ingest, while guaranteeing suppressNotifications=true.
 */
export async function replayApplicationFromTimeline(
  appId: string,
  userId: string,
  opts: { suppressNotifications?: boolean } = { suppressNotifications: true },
): Promise<void> {
  void opts.suppressNotifications; // pure fold never dispatches notifications
  const app = await dbGet<App>('SELECT * FROM applications WHERE id = ? AND user_id = ?', [appId, userId]);
  if (!app) return;

  const events = await dbAll<any>(
    `SELECT * FROM timeline_events WHERE application_id = ? ORDER BY occurred_at ASC, id ASC`,
    [appId],
  );

  let status: Status = 'discovered';
  let statusAt: string = app.created_at;
  let statusSource: string = app.status_source || 'system';
  let onHoldFlag = false;
  let onHoldAt: string | null = null;
  let appliedAt: string | null = null;
  let appliedSourceStr: string = 'unknown';
  let appliedPrecision: string = 'unknown';
  let movedForwardAt: string | null = null;
  let firstResponseAt: string | null = null;
  let lastResponseType: string | null = null;
  let lastResponseAt: string | null = null;
  let lastActivityAt: string = events[0]?.occurred_at || app.created_at;
  let initialized = false;

  for (const row of events) {
    if (row.canonical_event === 'APPLIED_DATE_UPDATED') continue;
    if (!isEventType(row.canonical_event)) continue;
    const evType: EventType = row.canonical_event;

    let meta: any = {};
    try { meta = JSON.parse(row.metadata || '{}'); } catch { /* ignore */ }
    const isUser = evType === 'USER_CORRECTION' || Boolean(row.is_user_corrected);
    const proposed = isUser ? (toStatus(row.new_status) || toStatus(meta.status_to) || null) : EVENT_TO_STATUS[evType];

    if (!initialized) {
      initialized = true;
      const initStatus: Status = proposed || (evType === 'PROCESS_ON_HOLD' ? 'under_review' : status);
      status = initStatus;
      statusAt = row.occurred_at;
      statusSource = row.source || statusSource;
      lastActivityAt = row.occurred_at;
      onHoldFlag = evType === 'PROCESS_ON_HOLD';
      onHoldAt = onHoldFlag ? row.occurred_at : null;
      const cand = appliedSource({
        source: row.source || 'email',
        sourceId: row.source_id || row.id,
        event: evType,
        occurredAt: row.occurred_at,
        appliedAt: meta.applied_at,
      });
      appliedAt = cand.at;
      appliedSourceStr = cand.source;
      appliedPrecision = cand.precision;
      const resp = responseTypeOf(status);
      if (resp && evType !== 'USER_CORRECTION') {
        firstResponseAt = row.occurred_at;
        lastResponseType = resp;
        lastResponseAt = row.occurred_at;
      }
      if (PROGRESSION_EVENTS.has(evType)) {
        movedForwardAt = row.occurred_at;
      }
      continue;
    }

    if (row.occurred_at > lastActivityAt) lastActivityAt = row.occurred_at;

    const next = nextStatus(status, proposed, { eventAt: row.occurred_at, statusAt, isUser });
    const changed = next !== status;
    if (changed) {
      status = next;
      statusAt = row.occurred_at;
      statusSource = row.source || statusSource;
    }

    if (evType === 'PROCESS_ON_HOLD' && !isTerminal(status)) {
      onHoldFlag = true;
      onHoldAt = row.occurred_at;
    } else if (isUser) {
      onHoldFlag = false;
    } else if (changed || PROGRESSION_EVENTS.has(evType) || isTerminal(status) || evType === 'OFFER_RECEIVED' || evType === 'OFFER_ACCEPTED') {
      onHoldFlag = false;
    }

    if (SUBMISSION_EVENTS.has(evType) || meta.applied_at) {
      const cand = appliedSource({
        source: row.source || 'email',
        sourceId: row.source_id || row.id,
        event: evType,
        occurredAt: row.occurred_at,
        appliedAt: meta.applied_at,
      });
      if (shouldReplaceAppliedAt(appliedAt, appliedSourceStr, appliedPrecision, cand.at, cand.source)) {
        appliedAt = cand.at;
        appliedSourceStr = cand.source;
        appliedPrecision = cand.precision;
      }
    }

    if (PROGRESSION_EVENTS.has(evType)) {
      movedForwardAt = !movedForwardAt || row.occurred_at < movedForwardAt ? row.occurred_at : movedForwardAt;
    }

    const resp = responseTypeOf(proposed);
    if (resp && !isUser) {
      if (!firstResponseAt || row.occurred_at < firstResponseAt) firstResponseAt = row.occurred_at;
      if (!lastResponseAt || row.occurred_at >= lastResponseAt) {
        lastResponseAt = row.occurred_at;
        lastResponseType = resp;
      }
    }
  }

  await dbRun(
    `UPDATE applications SET status = ?, status_at = ?, status_source = ?, on_hold_flag = ?, on_hold_at = ?,
       applied_at = COALESCE(?, applied_at), applied_at_source = ?, applied_at_precision = ?,
       moved_forward_at = ?, first_response_at = ?, last_response_type = ?, last_response_at = ?,
       last_activity_at = ?, updated_at = ?
     WHERE id = ? AND user_id = ?`,
    [
      status, statusAt, statusSource, onHoldFlag, onHoldAt,
      appliedAt, appliedSourceStr, appliedPrecision,
      movedForwardAt, firstResponseAt, lastResponseType, lastResponseAt,
      lastActivityAt, new Date().toISOString(),
      appId, userId,
    ],
  );
}
