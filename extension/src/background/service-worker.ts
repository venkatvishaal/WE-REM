// Background service worker — manages state, API communication, badge
import type { PortalDetection, ExtensionConfig, SyncResult, DueResponse, HostState, HostRun, RunDigest } from '../shared/types';
import { classifyOutcome, HIDDEN_FALLBACK_SHARE, HIDDEN_THROTTLED_BACKOFF_MS, type VisitProbe } from '../shared/outcome';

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
            .then(result => finish({ kind: 'synced', result, seen: msg.data.applications?.length || 0 }))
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

type VisitOutcome =
  | { kind: 'synced'; result: SyncResult; seen: number }
  | { kind: 'login' }
  | { kind: 'timeout' }
  | { kind: 'failed' };
/** Tabs opened by a batch run → resolver for that tab's outcome. */
const batchTabs = new Map<number, (outcome: VisitOutcome) => void>();
let running = false;

const GLOBAL_TABS = 4; // across all hosts, on top of TABS_PER_HOST
let freeSlots = GLOBAL_TABS;
const slotWaiters: Array<() => void> = [];
async function withTabSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (freeSlots > 0) freeSlots--;
  else await new Promise<void>(resolve => slotWaiters.push(resolve));
  try {
    return await fn();
  } finally {
    const next = slotWaiters.shift(); // hand the slot straight over so a newcomer can't squeeze past the cap
    if (next) next();
    else freeSlots++;
  }
}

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

/** The user (or a batch tab) reached a real portal page: the session is good again and any backoff ends. */
async function clearHostState(sourceUrl?: string): Promise<void> {
  if (!sourceUrl) return;
  const host = new URL(sourceUrl).hostname;
  await setHostState(host, null);
  const { hostBackoff = {} } = await chrome.storage.local.get('hostBackoff');
  if (hostBackoff[host]) {
    delete hostBackoff[host];
    await chrome.storage.local.set({ hostBackoff });
  }
}

/** With the optional cookies permission: no cookies at all for the portal means signed out. */
async function looksSignedOut(url: string): Promise<boolean> {
  if (!await chrome.permissions.contains({ permissions: ['cookies'] })) return false;
  // shortcut: portals that keep the session only in localStorage read as signed out; the user's next visit clears it.
  return (await chrome.cookies.getAll({ url })).length === 0;
}

/** Opens url in a new background tab (or navigates reuseTabId) and waits for the detector's verdict or the timeout. */
async function visit(windowId: number, url: string, reuseTabId?: number): Promise<{ tabId: number; outcome: VisitOutcome }> {
  const tabId = reuseTabId ?? (await chrome.tabs.create({ windowId, url, active: false })).id!;
  tabDetections.delete(tabId);
  const outcome = new Promise<VisitOutcome>(resolve => {
    const timer = setTimeout(() => finish({ kind: 'timeout' }), TAB_TIMEOUT_MS);
    const finish = (o: VisitOutcome) => {
      if (!batchTabs.has(tabId)) return;
      clearTimeout(timer);
      batchTabs.delete(tabId);
      resolve(o);
    };
    batchTabs.set(tabId, finish);
  });
  if (reuseTabId !== undefined) await chrome.tabs.update(tabId, { url, active: true });
  return { tabId, outcome: await outcome };
}

/** Page-world state over 500 ms: is the tab hidden, does (possibly shimmed) rAF tick, did the shim take. */
async function probeTab(tabId: number): Promise<Pick<VisitProbe, 'visibilityState' | 'rafFrames' | 'shimActive'>> {
  const [r] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: () => new Promise<{ visibilityState: string; rafFrames: number; shimActive: boolean }>(resolve => {
      let frames = 0;
      const t0 = performance.now();
      const tick = () => { frames++; if (performance.now() - t0 < 500) requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
      setTimeout(() => resolve({
        visibilityState: document.visibilityState,
        rafFrames: frames,
        shimActive: (window as any).__jtRafShim === true,
      }), 500);
    }),
  }).catch(() => [] as Array<{ result?: undefined }>);
  return r?.result ?? { visibilityState: 'unknown', rafFrames: 0, shimActive: false };
}

