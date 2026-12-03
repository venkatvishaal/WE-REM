// Shared types between content scripts, background worker, and popup

export interface ExtractedApplication {
  jobTitle: string;
  requisitionId?: string;
  statusRaw: string;
  normalizedStatus?: string;
  /** Where the status text came from; buttons/links are actions, not statuses. */
  statusElement?: 'status_field' | 'badge' | 'button' | 'link' | 'text';
  /** Visible text around this application on the page (≤1500 chars), so the backend agent can judge wording in context. */
  context?: string;
  appliedDate?: string;
  updatedDate?: string;
  movedForwardDate?: string;
  interviewDate?: string;
  rejectedDate?: string;
  location?: string;
  portalUrl?: string;
  headerConfidence?: 'exact' | 'inferred' | 'none';
}

export interface PortalDetection {
  isPortal: boolean;
  platform: string;
  companyHint?: string;
  sourceUrl: string;
  applications: ExtractedApplication[];
  confidence: 'high' | 'medium' | 'low';
  adapterUsed: 'dedicated' | 'universal' | 'none';
}

export interface SyncResult {
  matched: number;
  updated: number;
  unmatched: number;
  newlyImported: number;
  /** Rows the backend could not decide on; they wait in the tracker's Review page. */
  review: number;
  details: Array<{
    jobTitle: string;
    action: 'created' | 'updated' | 'duplicate' | 'recorded' | 'review_required' | 'ignored';
    previousStatus?: string;
    newStatus?: string;
    statusRaw?: string;
  }>;
}

export interface ExtensionConfig {
  apiUrl: string;
  token: string;
  deviceId?: string;
  /** On/off switch for the background stale-first portal check. */
  autoSync: boolean;
  showOverlay: boolean;
  cadenceHours: 4 | 8 | 24;
  /** An application is due when its last activity is older than this many days. */
  staleDays: number;
  /** Local hours 0-23; equal values turn quiet hours off. A range may wrap midnight (22 → 7). */
  quietStart: number;
  quietEnd: number;
}

export interface DueApplication {
  id: string;
  companyName: string;
  jobTitle: string;
  status: string;
  portalUrl: string;
  lastActivityAt: string;
}

/** GET /api/extension/due response. */
export interface DueResponse {
  days: number;
  hosts: Record<string, DueApplication[]>;
}

export type HostState = 'auth_expired';

export interface RunDigest {
  at: string;
  /** Portal pages opened and synced. */
  synced: number;
  updated: number;
  review: number;
  /** Hosts that need the user to sign in again. */
  authExpired: string[];
  /** Hosts whose page timed out or failed. */
  failed: string[];
  /** Hosts whose page would not render in a background tab; retried after a short backoff. */
  hiddenThrottled?: string[];
}

/** Last background visit per host (chrome.storage.local hostRuns): the snapshot behind each outcome. */
export interface HostRun {
  at: string;
  url: string;
  outcome: import('./outcome').VisitOutcomeKind | 'api_error';
  seen: number;
  /** Applications at the last successful render: tells "empty account" from "page didn't render". */
  expected?: number;
  visibilityState: string;
  rafFrames: number;
  shimActive: boolean;
}

export type MessageType =
  | { type: 'PORTAL_DETECTED'; data: PortalDetection }
  | { type: 'GET_DETECTION'; tabId?: number }
  | { type: 'SYNC_APPLICATIONS'; data: PortalDetection }
  | { type: 'SYNC_RESULT'; data: SyncResult }
  | { type: 'GET_CONFIG' }
  | { type: 'CONFIG_UPDATED'; data: ExtensionConfig }
  | { type: 'IMPORT_APPLICATION'; data: ExtractedApplication & { companyName: string } }
  | { type: 'PAIR_CODE'; code: string; label?: string }
  | { type: 'PING' }
  | { type: 'LOGIN_PAGE'; url: string }
  | { type: 'RUN_NOW' };
