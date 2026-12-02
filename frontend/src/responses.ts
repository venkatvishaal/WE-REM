import { type TimelineEvent } from './api/client';

export type ResponseType = 'accepted' | 'moved_forward' | 'interview' | 'rejected' | 'closed';

export const RESPONSE_META: Record<string, { label: string; color: string }> = {
  accepted: { label: 'Accepted', color: 'var(--status-offer)' },
  offer: { label: 'Offer', color: 'var(--status-offer)' },
  interview: { label: 'Interview', color: 'var(--status-interview)' },
  interviewed: { label: 'Had interview', color: 'var(--status-interview)' },
  moved_forward: { label: 'Moved forward', color: 'var(--status-screening)' },
  screening: { label: 'Screening', color: 'var(--status-screening)' },
  assessment: { label: 'Assessment', color: 'var(--status-screening)' },
  rejected: { label: 'Rejected', color: 'var(--status-rejected)' },
  position_filled: { label: 'Role closed', color: 'var(--text-muted)' },
  closed: { label: 'Role closed', color: 'var(--text-muted)' },
  role_closed: { label: 'Role closed', color: 'var(--text-muted)' },
  inactive: { label: 'Inactive', color: 'var(--text-muted)' },
  under_review: { label: 'Under review', color: 'var(--status-screening)' },
  applied: { label: 'No response', color: 'var(--text-muted)' },
  none: { label: 'No response', color: 'var(--text-muted)' },
};

export function getResponseMeta(type?: string | null): { label: string; color: string } {
  if (!type) return RESPONSE_META.none;
  return RESPONSE_META[type.toLowerCase()] || RESPONSE_META.none;
}

// Mirrors responseTypeOf() in backend/src/domain/status.ts (event_type holds the event key)
export function responseOfEvent(e: TimelineEvent): ResponseType | undefined {
  if (e.source === 'manual' || e.source === 'user') return undefined;
  if (e.event_type === 'offer') return 'accepted';
  if (e.event_type === 'interview') return 'interview';
  if (e.event_type === 'assessment' || e.event_type === 'moved_forward' || e.event_type === 'under_review') return 'moved_forward';
  if (e.event_type === 'rejected') return 'rejected';
  if (e.event_type === 'role_closed' || e.event_type === 'inactive' || e.event_type === 'position_filled') return 'closed';
  if (e.event_type === 'status_change') {
    try {
      const to = JSON.parse(e.metadata || '{}').status_to;
      if (to === 'under_review' || to === 'screening') return 'moved_forward';
    } catch { /* no metadata */ }
  }
  return undefined;
}
