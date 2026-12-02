// Content script: detects career portals and extracts application data
import type { PortalDetection, ExtractedApplication } from '../shared/types';
import { normalizeStatus } from '../shared/status-rules';
import { finalizePortalDates } from '../shared/date-extractor';
import { isWorkdayPortal, extractWorkdayCompany, extractWorkdayApplications } from './adapters/workday';
import { isAmazonPortal, extractAmazonApplications } from './adapters/amazon';
import { isGooglePortal, extractGoogleApplications } from './adapters/google';
import { isMicrosoftPortal, extractMicrosoftApplications } from './adapters/microsoft';
import { isSmartRecruitersPortal, extractSmartRecruitersApplications } from './adapters/smartrecruiters';
import { isLinkedInPortal, extractLinkedInApplications } from './adapters/linkedin';
import { findATSConfig, extractATSApplications } from './adapters/generic-ats';
import { isLikelyCandidateDashboard, extractUniversalApplications } from './universal-engine';

function extractCompanyHint(doc: Document, hostname: string): string {
  const titleParts = doc.title
    .split(/\s*[|–—\-:]\s*/)
    .map(p => p.trim())
    .filter(p =>
      p.length >= 2 &&
      !/^(?:my applications|applications|application status|application history|candidate home|candidate portal|dashboard|careers|jobs|portal|home|sign in|login|welcome)$/i.test(p),
    );
  if (titleParts.length > 0) {
    return titleParts[0];
  }

  const ogSite = doc.querySelector('meta[property="og:site_name"]')?.getAttribute('content')?.trim();
  if (ogSite) return ogSite;

  // Generic ATS domains shouldn't become company names if footer/title offers a company domain
  const hostSlug = hostname.replace(/^www\./, '').split('.')[0];
  return hostSlug.charAt(0).toUpperCase() + hostSlug.slice(1);
}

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

  if (!doc.body) {
    return noResult;
  }

  const companyHint = extractCompanyHint(doc, hostname);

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
        companyHint,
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
        companyHint,
        sourceUrl: url, applications: enrichApps(apps),
        confidence: 'high', adapterUsed: 'dedicated',
      };
    }
  }

  // ── Tier 3: Universal Heuristic Engine (works on any portal / table fallback) ──
  if (isLikelyCandidateDashboard(doc)) {
    const apps = extractUniversalApplications(doc);
    if (apps.length > 0) {
      const detectedPlatform =
        isWorkdayPortal(url) ? 'Workday' :
        atsConfig ? atsConfig.name :
        /omterra\.com|avature/i.test(url) ? 'Career Portal' :
        'Career Portal';

      return {
        isPortal: true, platform: detectedPlatform,
        companyHint,
        sourceUrl: url, applications: enrichApps(apps),
        confidence: apps.length >= 2 ? 'high' : 'medium',
        adapterUsed: 'universal',
      };
    }
  }

  return noResult;
}

/** Text around the job title on the page, so the backend can tell a status from a button or a promotion. */
function contextFor(title: string, pageText: string): string | undefined {
  const i = pageText.toLowerCase().indexOf(title.toLowerCase());
  if (i < 0) return undefined;
  return pageText.slice(Math.max(0, i - 300), i + 1200).replace(/\s+/g, ' ').trim().slice(0, 1500);
}

/** Was this status text taken from a clickable element (button/link) rather than a status field? */
function statusElementFor(statusRaw: string): ExtractedApplication['statusElement'] {
  const wanted = statusRaw.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!wanted) return undefined;
  for (const el of Array.from(document.querySelectorAll('button, a, [role="button"], input[type="submit"]'))) {
    const text = ((el as HTMLElement).innerText || (el as HTMLInputElement).value || '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (text === wanted) return el.tagName === 'A' ? 'link' : 'button';
  }
  return 'status_field';
}

function enrichApps(apps: ExtractedApplication[]): ExtractedApplication[] {
  const pageText = document.body?.innerText || '';
  return apps.map(app => {
    const statusElement = app.statusElement || statusElementFor(app.statusRaw);
    const isAction = statusElement === 'button' || statusElement === 'link';
    return finalizePortalDates({
      ...app,
      statusElement,
      context: app.context || contextFor(app.jobTitle, pageText),
      normalizedStatus: app.normalizedStatus || normalizeStatus(app.statusRaw, { isAction })?.status,
      portalUrl: window.location.href,
    });
  });
}

// ── Run detection and communicate with background ───────────────
let lastDetection: PortalDetection | null = null;

function runDetection() {
  const url = window.location.href;
  if (/\.(js|css|png|jpg|gif|svg|ico|woff|ttf)$/i.test(url)) return;
  if (!document.body) return;

  try {
    lastDetection = detectPortal();
  } catch {
    return;
  }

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
  } else if (isLoginPage() && lastLoginUrl !== url) {
    lastLoginUrl = url;
    try {
      if (chrome.runtime?.id) {
        chrome.runtime.sendMessage({ type: 'LOGIN_PAGE', url }, () => {
          void chrome.runtime.lastError;
        });
      }
    } catch {
      // Extension context invalidated during reload
    }
  }
}

let lastLoginUrl: string | null = null;

/** A visible password field, or a sign-in URL: the portal session has expired. */
function isLoginPage(): boolean {
  const pw = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="password"]'))
    .some(el => el.offsetParent !== null);
  return pw || /\/(?:log-?in|sign-?in|logon|sso|auth)\b/i.test(location.pathname);
}

function makeEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  styles: Partial<CSSStyleDeclaration>,
  text?: string,
  id?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  Object.assign(el.style, styles);
  if (text !== undefined) el.textContent = text;
  if (id) el.id = id;
  return el;
}

