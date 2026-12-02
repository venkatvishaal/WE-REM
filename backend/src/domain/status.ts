// Canonical application statuses, evidence event types and transition rules (PRD sections 4 and 9).
// Every status write in the backend goes through these, via evidence.service.ts.

export const STATUSES = [
  'discovered', 'applied', 'under_review', 'assessment', 'moved_forward', 'interview',
  'offer', 'rejected', 'withdrawn', 'role_closed', 'inactive', 'unknown',
] as const;
export type Status = (typeof STATUSES)[number];

export type StatusClass = 'entry' | 'forward' | 'terminal';

export const STATUS_LABELS: Record<Status, string> = {
  discovered: 'Discovered', applied: 'Applied', under_review: 'Under review', assessment: 'Assessment',
  moved_forward: 'Moved forward', interview: 'Interview', offer: 'Offer', rejected: 'Rejected',
  withdrawn: 'Withdrawn', role_closed: 'Role closed', inactive: 'Inactive', unknown: 'Unknown',
};

export const EVENT_TYPES = [
  'JOB_DISCOVERED', 'APPLICATION_STARTED', 'APPLICATION_SUBMITTED', 'APPLICATION_ACKNOWLEDGED',
  'APPLICATION_UNDER_REVIEW', 'ASSESSMENT_INVITED', 'ASSESSMENT_COMPLETED', 'INTERVIEW_INVITED',
  'INTERVIEW_SCHEDULED', 'INTERVIEW_COMPLETED', 'STAGE_ADVANCED', 'OFFER_RECEIVED', 'OFFER_ACCEPTED',
  'OFFER_DECLINED', 'REJECTION_RECEIVED', 'APPLICATION_WITHDRAWN', 'ROLE_CLOSED', 'PROCESS_ON_HOLD',
  'STATUS_UNCLEAR', 'USER_CORRECTION',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/** Status an event implies; null = the event is recorded but never changes status by itself. */
export const EVENT_TO_STATUS: Record<EventType, Status | null> = {
  JOB_DISCOVERED: 'discovered',
  APPLICATION_STARTED: null,
  APPLICATION_SUBMITTED: 'applied',
  APPLICATION_ACKNOWLEDGED: 'applied',
  APPLICATION_UNDER_REVIEW: 'under_review',
  ASSESSMENT_INVITED: 'assessment',
  ASSESSMENT_COMPLETED: 'assessment',
  INTERVIEW_INVITED: 'interview',
  INTERVIEW_SCHEDULED: 'interview',
  INTERVIEW_COMPLETED: 'interview',
  STAGE_ADVANCED: 'moved_forward',
  OFFER_RECEIVED: 'offer',
  OFFER_ACCEPTED: 'offer',
  OFFER_DECLINED: 'withdrawn',
  REJECTION_RECEIVED: 'rejected',
  APPLICATION_WITHDRAWN: 'withdrawn',
  ROLE_CLOSED: 'role_closed',
  PROCESS_ON_HOLD: null, // side-state flag (on_hold_flag), never alters underlying forward status
  STATUS_UNCLEAR: null,
  USER_CORRECTION: null, // carries an explicit status
};

/** Short key stored in timeline_events.event_type (what the UI and stats group by). */
export const EVENT_KEY: Record<EventType, string> = {
  JOB_DISCOVERED: 'discovered', APPLICATION_STARTED: 'started', APPLICATION_SUBMITTED: 'applied',
  APPLICATION_ACKNOWLEDGED: 'acknowledged', APPLICATION_UNDER_REVIEW: 'under_review',
  ASSESSMENT_INVITED: 'assessment', ASSESSMENT_COMPLETED: 'assessment', INTERVIEW_INVITED: 'interview',
  INTERVIEW_SCHEDULED: 'interview', INTERVIEW_COMPLETED: 'interview', STAGE_ADVANCED: 'moved_forward',
  OFFER_RECEIVED: 'offer', OFFER_ACCEPTED: 'offer', OFFER_DECLINED: 'withdrawn', REJECTION_RECEIVED: 'rejected',
  APPLICATION_WITHDRAWN: 'withdrawn', ROLE_CLOSED: 'role_closed', PROCESS_ON_HOLD: 'on_hold',
  STATUS_UNCLEAR: 'status_change', USER_CORRECTION: 'status_change',
};

/** Events that prove an application was submitted (may set applied_at and create an application). */
export const SUBMISSION_EVENTS = new Set<EventType>(['APPLICATION_SUBMITTED', 'APPLICATION_ACKNOWLEDGED']);
/** Events that prove the candidate was advanced to a later stage (set moved_forward_at). */
export const PROGRESSION_EVENTS = new Set<EventType>([
  'STAGE_ADVANCED', 'ASSESSMENT_INVITED', 'ASSESSMENT_COMPLETED', 'INTERVIEW_INVITED', 'INTERVIEW_SCHEDULED', 'INTERVIEW_COMPLETED',
]);

/** Old status values from before the canonical model. */
export const STATUS_FROM_LEGACY: Record<string, Status> = {
  acknowledged: 'applied', screening: 'under_review', interviewed: 'interview', position_filled: 'role_closed',
};

export function toStatus(value: string | null | undefined): Status | undefined {
  if (!value) return undefined;
  const v = value.toLowerCase();
  if ((STATUSES as readonly string[]).includes(v)) return v as Status;
  return STATUS_FROM_LEGACY[v];
}

export const isEventType = (v: unknown): v is EventType => typeof v === 'string' && (EVENT_TYPES as readonly string[]).includes(v);

// Company-reply categories kept on applications.last_response_type (the "Response" column).
export type ResponseType = 'accepted' | 'moved_forward' | 'interview' | 'rejected' | 'closed';
export function responseTypeOf(status: Status | null): ResponseType | undefined {
  switch (status) {
    case 'offer': return 'accepted';
    case 'interview': return 'interview';
    case 'under_review': case 'assessment': case 'moved_forward': return 'moved_forward';
    case 'rejected': return 'rejected';
    case 'role_closed': case 'inactive': return 'closed';
    default: return undefined;
  }
}

// ── Transitions (PRD v2.0 §2: class before rank) ─────────────────
/** Explicit literal stage rank; never derived from array index order (§2.5). */
export const RANK: Record<Status, number> = {
  unknown: 0,
  discovered: 1,
  inactive: 1,
  applied: 2,
  under_review: 3,
  moved_forward: 4,
  assessment: 5,
  interview: 6,
  offer: 7,
  rejected: 10,
  withdrawn: 10,
  role_closed: 10,
};

const TERMINAL = new Set<Status>(['rejected', 'withdrawn', 'role_closed']);
const ENTRY = new Set<Status>(['discovered', 'unknown', 'inactive']);
export const isTerminal = (s: Status) => TERMINAL.has(s);

export function statusClass(s: Status): StatusClass {
  if (TERMINAL.has(s)) return 'terminal';
  if (ENTRY.has(s)) return 'entry';
  return 'forward';
}

/**
 * Class-before-rank state resolution (PRD v2.0 §2.1-2.6):
 * 1. Only USER_CORRECTION may exit a terminal (rejected/withdrawn/role_closed) or force arbitrary overrides.
 * 2. Terminals are absorbing regardless of occurredAt (a stale-dated rejection never gets swallowed).
 * 3. unknown is reachable only from discovered.
 * 4. Inactive (went cold) is distinct from role_closed and reopens cleanly on forward/terminal evidence.
 * 5. Inside the forward class, rank advances strictly monotonically.
 */
export function nextStatus(
  current: Status,
  proposed: Status | null | undefined,
  opts: { eventAt?: string; statusAt?: string | null; isUser?: boolean } = {},
): Status {
  if (!proposed) return current;
  if (opts.isUser) return proposed;
  if (proposed === current) return current;

  // 2.4 Terminals lock against all non-user events
  if (isTerminal(current)) return current;

  // 2.2 Terminals absorb any non-terminal state regardless of occurredAt
  if (isTerminal(proposed)) return proposed;

  // 2.3 unknown is reachable only from discovered (unless USER_CORRECTION)
  if (proposed === 'unknown') {
    return current === 'discovered' ? 'unknown' : current;
  }

  // 2.6 inactive never overwrites forward progress or unknown automatically
  if (proposed === 'inactive') {
    return current === 'discovered' ? 'inactive' : current;
  }

  const curClass = statusClass(current);
  const propClass = statusClass(proposed);

  // Entry/dormant states yield immediately to any forward progression
  if (curClass === 'entry') {
    return propClass === 'forward' ? proposed : current;
  }

  // Both current and proposed are in forward class: evaluate rank strictly
  if (propClass === 'forward') {
    return RANK[proposed] > RANK[current] ? proposed : current;
  }

  return current;
}

// ── Portal wording: only the certain cases. Anything else needs the agent (context). ──
// Promotions, call-to-action buttons and disclaimers are never a status, whatever words they contain.
export const NOT_A_STATUS_PATTERNS: RegExp[] = [
  /\bclaim\b.{0,20}\boffers?\b/i,                       // "Claim offer", "Claim your offer"
  /\b(exclusive|special|limited|festive|launch|cashback|discount)\b.{0,15}\boffers?\b/i,
  /\boffers?\b.{0,20}\b(ends|expires|valid till|coupon|voucher|% ?off|sale)\b/i,
  /\d+\s?% ?off\b/i,
  /^(view|accept|decline|review|see|open|download)\s+(your\s+)?offer\b/i, // action labels
  /^(schedule|book|reschedule)\s+(an?\s+|your\s+)?interview\b/i,
  /^(apply( now)?|continue( application)?|complete (your )?(profile|application)|start (your )?application|finish (your )?application)\b/i,
  /\bunless (a )?(formal|written) offer\b|\boffer of employment (is|will be) (contingent|conditional|subject)\b|\bfraud(ulent)? (job )?offers?\b/i,
];

export function isNotAStatus(text: string): boolean {
  const t = text.trim();
  return NOT_A_STATUS_PATTERNS.some((re) => re.test(t));
}

/** Certain portal wording → event; undefined = ambiguous (ask the agent or queue for review). */
export function certainPortalEvent(raw: string, opts: { isAction?: boolean } = {}): EventType | null | undefined {
  const t = raw.replace(/\s+/g, ' ').trim();
  if (!t) return undefined;
  if (opts.isAction || isNotAStatus(t)) return null; // never a status
  if (/\b(not selected|no longer (?:under|being) consider\w*|not under consider\w*|not (?:been )?(?:shortlisted|offered)|unsuccessful|rejected|not moving forward|not proceed(?:ing)?|regret to inform|declined by (?:the )?(?:employer|company|recruiter))\b/i.test(t)) return 'REJECTION_RECEIVED';
  if (/\b(withdrawn|withdrew|retracted)\b/i.test(t)) return 'APPLICATION_WITHDRAWN';
  if (/\b(position (?:has been )?filled|role (?:has been )?filled|job (?:is |has been )?closed|requisition (?:closed|cancell?ed)|posting (?:closed|expired)|job (?:no longer available|expired)|archived)\b/i.test(t)) return 'ROLE_CLOSED';
  if (/\b(on hold|paused|hiring (?:is )?(?:frozen|paused))\b/i.test(t)) return 'PROCESS_ON_HOLD';
  if (t.length <= 40 && /^(application )?(submitted|received|applied)( successfully)?$/i.test(t)) return 'APPLICATION_SUBMITTED';
  if (t.length <= 40 && /^(in consideration|under (?:review|consideration)|in review|reviewing|being reviewed|screening)$/i.test(t)) return 'APPLICATION_UNDER_REVIEW';
  return undefined; // "Offer", "Interview", "Inactive", "In process", "Shortlisted", … need context
}
