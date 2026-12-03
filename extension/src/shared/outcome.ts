// Outcome ladder for one background portal visit. Order matters:
// login first (nothing else is trustworthy), then any applications seen, then a hidden page that showed nothing
// (the browser stopped it, not the portal), then a page that should have had rows, and "empty" strictly last so a
// stalled render is never recorded as a genuinely empty account (and a genuinely empty one is not retried forever).
export type VisitOutcomeKind = 'auth_expired' | 'synced' | 'hidden_throttled' | 'render_incomplete' | 'empty';

export interface VisitProbe {
  login: boolean;
  /** Applications the detector extracted from this page. */
  seen: number;
  visibilityState: string;
  /** Page-world rAF callbacks observed over 500 ms (timer-driven when the shim is active). */
  rafFrames: number;
  shimActive: boolean;
  /** Applications on this host at the last successful render; undefined = never rendered successfully. */
  expected?: number;
  /** Applications the tracker has on this host (the due set); the fallback expectation on a first visit. */
  dueOnHost: number;
}

export function classifyOutcome(p: VisitProbe): VisitOutcomeKind {
  if (p.login) return 'auth_expired';
  if (p.seen > 0) return 'synced';
  const expected = p.expected ?? p.dueOnHost;
  if (p.visibilityState === 'hidden' && expected > 0) return 'hidden_throttled'; // 'unknown' (probe failed) is not evidence
  if (expected > 0) return 'render_incomplete';
  return 'empty';
}

/** hidden_throttled is the browser's doing, not the user's: retry soon. */
export const HIDDEN_THROTTLED_BACKOFF_MS = 2 * 3600_000;
/** Above this share of hidden_throttled visits in a pass, retry them sequentially in one normal window. */
export const HIDDEN_FALLBACK_SHARE = 0.3;
