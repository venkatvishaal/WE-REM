// Content script: detects career portals and extracts application data
import type { PortalDetection, ExtractedApplication } from '../shared/types';
import { normalizeStatus } from '../shared/status-rules';
import { isWorkdayPortal, extractWorkdayCompany, extractWorkdayApplications } from './adapters/workday';
import { isAmazonPortal, extractAmazonApplications } from './adapters/amazon';
import { isGooglePortal, extractGoogleApplications } from './adapters/google';
import { isMicrosoftPortal, extractMicrosoftApplications } from './adapters/microsoft';
import { isSmartRecruitersPortal, extractSmartRecruitersApplications } from './adapters/smartrecruiters';
import { isLinkedInPortal, extractLinkedInApplications } from './adapters/linkedin';
import { findATSConfig, extractATSApplications } from './adapters/generic-ats';
import { isLikelyCandidateDashboard, extractUniversalApplications } from './universal-engine';

function detectPortal(): PortalDetection {
  const url = window.location.href;
  const hostname = window.location.hostname;
  const port = window.location.port;
  const doc = document;

  const noResult: PortalDetection = {
    isPortal: false, platform: 'none', sourceUrl: url,
    applications: [], confidence: 'low', adapterUsed: 'none',
  };

  // Do not run on the Job Tracker dashboard itself
  if (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '0.0.0.0' ||
    port === '5173' ||
    port === '3001' ||
    doc.title.includes('Job Application Tracker') ||
    doc.title.includes('WE-REM')
  ) {
    return noResult;
  }

  // ── Tier 1: Dedicated Adapters ────────────────────────────────
  if (isWorkdayPortal(url)) {
    const apps = extractWorkdayApplications(doc);
    if (apps.length > 0) {
      return {
        isPortal: true, platform: 'Workday',
        companyHint: extractWorkdayCompany(hostname),
        sourceUrl: url, applications: enrichApps(apps),
        confidence: 'high', adapterUsed: 'dedicated',
      };
    }
  }

  if (isAmazonPortal(url)) {
    const apps = extractAmazonApplications(doc);
    if (apps.length > 0) {
      return {
        isPortal: true, platform: 'Amazon',
        companyHint: 'Amazon', sourceUrl: url,
        applications: enrichApps(apps),
        confidence: 'high', adapterUsed: 'dedicated',
      };
    }
  }

  if (isGooglePortal(url)) {
    const apps = extractGoogleApplications(doc);
    if (apps.length > 0) {
      return {
        isPortal: true, platform: 'Google',
        companyHint: 'Google', sourceUrl: url,
        applications: enrichApps(apps),
        confidence: 'high', adapterUsed: 'dedicated',
      };
    }
  }

  if (isMicrosoftPortal(url)) {
    const apps = extractMicrosoftApplications(doc);
    if (apps.length > 0) {
      return {
        isPortal: true, platform: 'Microsoft',
        companyHint: 'Microsoft', sourceUrl: url,
        applications: enrichApps(apps),
        confidence: 'high', adapterUsed: 'dedicated',
      };
    }
  }

  if (isSmartRecruitersPortal(url)) {
    const apps = extractSmartRecruitersApplications(doc);
    if (apps.length > 0) {
      return {
        isPortal: true, platform: 'SmartRecruiters',
        sourceUrl: url, applications: enrichApps(apps),
        confidence: 'high', adapterUsed: 'dedicated',
      };
    }
  }

  if (isLinkedInPortal(url)) {
    const apps = extractLinkedInApplications(doc);
    if (apps.length > 0) {
      return {
        isPortal: true, platform: 'LinkedIn',
        companyHint: 'LinkedIn', sourceUrl: url,
        applications: enrichApps(apps),
        confidence: 'high', adapterUsed: 'dedicated',
      };
    }
  }

  // ── Tier 2: Generic ATS Adapters ──────────────────────────────
  const atsConfig = findATSConfig(url);
  if (atsConfig) {
    const apps = extractATSApplications(doc, atsConfig);
    if (apps.length > 0) {
      return {
        isPortal: true, platform: atsConfig.name,
        sourceUrl: url, applications: enrichApps(apps),
        confidence: 'high', adapterUsed: 'dedicated',
      };
    }
  }

  // ── Tier 3: Universal Heuristic Engine ────────────────────────
  if (isLikelyCandidateDashboard(doc)) {
    const apps = extractUniversalApplications(doc);
    if (apps.length > 0) {
      const companyFromTitle = doc.title
        .replace(/[\-|–—].*(?:careers|jobs|applications|dashboard|portal).*/i, '')
        .replace(/(?:careers|jobs|applications|dashboard|portal).*$/i, '')
        .trim();

      return {
        isPortal: true, platform: 'Unknown ATS',
        companyHint: companyFromTitle || hostname.replace(/^www\./, '').split('.')[0],
        sourceUrl: url, applications: enrichApps(apps),
        confidence: apps.length >= 2 ? 'medium' : 'low',
        adapterUsed: 'universal',
      };
    }
  }

  return noResult;
}

function enrichApps(apps: ExtractedApplication[]): ExtractedApplication[] {
  return apps.map(app => ({
    ...app,
    normalizedStatus: app.normalizedStatus || normalizeStatus(app.statusRaw)?.status,
    portalUrl: window.location.href,
  }));
}

// ── Run detection and communicate with background ───────────────
let lastDetection: PortalDetection | null = null;

