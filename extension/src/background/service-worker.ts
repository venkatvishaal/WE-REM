// Background service worker — manages state, API communication, badge
import type { PortalDetection, ExtensionConfig, SyncResult, DueResponse, HostState, RunDigest } from '../shared/types';

const DEFAULT_CONFIG: ExtensionConfig = {
  apiUrl: 'http://localhost:3001',
  token: '',
  autoSync: false,
  showOverlay: true,
  cadenceHours: 8,
  staleDays: 7,
  quietStart: 22,
  quietEnd: 7,
};

// ── Config management ───────────────────────────────────────────
async function getConfig(): Promise<ExtensionConfig> {
  const result = await chrome.storage.local.get('config');
  return { ...DEFAULT_CONFIG, ...(result.config || {}) };
}

async function setConfig(config: Partial<ExtensionConfig>): Promise<ExtensionConfig> {
  const current = await getConfig();
  const updated = { ...current, ...config };
  await chrome.storage.local.set({ config: updated });
  return updated;
}

async function ensureDeviceId(): Promise<string> {
  const config = await getConfig();
  if (config.deviceId) return config.deviceId;
  const deviceId = `ext_${crypto.randomUUID()}`;
  await setConfig({ deviceId });
  return deviceId;
}

// ── One-time pairing flow (§8.2 — never relies on cross-site session cookie) ──
async function pairWithCode(code: string, label?: string): Promise<any> {
  const config = await getConfig();
  const url = (config.apiUrl || 'http://localhost:3001').replace(/\/+$/, '');
  const deviceId = await ensureDeviceId();
  const res = await fetch(`${url}/api/extension/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: code.trim(), deviceId, label: label || 'Chrome Extension' }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.token) {
    throw new Error(data?.error || 'Invalid or expired pairing code');
  }
  await setConfig({ token: data.token, apiUrl: url, deviceId });
  return { connected: true, userId: data.userId, deviceId };
}

async function autoConnectTracker(): Promise<any> {
  const config = await getConfig();
  if (config.token) {
    try {
      return await apiRequest('/ping');
    } catch {
      // Token invalid or revoked
    }
  }
  throw new Error('Generate a 1-time Pairing Code in Job Tracker Settings and paste it below.');
}

async function checkOrAutoConnect(): Promise<any> {
  const config = await getConfig();
  if (config.token) {
    try {
      return await apiRequest('/ping');
    } catch {
      // Token expired; try auto-connect
    }
  }
  return await autoConnectTracker();
}

// ── API communication ───────────────────────────────────────────
async function apiRequest(path: string, body?: object): Promise<any> {
  const config = await getConfig();
  if (!config.apiUrl || !config.token) {
    throw new Error('Extension not configured. Set API URL and token in extension settings.');
  }

  const res = await fetch(`${config.apiUrl}/api/extension${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${config.token}`,
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || `HTTP ${res.status}`);
  }

  return res.json();
}

// ── Badge management ────────────────────────────────────────────
const tabDetections = new Map<number, PortalDetection>();

function updateBadge(tabId: number, detection: PortalDetection) {
  if (detection.isPortal && detection.applications.length > 0) {
    chrome.action.setBadgeText({ text: String(detection.applications.length), tabId });
    chrome.action.setBadgeBackgroundColor({ color: '#3B82F6', tabId });
    chrome.action.setTitle({
      title: `Job Tracker: ${detection.applications.length} applications found on ${detection.platform}`,
      tabId,
    });
  } else {
    chrome.action.setBadgeText({ text: '', tabId });
  }
}

// ── Message handling ────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const tabId = sender.tab?.id;

  switch (msg.type) {
    case 'PORTAL_DETECTED':
      if (tabId) {
        tabDetections.set(tabId, msg.data);
        updateBadge(tabId, msg.data);
        const finish = batchTabs.get(tabId);
        if (finish) {
          syncApplications(msg.data, tabId)
            .then(result => finish({ kind: 'synced', result }))
            .catch(() => finish({ kind: 'failed' }));
        }
      }
      clearHostState(msg.data?.sourceUrl).catch(() => {});
      sendResponse({ ok: true });
      return false;

    case 'LOGIN_PAGE':
      if (tabId) batchTabs.get(tabId)?.({ kind: 'login' });
      sendResponse({ ok: true });
      return false;

    case 'RUN_NOW':
      runAndReport()
        .then(digest => sendResponse(digest))
        .catch(err => sendResponse({ error: err?.message || 'Check failed' }));
      return true;

    case 'GET_DETECTION':
      if (msg.tabId) {
        sendResponse(tabDetections.get(msg.tabId) || null);
      } else if (tabId) {
        sendResponse(tabDetections.get(tabId) || null);
      } else {
        sendResponse(null);
      }
      return false;

    case 'SYNC_APPLICATIONS':
      syncApplications(msg.data, tabId)
        .then(result => {
          sendResponse(result);
          if (tabId) {
            chrome.tabs.sendMessage(tabId, { type: 'SYNC_RESULT', data: result }).catch(() => {});
          }
        })
        .catch(err => {
          const errMsg = err?.message || 'Sync failed';
          sendResponse({ error: errMsg });
          if (tabId) {
            chrome.tabs.sendMessage(tabId, { type: 'SYNC_RESULT', data: { error: errMsg } }).catch(() => {});
          }
        });
      return true;

    case 'IMPORT_APPLICATION':
      apiRequest('/import', msg.data)
        .then(result => sendResponse(result))
        .catch(err => sendResponse({ error: err?.message || 'Import failed' }));
      return true;

    case 'GET_CONFIG':
      getConfig()
        .then(sendResponse)
        .catch(() => sendResponse(DEFAULT_CONFIG));
      return true;

    case 'SAVE_CONFIG':
      getConfig()
        .then(async before => {
          const after = await setConfig(msg.data);
          const changed = before.autoSync !== after.autoSync || before.cadenceHours !== after.cadenceHours;
          await scheduleNext(changed);
          return after;
        })
        .then(sendResponse)
        .catch(err => sendResponse({ error: err?.message || 'Save failed' }));
      return true;

    case 'PING':
      checkOrAutoConnect()
        .then(result => sendResponse(result))
        .catch(err => sendResponse({ error: err.message }));
      return true;

    case 'AUTO_CONNECT':
      autoConnectTracker()
        .then(result => sendResponse(result))
        .catch(err => sendResponse({ error: err.message }));
      return true;

    case 'PAIR_CODE':
      pairWithCode(msg.code || '', msg.label)
        .then(result => sendResponse(result))
        .catch(err => sendResponse({ error: err.message }));
      return true;
  }

  return false;
});

async function syncApplications(detection: PortalDetection, tabId?: number): Promise<SyncResult> {
  const result: SyncResult = await apiRequest('/sync', {
    sourceUrl: detection.sourceUrl,
    platform: detection.platform,
    companyHint: detection.companyHint,
    applications: detection.applications,
  });

  if (tabId && result.updated > 0) {
    chrome.action.setBadgeText({ text: `\u2713${result.updated}`, tabId });
    chrome.action.setBadgeBackgroundColor({ color: '#10B981', tabId });
    setTimeout(() => {
      const det = tabDetections.get(tabId);
      if (det) updateBadge(tabId, det);
    }, 3000);
  }

  return result;
}

// Clean up when tabs close
chrome.tabs.onRemoved.addListener((tabId) => {
  tabDetections.delete(tabId);
  batchTabs.get(tabId)?.({ kind: 'failed' });
});

// ── Stale-first background check (alarms) ──────────────────────
// Alarms do not survive a browser restart (no persistAcrossSessions), so every
// entry point below recreates the alarm if it is missing.
const SYNC_ALARM = 'stale-sync';
const DIGEST_ALARM = 'digest-flush';
const TAB_TIMEOUT_MS = 45_000;
const TABS_PER_HOST = 2;

type VisitOutcome = { kind: 'synced'; result: SyncResult } | { kind: 'login' } | { kind: 'failed' };
/** Tabs opened by a batch run → resolver for that tab's outcome. */
const batchTabs = new Map<number, (outcome: VisitOutcome) => void>();
let running = false;

async function scheduleNext(force = false): Promise<void> {
  const config = await getConfig();
  if (!config.autoSync) {
    await chrome.alarms.clear(SYNC_ALARM);
    return;
  }
  if (!force && await chrome.alarms.get(SYNC_ALARM)) return;
  const jitter = 1 + (Math.random() * 0.3 - 0.15);
  await chrome.alarms.create(SYNC_ALARM, { when: Date.now() + config.cadenceHours * 3_600_000 * jitter });
}

function inQuietHours(config: Pick<ExtensionConfig, 'quietStart' | 'quietEnd'>, now = new Date()): boolean {
  const { quietStart: s, quietEnd: e } = config;
  const h = now.getHours();
  if (s === e) return false;
  return s < e ? h >= s && h < e : h >= s || h < e;
}

async function getHostStates(): Promise<Record<string, HostState>> {
  return (await chrome.storage.local.get('hostState')).hostState || {};
}

async function setHostState(host: string, value: HostState | null): Promise<void> {
  const states = await getHostStates();
  if (value) states[host] = value;
  else if (states[host]) delete states[host];
  else return;
  await chrome.storage.local.set({ hostState: states });
}

/** The user (or a batch tab) reached a real portal page: the session is good again. */
async function clearHostState(sourceUrl?: string): Promise<void> {
  if (!sourceUrl) return;
  await setHostState(new URL(sourceUrl).hostname, null);
}

/** With the optional cookies permission: no cookies at all for the portal means signed out. */
async function looksSignedOut(url: string): Promise<boolean> {
  if (!await chrome.permissions.contains({ permissions: ['cookies'] })) return false;
  // shortcut: portals that keep the session only in localStorage read as signed out; the user's next visit clears it.
  return (await chrome.cookies.getAll({ url })).length === 0;
}

async function visit(windowId: number, url: string): Promise<VisitOutcome> {
  const tab = await chrome.tabs.create({ windowId, url, active: false });
  const id = tab.id!;
  return new Promise(resolve => {
    const timer = setTimeout(() => finish({ kind: 'failed' }), TAB_TIMEOUT_MS);
    const finish = (outcome: VisitOutcome) => {
      if (!batchTabs.has(id)) return;
      clearTimeout(timer);
      batchTabs.delete(id);
      chrome.tabs.remove(id).catch(() => {});
      resolve(outcome);
    };
    batchTabs.set(id, finish);
  });
}

async function checkHost(windowId: number, host: string, urls: string[], digest: RunDigest): Promise<void> {
  const queue = [...urls];
  let expired = false;
  let failed = false;
  const worker = async () => {
    while (queue.length && !expired) {
      const outcome = await visit(windowId, queue.shift()!).catch((): VisitOutcome => ({ kind: 'failed' }));
      if (outcome.kind === 'login') expired = true;
      else if (outcome.kind === 'failed') failed = true;
      else {
        digest.synced++;
        digest.updated += outcome.result.updated || 0;
        digest.review += outcome.result.review || 0;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(TABS_PER_HOST, urls.length) }, worker));
  if (expired) {
    await setHostState(host, 'auth_expired');
    digest.authExpired.push(host);
  } else if (failed) {
    digest.failed.push(host);
  }
}

async function runBatch(): Promise<RunDigest> {
  if (running) throw new Error('A check is already running');
  running = true;
  // Extension API calls reset the worker's 30 s idle timer while tabs load.
  const keepAlive = setInterval(() => { chrome.runtime.getPlatformInfo().catch(() => {}); }, 20_000);
  const digest: RunDigest = { at: new Date().toISOString(), synced: 0, updated: 0, review: 0, authExpired: [], failed: [] };
  let windowId: number | undefined;
  try {
    const config = await getConfig();
    const due: DueResponse = await apiRequest(`/due?days=${encodeURIComponent(config.staleDays)}`);
    const states = await getHostStates();
    const work: Array<[string, string[]]> = [];
    for (const [host, apps] of Object.entries(due.hosts || {})) {
      if (states[host] === 'auth_expired') continue;
      if (!await chrome.permissions.contains({ origins: [`https://${host}/*`] })) continue;
      const urls = [...new Set(apps.map(a => a.portalUrl).filter(u => u.startsWith('https://')))];
      if (!urls.length) continue;
      if (await looksSignedOut(urls[0])) {
        await setHostState(host, 'auth_expired');
        digest.authExpired.push(host);
        continue;
      }
      work.push([host, urls]);
    }
    if (work.length) {
      const win = await chrome.windows.create({ focused: false, state: 'minimized' });
      windowId = win.id!;
      await Promise.all(work.map(([host, urls]) => checkHost(windowId!, host, urls, digest)));
    }
    return digest;
  } finally {
    clearInterval(keepAlive);
    if (windowId !== undefined) chrome.windows.remove(windowId).catch(() => {});
    running = false;
  }
}

