// Portal Sync Service — ingests application data from the browser extension
// and matches it against existing tracked applications.
import { dbAll, dbGet, dbRun } from '../db/database';
import { generateId } from '../utils/crypto';
import { canTransitionStatus, formatTenantName } from '../utils/workday-patterns';
import { notifyStatusChange, dispatch } from './notification.service';
import { responseOf } from './parser.service';

// ── Types ──────────────────────────────────────────────────────
export interface ExtensionApplication {
  jobTitle: string;
  requisitionId?: string;
  statusRaw: string;
  normalizedStatus?: string;
  appliedDate?: string;
  location?: string;
  portalUrl?: string;
}

export interface SyncPayload {
  sourceUrl: string;
  platform: string;
  companyHint?: string;
  applications: ExtensionApplication[];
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

// ── Status Normalization ────────────────────────────────────────
const PORTAL_STATUS_RULES: Array<[RegExp, string]> = [
  // Specific closed / filled first
  [/position (?:has been )?filled|job (?:is |has been )?closed|requisition closed|posting closed/i, 'position_filled'],
  // Rejections / Inactive
  [/not selected|no longer (?:under |being )?consider|not (?:been )?offered|declined|unsuccessful/i, 'rejected'],
  [/rejected|not moving forward|not proceed|regret to inform|unable to offer/i, 'rejected'],
  [/inactive|archived|\bclosed\b|expired|cancelled|not shortlisted/i, 'rejected'],
  [/withdrawn|withdrew|retracted/i, 'withdrawn'],
  // Positive progressions
  [/\boffer\b|offer extended|offer accepted|conditional offer/i, 'offer'],
  [/interview|phone screen|video call|on-?site|virtual interview|meet the team/i, 'interview'],
  [/assessment|test|coding challenge|technical evaluation|aptitude|online test/i, 'assessment'],
  [/screening|recruiter review|initial review|pre-screen/i, 'screening'],
  [/in consideration|under review|in review|reviewing|in process|being reviewed/i, 'under_review'],
  [/received|submitted|applied|application received|new|in progress/i, 'applied'],
  [/acknowledged|confirmed|thank you/i, 'acknowledged'],
];

export function normalizePortalStatus(rawText: string): string | undefined {
  const text = rawText.trim();
  if (!text) return undefined;
  for (const [regex, status] of PORTAL_STATUS_RULES) {
    if (regex.test(text)) return status;
  }
  return undefined;
}

// ── Fuzzy Title Matching ────────────────────────────────────────
function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function titleSimilarity(a: string, b: string): number {
  const na = normalizeTitle(a);
  const nb = normalizeTitle(b);
  if (na === nb) return 1.0;
  // Jaccard similarity on word sets
  const setA = new Set(na.split(' '));
  const setB = new Set(nb.split(' '));
  const intersection = new Set([...setA].filter(x => setB.has(x)));
  const union = new Set([...setA, ...setB]);
  return union.size > 0 ? intersection.size / union.size : 0;
}

// ── Host extraction ─────────────────────────────────────────────
function extractHost(url: string): string {
  try { return new URL(url).hostname; } catch { return ''; }
}

function parseDateToIsoDate(rawDate?: string): string | null {
  if (!rawDate) return null;
  try {
    const d = new Date(rawDate);
    if (!isNaN(d.getTime())) {
      return d.toISOString().slice(0, 10);
    }
  } catch {}
  return null;
}

// ── Core Sync Logic ─────────────────────────────────────────────
export async function syncExtensionApplications(userId: string, payload: SyncPayload): Promise<SyncResult> {
  const result: SyncResult = { matched: 0, updated: 0, unmatched: 0, newlyImported: 0, details: [] };
  const now = new Date().toISOString();
  const host = extractHost(payload.sourceUrl);
  const claimedDbIds = new Set<string>();

  // Get all user applications for matching
  const dbApps = await dbAll<{
    id: string; company_name: string; job_title: string;
    requisition_id: string | null; portal_url: string | null;
    portal_tenant: string | null; status: string; applied_at: string;
  }>(
    'SELECT id, company_name, job_title, requisition_id, portal_url, portal_tenant, status, applied_at FROM applications WHERE user_id = ?',
    [userId],
  );

  for (const extApp of payload.applications) {
    const detectedStatus = extApp.normalizedStatus || normalizePortalStatus(extApp.statusRaw);

    // ── Tier 1: Match by requisition ID ────────────────────────
    let match = extApp.requisitionId
      ? dbApps.find(a => !claimedDbIds.has(a.id) && a.requisition_id && a.requisition_id.toLowerCase() === extApp.requisitionId!.toLowerCase())
      : undefined;

    // ── Tier 2: Match by portal host + job title ───────────────
    if (!match && host) {
      match = dbApps.find(a =>
        !claimedDbIds.has(a.id) &&
        a.portal_url && extractHost(a.portal_url) === host &&
        titleSimilarity(a.job_title, extApp.jobTitle) >= 0.75,
      );
    }

    // ── Tier 3: Match by company hint + job title ──────────────
    if (!match && payload.companyHint) {
      const companyLower = payload.companyHint.toLowerCase();
      match = dbApps.find(a =>
        !claimedDbIds.has(a.id) &&
        (a.company_name.toLowerCase().includes(companyLower) || companyLower.includes(a.company_name.toLowerCase())) &&
        titleSimilarity(a.job_title, extApp.jobTitle) >= 0.75,
      );
    }

    // ── Tier 4: Broad title match across all apps ──────────────
    if (!match) {
      const candidates = dbApps
        .filter(a => !claimedDbIds.has(a.id))
        .map(a => ({ app: a, sim: titleSimilarity(a.job_title, extApp.jobTitle) }))
        .filter(c => c.sim >= 0.85)
        .sort((a, b) => b.sim - a.sim);
      if (candidates.length === 1) match = candidates[0].app;
    }

    // ── Tier 5: Match generic "Position Applied" by company + applied date (STRICT date match) ──
    if (!match) {
      const companyQuery = (payload.companyHint || host || '').toLowerCase();
      const extIsoDate = parseDateToIsoDate(extApp.appliedDate);

      match = dbApps.find(a => {
        if (claimedDbIds.has(a.id)) return false;
        const isGeneric = a.job_title === 'Position Applied' || a.job_title.toLowerCase().includes('position applied');
        if (!isGeneric) return false;
        const compLower = a.company_name.toLowerCase();
        const companyMatch = companyQuery && (compLower.includes(companyQuery) || companyQuery.includes(compLower));
        if (!companyMatch) return false;

        // Date MUST match within 3 days
        if (extIsoDate && a.applied_at) {
          const aIso = a.applied_at.slice(0, 10);
          const diffMs = Math.abs(new Date(aIso).getTime() - new Date(extIsoDate).getTime());
          return diffMs <= 3 * 24 * 3600 * 1000;
        }
        return false;
      });
    }

    if (match) {
      claimedDbIds.add(match.id);
      result.matched++;

      // Upgrade placeholder title "Position Applied" to the real role!
      if (
        (match.job_title === 'Position Applied' || match.job_title.toLowerCase().includes('position applied')) &&
        extApp.jobTitle &&
        extApp.jobTitle !== 'Position Applied'
      ) {
        await dbRun('UPDATE applications SET job_title = ?, updated_at = ? WHERE id = ?', [extApp.jobTitle, now, match.id]);
        match.job_title = extApp.jobTitle;
      }

      // Upgrade requisition ID if missing
      if (!match.requisition_id && extApp.requisitionId) {
        await dbRun('UPDATE applications SET requisition_id = ?, updated_at = ? WHERE id = ?', [extApp.requisitionId, now, match.id]);
        match.requisition_id = extApp.requisitionId;
      }

      // Record portal snapshot
      await dbRun(
        `INSERT INTO portal_snapshots (id, application_id, snapshot_data, verification_mode, status_detected, captured_at)
         VALUES (?, ?, ?, 'extension', ?, ?)`,
        [generateId(), match.id, JSON.stringify({ raw: extApp.statusRaw.slice(0, 300), platform: payload.platform }), detectedStatus || null, now],
      );

      // Update portal_url if missing
      if (!match.portal_url && extApp.portalUrl) {
        await dbRun('UPDATE applications SET portal_url = ? WHERE id = ?', [extApp.portalUrl, match.id]);
      }

      // Allow status update (including correcting an incorrect rejection when verified as active by req ID)
      const canUpdate = detectedStatus && detectedStatus !== match.status && (
        canTransitionStatus(match.status, detectedStatus) ||
        (match.requisition_id && extApp.requisitionId === match.requisition_id && /(?:submitted|under consideration)/i.test(extApp.statusRaw))
      );

      if (canUpdate) {
        const prevStatus = match.status;
        const newStatus = detectedStatus!;
        const eventType = newStatus === 'under_review' ? 'status_change' : newStatus;
        await dbRun(
          `UPDATE applications SET status = ?, last_activity_at = ?, updated_at = ?,
           portal_verification_mode = 'extension' WHERE id = ?`,
          [newStatus, now, now, match.id],
        );

        // Record response timing
        const response = responseOf({ eventType, statusHint: newStatus });
        if (response) {
          await dbRun(
            `UPDATE applications SET first_response_at = COALESCE(first_response_at, ?),
             last_response_type = ?, last_response_at = ?, last_response_source = 'portal' WHERE id = ?`,
            [now, response, now, match.id],
          );
        }

        // Timeline event
        await dbRun(
          `INSERT INTO timeline_events (id, application_id, event_type, source, title, description, metadata, occurred_at)
           VALUES (?, ?, ?, 'extension', ?, ?, ?, ?)`,
          [generateId(), match.id, eventType,
           `Portal: ${newStatus.replace(/_/g, ' ')}`,
           `Extension sync from ${payload.platform}: "${extApp.statusRaw.slice(0, 160)}"`,
           JSON.stringify({ status_from: prevStatus, status_to: newStatus, platform: payload.platform }),
           now],
        );

        // Notify user
        await notifyStatusChange(userId, match.id, match.company_name, match.job_title, prevStatus, newStatus);
        result.updated++;
        result.details.push({ jobTitle: extApp.jobTitle, action: 'updated', previousStatus: prevStatus, newStatus });
      } else {
        result.details.push({ jobTitle: extApp.jobTitle, action: 'matched' });
      }
    } else {
      // Auto-import untracked application from portal
      const company = payload.companyHint || formatTenantName(host) || 'Company';
      const appliedIso = parseDateToIsoDate(extApp.appliedDate)
        ? new Date(extApp.appliedDate!).toISOString()
        : now;
      await importExtensionApplication(userId, {
        ...extApp,
        companyName: company,
        appliedDate: appliedIso,
      });
      result.newlyImported++;
      result.details.push({ jobTitle: extApp.jobTitle, action: 'imported', newStatus: detectedStatus });
    }
  }

  // Log sync event
  await dbRun(
    `INSERT INTO sync_log (id, user_id, sync_type, status, emails_fetched, apps_created, apps_updated, started_at, completed_at)
     VALUES (?, ?, 'extension_sync', 'completed', 0, ?, ?, ?, ?)`,
    [generateId(), userId, result.newlyImported, result.updated, now, now],
  );

  return result;
}

// ── Import untracked applications ───────────────────────────────
export async function importExtensionApplication(userId: string, app: ExtensionApplication & { companyName: string }): Promise<{ id: string }> {
  const now = new Date().toISOString();
  const id = generateId();
  const status = app.normalizedStatus || normalizePortalStatus(app.statusRaw) || 'applied';

  await dbRun(
    `INSERT INTO applications (id, user_id, company_name, job_title, requisition_id, portal_url, status,
     portal_verification_mode, location, applied_at, last_activity_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'extension', ?, ?, ?, ?, ?)`,
    [id, userId, app.companyName, app.jobTitle, app.requisitionId || null, app.portalUrl || null,
     status, app.location || null, app.appliedDate || now, now, now, now],
  );

  await dbRun(
    `INSERT INTO timeline_events (id, application_id, event_type, source, title, description, occurred_at)
     VALUES (?, ?, 'acknowledged', 'extension', 'Imported from browser extension', ?, ?)`,
    [generateId(), id, `Imported from portal with status: ${status}`, now],
  );

  await dispatch(userId, {
    type: 'sync',
    applicationId: id,
    title: `New application imported — ${app.companyName}`,
    body: `${app.jobTitle} was imported from the browser extension.`,
  });

  return { id };
}

// ── Extension API token management ──────────────────────────────
export async function generateExtensionToken(userId: string): Promise<string> {
  const token = `jt_ext_${generateId().replace(/-/g, '')}`;
  await dbRun(
    `INSERT INTO settings (user_id, key, value, updated_at) VALUES (?, 'extension_token', ?, ?)
     ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [userId, token, new Date().toISOString()],
  );
  return token;
}

export async function validateExtensionToken(token: string): Promise<string | null> {
  if (!token || !token.startsWith('jt_ext_')) return null;
  const row = await dbGet<{ user_id: string }>(`SELECT user_id FROM settings WHERE key = 'extension_token' AND value = ?`, [token]);
  return row?.user_id || null;
}
