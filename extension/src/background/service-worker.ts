// Background service worker — manages state, API communication, badge
import type { PortalDetection, ExtensionConfig, SyncResult } from '../shared/types';

const DEFAULT_CONFIG: ExtensionConfig = {
  apiUrl: 'http://localhost:3001',
  token: '',
  autoSync: false,
  showOverlay: true,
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

// ── Auto-Connect / Token generation ─────────────────────────────
async function autoConnectTracker(): Promise<any> {
  const config = await getConfig();
  const url = config.apiUrl || 'http://localhost:3001';

  // 1. If we already have a token, test with /ping
  if (config.token) {
    try {
      const ping = await apiRequest('/ping');
      return ping;
    } catch {
      // Token might be invalid or expired; try session-based pairing below
    }
  }

  // 2. Try fetching a fresh token from Job Tracker using the browser's active session
  try {
    const res = await fetch(`${url}/api/extension/token`, {
      method: 'POST',
      credentials: 'include',
    });
    if (res.ok) {
      const data = await res.json();
      if (data.token) {
        await setConfig({ token: data.token, apiUrl: url });
        return { connected: true, autoConnected: true, userId: data.userId };
      }
    }
  } catch {
    // Server unreachable
  }

  throw new Error('Not connected. Generate a token in Job Tracker Settings, or log in at http://localhost:5173.');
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
      }
      sendResponse({ ok: true });
      return false;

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
      setConfig(msg.data)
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
});