function runDetection() {
  const url = window.location.href;
  if (/\.(js|css|png|jpg|gif|svg|ico|woff|ttf)$/i.test(url)) return;

  lastDetection = detectPortal();

  if (lastDetection.isPortal && lastDetection.applications.length > 0) {
    try {
      if (chrome.runtime?.id) {
        chrome.runtime.sendMessage({ type: 'PORTAL_DETECTED', data: lastDetection }, () => {
          void chrome.runtime.lastError;
        });
      }
    } catch {
      // Extension context invalidated during reload
    }
    injectOverlay(lastDetection);
  }
}

// Listen for messages from popup / background
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === 'GET_DETECTION') {
    if (!lastDetection) runDetection();
    sendResponse(lastDetection);
    return false;
  }
  if (msg.type === 'RE_DETECT') {
    runDetection();
    sendResponse(lastDetection);
    return false;
  }
  if (msg.type === 'SYNC_RESULT') {
    const btn = document.getElementById('jt-sync-btn');
    if (btn) {
      if (msg.data?.error) {
        btn.textContent = 'Connect / Retry';
        btn.style.background = '#ef4444';
        btn.title = msg.data.error;
      } else {
        btn.textContent = `\u2713 ${msg.data?.updated ?? 0} updated`;
        btn.style.background = '#10b981';
      }
    }
    sendResponse({ ok: true });
    return false;
  }
});

// ── In-page overlay ─────────────────────────────────────────────
function injectOverlay(detection: PortalDetection) {
  if (document.getElementById('jt-portal-overlay')) return;

  const updatedCount = detection.applications.filter(a => {
    const norm = normalizeStatus(a.statusRaw);
    return norm && ['rejected', 'position_filled', 'interview', 'offer', 'assessment'].includes(norm.status);
  }).length;

  const container = document.createElement('div');
  container.id = 'jt-portal-overlay';
  container.innerHTML = `
    <div style="
      position: fixed; bottom: 20px; right: 20px; z-index: 999999;
      background: linear-gradient(135deg, #1e293b 0%, #334155 100%);
      color: white; border-radius: 12px; padding: 12px 16px;
      box-shadow: 0 8px 32px rgba(0,0,0,0.3); font-family: -apple-system, BlinkMacSystemFont, sans-serif;
      font-size: 13px; display: flex; align-items: center; gap: 10px;
      cursor: pointer; transition: transform 0.2s, box-shadow 0.2s;
      max-width: 360px; border: 1px solid rgba(255,255,255,0.1);
    " id="jt-overlay-pill">
      <div style="
        background: #3b82f6; border-radius: 8px; width: 32px; height: 32px;
        display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 14px;
        flex-shrink: 0;
      ">${detection.applications.length}</div>
      <div>
        <div style="font-weight: 600; font-size: 13px;">Job Tracker</div>
        <div style="opacity: 0.7; font-size: 11px;">
          ${detection.applications.length} app${detection.applications.length !== 1 ? 's' : ''} found
          ${updatedCount > 0 ? ` · ${updatedCount} with status updates` : ''}
          · ${detection.platform}
        </div>
      </div>
      <div style="
        background: #10b981; color: white; border-radius: 6px; padding: 6px 12px;
        font-size: 11px; font-weight: 600; white-space: nowrap; flex-shrink: 0;
      " id="jt-sync-btn">Sync</div>
      <div style="
        opacity: 0.4; cursor: pointer; padding: 4px; font-size: 16px;
        line-height: 1; flex-shrink: 0;
      " id="jt-close-btn">\u2715</div>
    </div>
  `;

  document.body.appendChild(container);

  const pill = document.getElementById('jt-overlay-pill');
  pill?.addEventListener('mouseenter', () => {
    pill.style.transform = 'translateY(-2px)';
    pill.style.boxShadow = '0 12px 40px rgba(0,0,0,0.4)';
  });
  pill?.addEventListener('mouseleave', () => {
    pill.style.transform = '';
    pill.style.boxShadow = '0 8px 32px rgba(0,0,0,0.3)';
  });

  document.getElementById('jt-close-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    container.remove();
  });

  document.getElementById('jt-sync-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const btn = document.getElementById('jt-sync-btn');
    if (btn) {
      btn.textContent = 'Syncing\u2026';
      btn.style.background = '#6b7280';
    }
    try {
      chrome.runtime.sendMessage({ type: 'SYNC_APPLICATIONS', data: detection }, (res) => {
        void chrome.runtime.lastError;
        if (res?.error && btn) {
          btn.textContent = 'Sync failed';
          btn.style.background = '#ef4444';
          btn.title = res.error;
        }
      });
    } catch {
      if (btn) {
        btn.textContent = 'Reload page';
        btn.style.background = '#ef4444';
      }
    }
  });
}

// Run after page load
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => setTimeout(runDetection, 1500));
} else {
  setTimeout(runDetection, 1500);
}

// Re-run on SPA navigation (Workday, Amazon, LinkedIn are SPAs)
let lastUrl = location.href;
new MutationObserver(() => {
  if (location.href !== lastUrl) {
    lastUrl = location.href;
    document.getElementById('jt-portal-overlay')?.remove();
    lastDetection = null;
    setTimeout(runDetection, 1500);
  }
}).observe(document.documentElement, { childList: true, subtree: true });

// Also re-run on tab clicks (e.g. clicking between Active / Archived on Amazon, Inactive on Workday)
document.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;
  if (!target) return;
  const text = (target.textContent || '').trim();
  if (
    /^(Active|Archived|Inactive|Submitted|Withdrawn|Closed)(\s*\(\d+\))?$/i.test(text) ||
    target.closest('[role="tab"]') ||
    target.closest('.nav-tabs') ||
    target.closest('button[class*="tab"]')
  ) {
    document.getElementById('jt-portal-overlay')?.remove();
    lastDetection = null;
    setTimeout(runDetection, 1000);
  }
});