// ── In-page overlay (DOM APIs only — safe under strict TrustedHTML CSP) ──
function injectOverlay(detection: PortalDetection) {
  if (!document.body || document.getElementById('jt-portal-overlay')) return;

  const updatedCount = detection.applications.filter(a => {
    const norm = normalizeStatus(a.statusRaw);
    return !norm || ['rejected', 'inactive', 'withdrawn', 'on_hold'].includes(norm.status);
  }).length;

  const container = makeEl('div', {}, undefined, 'jt-portal-overlay');
  const pill = makeEl('div', {
    position: 'fixed', bottom: '20px', right: '20px', zIndex: '999999',
    background: 'linear-gradient(135deg, #1e293b 0%, #334155 100%)',
    color: 'white', borderRadius: '12px', padding: '12px 16px',
    boxShadow: '0 8px 32px rgba(0,0,0,0.3)',
    fontFamily: '-apple-system, BlinkMacSystemFont, sans-serif',
    fontSize: '13px', display: 'flex', alignItems: 'center', gap: '10px',
    cursor: 'pointer', transition: 'transform 0.2s, box-shadow 0.2s',
    maxWidth: '360px', border: '1px solid rgba(255,255,255,0.1)',
  }, undefined, 'jt-overlay-pill');

  const countBadge = makeEl('div', {
    background: '#3b82f6', borderRadius: '8px', width: '32px', height: '32px',
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    fontWeight: '700', fontSize: '14px', flexShrink: '0',
  }, String(detection.applications.length));

  const infoWrap = makeEl('div', {});
  const infoTitle = makeEl('div', { fontWeight: '600', fontSize: '13px' }, 'Job Tracker');
  const plural = detection.applications.length !== 1 ? 's' : '';
  const updatesText = updatedCount > 0 ? ` · ${updatedCount} with status updates` : '';
  const infoSub = makeEl(
    'div',
    { opacity: '0.7', fontSize: '11px' },
    `${detection.applications.length} app${plural} found${updatesText} · ${detection.platform}`,
  );
  infoWrap.append(infoTitle, infoSub);

  const syncBtn = makeEl('div', {
    background: '#10b981', color: 'white', borderRadius: '6px', padding: '6px 12px',
    fontSize: '11px', fontWeight: '600', whiteSpace: 'nowrap', flexShrink: '0',
  }, 'Sync', 'jt-sync-btn');

  const closeBtn = makeEl('div', {
    opacity: '0.4', cursor: 'pointer', padding: '4px',
    fontSize: '16px', lineHeight: '1', flexShrink: '0',
  }, '\u2715', 'jt-close-btn');

  pill.append(countBadge, infoWrap, syncBtn, closeBtn);
  container.appendChild(pill);
  document.body.appendChild(container);

  pill.addEventListener('mouseenter', () => {
    pill.style.transform = 'translateY(-2px)';
    pill.style.boxShadow = '0 12px 40px rgba(0,0,0,0.4)';
  });
  pill.addEventListener('mouseleave', () => {
    pill.style.transform = '';
    pill.style.boxShadow = '0 8px 32px rgba(0,0,0,0.3)';
  });

  closeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    container.remove();
  });

  syncBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    syncBtn.textContent = 'Syncing\u2026';
    syncBtn.style.background = '#6b7280';
    try {
      if (!chrome.runtime?.id) {
        syncBtn.textContent = 'Reload page';
        syncBtn.style.background = '#ef4444';
        return;
      }
      chrome.runtime.sendMessage({ type: 'SYNC_APPLICATIONS', data: detection }, (res) => {
        const lastErr = chrome.runtime.lastError;
        if (lastErr || res?.error) {
          syncBtn.textContent = 'Sync failed';
          syncBtn.style.background = '#ef4444';
          syncBtn.title = res?.error || lastErr?.message || 'Extension message failed';
        }
      });
    } catch {
      syncBtn.textContent = 'Reload page';
      syncBtn.style.background = '#ef4444';
    }
  });
}

function scheduleDetection() {
  setTimeout(() => {
    runDetection();
    if (!lastDetection || lastDetection.applications.length === 0) {
      setTimeout(runDetection, 2500);
    }
  }, 1000);
}

// Guard against duplicate listeners/observers when injected via chrome.scripting.executeScript
interface WindowWithJT extends Window {
  __jtDetectorInitialized?: boolean;
}
const jtWindow = window as WindowWithJT;

if (!jtWindow.__jtDetectorInitialized) {
  jtWindow.__jtDetectorInitialized = true;

  if (chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg.type === 'GET_DETECTION') {
        if (!lastDetection || !lastDetection.isPortal || lastDetection.applications.length === 0) {
          runDetection();
        }
        sendResponse(lastDetection);
        return false;
      }
      if (msg.type === 'RE_DETECT') {
        document.getElementById('jt-portal-overlay')?.remove();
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
      return false;
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', scheduleDetection);
  } else {
    scheduleDetection();
  }

  // Re-run on SPA navigation or late async table rendering
  let lastUrl = location.href;
  let mutationDebounce: ReturnType<typeof setTimeout> | null = null;
  if (document.documentElement) {
    new MutationObserver(() => {
      if (location.href !== lastUrl) {
        lastUrl = location.href;
        document.getElementById('jt-portal-overlay')?.remove();
        lastDetection = null;
        setTimeout(runDetection, 1200);
        return;
      }
      if (!lastDetection || lastDetection.applications.length === 0) {
        if (mutationDebounce) clearTimeout(mutationDebounce);
        mutationDebounce = setTimeout(runDetection, 800);
      }
    }).observe(document.documentElement, { childList: true, subtree: true });
  }

  // Also re-run on tab clicks (e.g. clicking between Active / Archived on Amazon, Inactive on Workday)
  document.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null;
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
}
