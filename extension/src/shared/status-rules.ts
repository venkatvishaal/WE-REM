// Portal status wording, mirrored from backend/src/domain/status.ts (certainPortalEvent / isNotAStatus).
// Only certain wording is mapped. Anything that needs context ("Offer", "Interview", "Inactive",
// "In process") is shown as "AI will decide": the backend agent reads the card text and decides.
// backend/src/services/portal-sync.selfcheck.ts checks that both copies agree.

export interface StatusRule {
  pattern: RegExp;
  status: string;
  label: string;
  category: 'negative' | 'positive' | 'neutral';
}

/** Promotions, call-to-action buttons and disclaimers: never a status, whatever words they contain. */
export const NOT_A_STATUS_PATTERNS: RegExp[] = [
  /\bclaim\b.{0,20}\boffers?\b/i,
  /\b(exclusive|special|limited|festive|launch|cashback|discount)\b.{0,15}\boffers?\b/i,
  /\boffers?\b.{0,20}\b(ends|expires|valid till|coupon|voucher|% ?off|sale)\b/i,
  /\d+\s?% ?off\b/i,
  /^(view|accept|decline|review|see|open|download)\s+(your\s+)?offer\b/i,
  /^(schedule|book|reschedule)\s+(an?\s+|your\s+)?interview\b/i,
  /^(apply( now)?|continue( application)?|complete (your )?(profile|application)|start (your )?application|finish (your )?application)\b/i,
  /\bunless (a )?(formal|written) offer\b|\boffer of employment (is|will be) (contingent|conditional|subject)\b|\bfraud(ulent)? (job )?offers?\b/i,
];

export function isNotAStatus(text: string): boolean {
  const t = text.trim();
  return NOT_A_STATUS_PATTERNS.some((re) => re.test(t));
}

export const STATUS_RULES: StatusRule[] = [
  { pattern: /\b(not selected|no longer (?:under|being) consider\w*|not under consider\w*|not (?:been )?(?:shortlisted|offered)|unsuccessful|rejected|not moving forward|not proceed(?:ing)?|regret to inform|declined by (?:the )?(?:employer|company|recruiter))\b/i, status: 'rejected', label: 'Rejected', category: 'negative' },
  { pattern: /\b(withdrawn|withdrew|retracted)\b/i, status: 'withdrawn', label: 'Withdrawn', category: 'neutral' },
  { pattern: /\b(position (?:has been )?filled|role (?:has been )?filled|job (?:is |has been )?closed|requisition (?:closed|cancell?ed)|posting (?:closed|expired)|job (?:no longer available|expired)|archived)\b/i, status: 'role_closed', label: 'Role closed', category: 'neutral' },
  { pattern: /\b(on hold|paused|hiring (?:is )?(?:frozen|paused))\b/i, status: 'on_hold', label: 'On hold', category: 'neutral' },
  { pattern: /^(application )?(submitted|received|applied)( successfully)?$/i, status: 'applied', label: 'Applied', category: 'neutral' },
  { pattern: /^(in consideration|under (?:review|consideration)|in review|reviewing|being reviewed|screening)$/i, status: 'under_review', label: 'Under review', category: 'positive' },
];

/** Certain wording → status; 'not_a_status' for promotions/buttons; undefined = needs the agent's judgement. */
export function normalizeStatus(rawText: string, opts: { isAction?: boolean } = {}): { status: string; label: string; category: string } | undefined {
  const text = rawText.replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  if (opts.isAction || isNotAStatus(text)) return { status: 'not_a_status', label: 'Not a status (button/promo)', category: 'neutral' };
  for (const rule of STATUS_RULES) {
    if (rule.status === 'applied' || rule.status === 'under_review') {
      if (text.length <= 40 && rule.pattern.test(text)) return { status: rule.status, label: rule.label, category: rule.category };
    } else if (rule.pattern.test(text)) {
      return { status: rule.status, label: rule.label, category: rule.category };
    }
  }
  return undefined;
}

export const STATUS_COLORS: Record<string, string> = {
  applied: '#6B7280',
  under_review: '#3B82F6',
  moved_forward: '#06B6D4',
  interview: '#F59E0B',
  assessment: '#EC4899',
  offer: '#10B981',
  role_closed: '#9CA3AF',
  inactive: '#9CA3AF',
  on_hold: '#9CA3AF',
  rejected: '#EF4444',
  withdrawn: '#6B7280',
  not_a_status: '#9CA3AF',
};