interface PassContext { windowId: number; runs: Record<string, HostRun>; digest: RunDigest; throttled: Array<{ host: string; url: string }>; visits: number }

/** One visit → one classified outcome, recorded on the host's snapshot (hostRuns). */
async function visitAndRecord(ctx: PassContext, host: string, url: string, dueOnHost: number, reuseTabId?: number): Promise<HostRun['outcome']> {
  const { tabId, outcome } = await visit(ctx.windowId, url, reuseTabId);
  const probe = await probeTab(tabId);
  if (reuseTabId === undefined) chrome.tabs.remove(tabId).catch(() => {});
  const prev = ctx.runs[host];
  const seen = outcome.kind === 'synced' ? outcome.seen : 0;
  const kind: HostRun['outcome'] = outcome.kind === 'failed'
    ? 'api_error'
    : classifyOutcome({ login: outcome.kind === 'login', seen, ...probe, expected: prev?.expected, dueOnHost });
  ctx.visits++;
  ctx.runs[host] = { at: new Date().toISOString(), url, outcome: kind, seen, expected: kind === 'synced' ? seen : prev?.expected, ...probe };
  if (outcome.kind === 'synced') {
    ctx.digest.synced++;
    ctx.digest.updated += outcome.result.updated || 0;
    ctx.digest.review += outcome.result.review || 0;
  }
  return kind;
}

async function checkHost(ctx: PassContext, host: string, urls: string[], dueOnHost: number): Promise<void> {
  const queue = [...urls];
  let expired = false;
  let failed = false;
  const worker = async () => {
    while (queue.length && !expired) {
      const url = queue.shift()!;
      const kind = await withTabSlot(() => visitAndRecord(ctx, host, url, dueOnHost)).catch((): HostRun['outcome'] => 'api_error');
      if (kind === 'auth_expired') expired = true;
      else if (kind === 'hidden_throttled') ctx.throttled.push({ host, url });
      else if (kind === 'render_incomplete' || kind === 'api_error') failed = true;
    }
  };
  await Promise.all(Array.from({ length: Math.min(TABS_PER_HOST, urls.length) }, worker));
  if (expired) {
    await setHostState(host, 'auth_expired');
    ctx.digest.authExpired.push(host);
  } else if (failed) {
    ctx.digest.failed.push(host);
  }
}

