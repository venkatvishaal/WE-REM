// Shared types between content scripts, background worker, and popup

export interface ExtractedApplication {
  jobTitle: string;
  requisitionId?: string;
  statusRaw: string;
  normalizedStatus?: string;
  appliedDate?: string;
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
  details: Array<{
    jobTitle: string;
    action: 'matched' | 'updated' | 'imported' | 'unmatched';
    previousStatus?: string;
    newStatus?: string;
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
