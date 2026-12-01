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
  autoSync: boolean;
  showOverlay: boolean;
}

export type MessageType =
  | { type: 'PORTAL_DETECTED'; data: PortalDetection }
  | { type: 'GET_DETECTION'; tabId?: number }
  | { type: 'SYNC_APPLICATIONS'; data: PortalDetection }
  | { type: 'SYNC_RESULT'; data: SyncResult }
  | { type: 'GET_CONFIG' }
  | { type: 'CONFIG_UPDATED'; data: ExtensionConfig }
  | { type: 'IMPORT_APPLICATION'; data: ExtractedApplication & { companyName: string } }
  | { type: 'PING' };