async function runBatch(): Promise<RunDigest> {
  if (running) throw new Error('A check is already running');
  running = true;
  // Extension API calls reset the worker's 30 s idle timer while tabs load.
  const keepAlive = setInterval(() => { chrome.runtime.getPlatformInfo().catch(() => {}); }, 20_000);
  const digest: RunDigest = { at: new Date().toISOString(), synced: 0, updated: 0, review: 0, authExpired: [], failed: [], hiddenThrottled: [] };
  const windows: number[] = [];
  const stored = await chrome.storage.local.get(['hostRuns', 'hostBackoff']);
  const runs: Record<string, HostRun> = stored.hostRuns || {};
  const backoff: Record<string, number> = stored.hostBackoff || {};
  try {
    const config = await getConfig();
    const due: DueResponse = await apiRequest(`/due?days=${encodeURIComponent(config.staleDays)}`);
    const states = await getHostStates();
    const work: Array<[string, string[], number]> = [];
    for (const [host, apps] of Object.entries(due.hosts || {})) {
      if (states[host] === 'auth_expired') continue;
      if ((backoff[host] || 0) > Date.now()) continue;
      if (!await chrome.permissions.contains({ origins: [`https://${host}/*`] })) continue;
      const urls = [...new Set(apps.map(a => a.portalUrl).filter(u => u.startsWith('https://')))];
      if (!urls.length) continue;
      if (await looksSignedOut(urls[0])) {
        await setHostState(host, 'auth_expired');
        digest.authExpired.push(host);
        continue;
      }
      work.push([host, urls, apps.length]);
    }
    if (work.length) {
      const win = await chrome.windows.create({ focused: false, state: 'minimized' });
      windows.push(win.id!);
      const ctx: PassContext = { windowId: win.id!, runs, digest, throttled: [], visits: 0 };
      await Promise.all(work.map(([host, urls, n]) => checkHost(ctx, host, urls, n)));

      let stillThrottled = ctx.throttled;
      // Mostly throttled: hidden tabs aren't rendering at all here. Retry those one at a time in a single normal window.
      if (ctx.throttled.length && ctx.throttled.length / Math.max(1, ctx.visits) > HIDDEN_FALLBACK_SHARE) {
        const normal = await chrome.windows.create({ focused: false, state: 'normal', url: 'about:blank' });
        windows.push(normal.id!);
        const tabId = normal.tabs?.[0]?.id;
        if (tabId !== undefined) {
          const retry: PassContext = { ...ctx, windowId: normal.id!, throttled: [] };
          for (const { host, url } of ctx.throttled) {
            const n = work.find(w => w[0] === host)?.[2] ?? 1;
            const kind = await visitAndRecord(retry, host, url, n, tabId).catch((): HostRun['outcome'] => 'api_error');
            if (kind === 'hidden_throttled') retry.throttled.push({ host, url });
            else if (kind === 'auth_expired' && !digest.authExpired.includes(host)) {
              await setHostState(host, 'auth_expired');
              digest.authExpired.push(host);
            }
          }
          stillThrottled = retry.throttled;
        }
      }
      for (const host of new Set(stillThrottled.map(t => t.host))) {
        backoff[host] = Date.now() + HIDDEN_THROTTLED_BACKOFF_MS; // the browser's doing, not the user's: 2 h, not days
        digest.hiddenThrottled!.push(host);
      }
    }
    return digest;
  } finally {
    clearInterval(keepAlive);
    for (const id of windows) chrome.windows.remove(id).catch(() => {});
    await chrome.storage.local.set({ hostRuns: runs, hostBackoff: backoff }).catch(() => {});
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
    hiddenThrottled: [...new Set([...(a.hiddenThrottled || []), ...(b.hiddenThrottled || [])])],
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
  if (digest.hiddenThrottled?.length) lines.push(`Retrying in 2 h (page would not render in the background): ${digest.hiddenThrottled.join(', ')}`);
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

// The rAF shim must run in the page's MAIN world at document_start, which executeScript can't guarantee, so it is
// registered for every granted origin (static and optional hosts) and kept in sync as permissions change.
const SHIM_ID = 'jt-visibility-shim';
async function syncShimRegistration(): Promise<void> {
  const origins = (await chrome.permissions.getAll()).origins || [];
  await chrome.scripting.unregisterContentScripts({ ids: [SHIM_ID] }).catch(() => {});
  if (!origins.length) return;
  await chrome.scripting.registerContentScripts([{
    id: SHIM_ID, js: ['dist/content/visibility-shim.js'], matches: origins,
    runAt: 'document_start', world: 'MAIN', allFrames: false, persistAcrossSessions: true,
  }]);
}
chrome.permissions.onAdded.addListener(() => { syncShimRegistration().catch(err => console.warn('[JT] shim registration', err)); });
chrome.permissions.onRemoved.addListener(() => { syncShimRegistration().catch(err => console.warn('[JT] shim registration', err)); });

chrome.runtime.onStartup.addListener(() => { scheduleNext().catch(() => {}); });
chrome.runtime.onInstalled.addListener(() => { scheduleNext().catch(() => {}); });
scheduleNext().catch(() => {});
syncShimRegistration().catch(err => console.warn('[JT] shim registration', err));
