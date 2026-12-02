// Canonical statuses, mirrored from backend/src/domain/status.ts (the only status list in the UI).
export const STATUSES = [
  { value: 'applied', label: 'Applied', dot: 'applied', color: 'var(--status-applied)' },
  { value: 'under_review', label: 'Under review', dot: 'screening', color: 'var(--status-screening)' },
  { value: 'assessment', label: 'Assessment', dot: 'screening', color: 'var(--warning)' },
  { value: 'moved_forward', label: 'Moved forward', dot: 'screening', color: 'var(--status-screening)' },
  { value: 'interview', label: 'Interview', dot: 'interview', color: 'var(--status-interview)' },
  { value: 'offer', label: 'Offer', dot: 'offer', color: 'var(--status-offer)' },
  { value: 'rejected', label: 'Rejected', dot: 'rejected', color: 'var(--status-rejected)' },
  { value: 'role_closed', label: 'Role closed', dot: 'rejected', color: 'var(--text-muted)' },
  { value: 'withdrawn', label: 'Withdrawn', dot: 'rejected', color: 'var(--text-muted)' },
  { value: 'inactive', label: 'Inactive', dot: 'applied', color: 'var(--text-muted)' },
  { value: 'discovered', label: 'Discovered', dot: 'applied', color: 'var(--text-muted)' },
  { value: 'unknown', label: 'Unknown', dot: 'applied', color: 'var(--text-muted)' },
] as const;

const BY_VALUE = new Map<string, (typeof STATUSES)[number]>(STATUSES.map((s) => [s.value, s]));

export const statusLabel = (s?: string | null) => (s && BY_VALUE.get(s)?.label) || s || '—';
export const statusDot = (s?: string | null) => (s && BY_VALUE.get(s)?.dot) || 'applied';
export const statusColor = (s?: string | null) => (s && BY_VALUE.get(s)?.color) || 'var(--text-muted)';

/** Statuses a user can pick by hand (discovered/unknown are system states). */
export const EDITABLE_STATUSES = STATUSES.filter((s) => s.value !== 'discovered' && s.value !== 'unknown');

export const SOURCE_LABELS: Record<string, string> = {
  email: 'Email', agent: 'AI agent', portal: 'Portal', extension: 'Portal', user: 'You', manual: 'You',
};

/** How the applied date is known (applications.applied_at_source / applied_at_precision). */
export function appliedDateNote(source?: string | null, precision?: string | null): string | null {
  if (precision === 'unknown') return 'unknown — first seen in a later email';
  if (source === 'email_ack') return 'from the confirmation email';
  if (source === 'email_submitted') return 'from the submission email';
  if (source === 'email_explicit') return 'stated in an email';
  if (source === 'portal') return 'from the portal';
  return null;
}