function mergeDigests(a: RunDigest, b: RunDigest): RunDigest {
  return {
    at: b.at,
    synced: a.synced + b.synced,
    updated: a.updated + b.updated,
    review: a.review + b.review,
    authExpired: [...new Set([...a.authExpired, ...b.authExpired])],
    failed: [...new Set([...a.failed, ...b.failed])],
  };
}

function nextHour(hour: number): number {
  const d = new Date();
  d.setHours(hour, 0, 0, 0);
  if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
  return d.getTime();
}

async function deliverDigest(digest: RunDigest): Promise<void> {
  if (!digest.synced && !digest.authExpired.length && !digest.failed.length) return;
  if (!await chrome.permissions.contains({ permissions: ['notifications'] })) return;
  const config = await getConfig();
  if (inQuietHours(config)) {
    const { pendingDigest } = await chrome.storage.local.get('pendingDigest');
    await chrome.storage.local.set({ pendingDigest: pendingDigest ? mergeDigests(pendingDigest, digest) : digest });
    await chrome.alarms.create(DIGEST_ALARM, { when: nextHour(config.quietEnd) });
    return;
  }
  const lines = [`Checked ${digest.synced} portal page${digest.synced === 1 ? '' : 's'}: ${digest.updated} updated, ${digest.review} to review.`];
  if (digest.authExpired.length) lines.push(`Sign in again: ${digest.authExpired.join(', ')}`);
  if (digest.failed.length) lines.push(`No answer from: ${digest.failed.join(', ')}`);
  await chrome.notifications.create(`digest-${digest.at}`, {
    type: 'basic', iconUrl: 'icons/icon-128.png', title: 'Job Tracker portal check', message: lines.join('\n'),
  });
}

async function flushDigest(): Promise<void> {
  const { pendingDigest } = await chrome.storage.local.get('pendingDigest');
  if (!pendingDigest) return;
  await chrome.storage.local.set({ pendingDigest: null });
  await deliverDigest(pendingDigest);
}

async function runAndReport(): Promise<RunDigest> {
  try {
    const digest = await runBatch();
    await deliverDigest(digest).catch(() => {});
    return digest;
  } finally {
    await scheduleNext(true).catch(() => {});
  }
}

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === SYNC_ALARM) {
    getConfig()
      .then(c => (c.autoSync ? runAndReport() : undefined))
      .catch(err => console.warn('[JT] portal check failed', err));
  } else if (alarm.name === DIGEST_ALARM) {
    flushDigest().catch(() => {});
  }
});

// Optional-permission hosts have no static content script; inject the detector into batch tabs.
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'complete' && batchTabs.has(tabId)) {
    chrome.scripting.executeScript({ target: { tabId }, files: ['dist/content/detector.js'] }).catch(() => {});
  }
});

chrome.runtime.onStartup.addListener(() => { scheduleNext().catch(() => {}); });
chrome.runtime.onInstalled.addListener(() => { scheduleNext().catch(() => {}); });
scheduleNext().catch(() => {});
