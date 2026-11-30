// Universal portal status normalization rules
// These run in-extension for immediate feedback; the backend has an identical copy.

export interface StatusRule {
  pattern: RegExp;
  status: string;
  label: string;
  category: 'negative' | 'positive' | 'neutral';
}

export const STATUS_RULES: StatusRule[] = [
  // ── Position filled / Requisition closed (specific matches before general closed) ──
  { pattern: /position (?:has been )?filled|job (?:is |has been )?closed/i, status: 'position_filled', label: 'Position Filled', category: 'negative' },
  { pattern: /requisition closed|posting closed|role (?:has been )?filled/i, status: 'position_filled', label: 'Position Filled', category: 'negative' },

  // ── Rejections / Inactive / Closed ────────────────────────────
  { pattern: /not selected|no longer (?:under |being )?consider|not (?:been )?offered/i, status: 'rejected', label: 'Rejected', category: 'negative' },
  { pattern: /declined|unsuccessful|rejected|not moving forward|not proceed/i, status: 'rejected', label: 'Rejected', category: 'negative' },
  { pattern: /regret to inform|unable to offer|did not advance/i, status: 'rejected', label: 'Rejected', category: 'negative' },
  { pattern: /inactive|archived|\bclosed\b|expired|cancelled/i, status: 'rejected', label: 'Inactive/Closed', category: 'negative' },
  { pattern: /not shortlisted|no longer available|not qualified/i, status: 'rejected', label: 'Not Selected', category: 'negative' },
  { pattern: /withdrawn|withdrew|retracted/i, status: 'withdrawn', label: 'Withdrawn', category: 'negative' },

  // ── Positive / Progress ──────────────────────────────────────
  { pattern: /\boffer\b|offer extended|offer accepted|conditional offer/i, status: 'offer', label: 'Offer', category: 'positive' },
  { pattern: /interview|phone screen|video call|on-?site visit/i, status: 'interview', label: 'Interview', category: 'positive' },
  { pattern: /virtual interview|meet the team|hiring manager/i, status: 'interview', label: 'Interview', category: 'positive' },
  { pattern: /assessment|test|coding challenge|technical evaluation/i, status: 'assessment', label: 'Assessment', category: 'positive' },
  { pattern: /aptitude|online test|skill test|take-home/i, status: 'assessment', label: 'Assessment', category: 'positive' },
  { pattern: /screening|recruiter review|initial review|pre-screen/i, status: 'screening', label: 'Screening', category: 'positive' },

  // ── Neutral ──────────────────────────────────────────────────
  { pattern: /in consideration|under review|in review|reviewing/i, status: 'under_review', label: 'Under Review', category: 'neutral' },
  { pattern: /in process|being reviewed|shortlisted|pipeline/i, status: 'under_review', label: 'Under Review', category: 'neutral' },
  { pattern: /received|submitted|applied|application received/i, status: 'applied', label: 'Applied', category: 'neutral' },
  { pattern: /new|in progress|pending/i, status: 'applied', label: 'Applied', category: 'neutral' },
  { pattern: /acknowledged|confirmed|thank you/i, status: 'acknowledged', label: 'Acknowledged', category: 'neutral' },
];

export function normalizeStatus(rawText: string): { status: string; label: string; category: string } | undefined {
  const text = rawText.trim();
  if (!text) return undefined;
  for (const rule of STATUS_RULES) {
    if (rule.pattern.test(text)) {
      return { status: rule.status, label: rule.label, category: rule.category };
    }
  }
  return undefined;
}

export const STATUS_COLORS: Record<string, string> = {
  applied: '#6B7280',
  acknowledged: '#8B5CF6',
  under_review: '#3B82F6',
  screening: '#06B6D4',
  interview: '#F59E0B',
  assessment: '#EC4899',
  offer: '#10B981',
  position_filled: '#9CA3AF',
  rejected: '#EF4444',
  withdrawn: '#6B7280',
};
