// Popup UI — shows detected applications and sync controls
import type { PortalDetection, ExtensionConfig, SyncResult, RunDigest } from '../shared/types';
import { normalizeStatus } from '../shared/status-rules';

interface PopupState {
  config: ExtensionConfig;
  detection: PortalDetection | null;
  connected: boolean;
  syncing: boolean;
  syncResult: SyncResult | null;
  view: 'main' | 'settings';
  error: string | null;
  currentTabOrigin?: string | null;
  hasSitePermission?: boolean;
  checking: boolean;
  checkResult: string | null;
}

const state: PopupState = {
  config: {
    apiUrl: 'http://localhost:3001', token: '', autoSync: false, showOverlay: true,
    cadenceHours: 8, staleDays: 7, quietStart: 22, quietEnd: 7,
  },
  detection: null,
  connected: false,
  syncing: false,
  syncResult: null,
  view: 'main',
  error: null,
  currentTabOrigin: null,
  hasSitePermission: true,
  checking: false,
  checkResult: null,
};

// ── Communication helpers ───────────────────────────────────────
function sendMsg(msg: any): Promise<any> {
  return new Promise(resolve => {
    try {
      chrome.runtime.sendMessage(msg, (response) => {
        const err = chrome.runtime.lastError;
        if (err) {
          resolve({ error: err.message });
        } else {
          resolve(response);
        }
      });
    } catch (e: any) {
      resolve({ error: e?.message || 'Extension communication error' });
    }
  });
}

async function loadConfig() {
  state.config = await sendMsg({ type: 'GET_CONFIG' }) || state.config;
}

async function checkConnection() {
  try {
    const result = await sendMsg({ type: 'PING' });
    if (result?.error) {
      state.connected = false;
      state.error = result.error;
    } else {
      state.connected = !!result?.connected;
      state.error = null;
    }
  } catch (err: any) {
    state.connected = false;
    state.error = err?.message || 'Cannot connect to Job Tracker';
  }
}

async function sendToTab(tabId: number, msg: any): Promise<PortalDetection | null> {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, msg, (res) => {
      if (chrome.runtime.lastError) {
        resolve(null);
      } else {
        resolve(res || null);
      }
    });
  });
}

async function loadDetection(forceRescan = false) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url || /^chrome|^edge|^about|^http:\/\/(localhost|127\.0\.0\.1)/i.test(tab.url)) {
    state.detection = null;
    state.currentTabOrigin = null;
    state.hasSitePermission = true;
    return;
  }

  try {
    const u = new URL(tab.url);
    state.currentTabOrigin = `${u.origin}/*`;
    const perms = (chrome as any).permissions;
    state.hasSitePermission = perms
      ? await perms.contains({ origins: [state.currentTabOrigin] })
      : true;
  } catch {
    state.currentTabOrigin = null;
    state.hasSitePermission = true;
  }

  if (!state.hasSitePermission) {
    state.detection = null;
    return;
  }

  try {
    let det = await sendToTab(tab.id, { type: forceRescan ? 'RE_DETECT' : 'GET_DETECTION' });

    // If tab was already open before extension install/reload, inject content script automatically
    if (!det && chrome.scripting) {
      try {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['dist/content/detector.js'] });
        await new Promise(r => setTimeout(r, 300));
        det = await sendToTab(tab.id, { type: 'RE_DETECT' });
      } catch {
        // Cannot inject into restricted pages
      }
    }

    state.detection = det;
  } catch {
    state.detection = null;
  }
}

// ── Render ──────────────────────────────────────────────────────
function render() {
  const root = document.getElementById('popup-root');
  if (!root) return;

  if (state.view === 'settings') {
    root.innerHTML = renderSettings();
    bindSettingsEvents();
    return;
  }

  root.innerHTML = renderMain();
  bindMainEvents();
}

function escapeHtml(str: string): string {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

function renderMain(): string {
  const d = state.detection;
  const apps = d?.applications || [];

  return `
    <div class="popup-header">
      <div class="logo">JT</div>
      <div>
        <div class="title">Job Tracker</div>
        <div class="subtitle">Portal Sync Extension</div>
      </div>
      <div style="margin-left:auto;display:flex;gap:6px">
        <button class="btn btn-secondary" id="btn-rescan" style="padding:6px 8px" title="Re-scan current tab">\u21bb</button>
        <button class="btn btn-secondary" id="btn-settings" style="padding:6px 8px">\u2699</button>
      </div>
    </div>

    <div class="section">
      <div class="status-row">
        <span>
          <span class="status-dot ${state.connected ? 'connected' : 'disconnected'}"></span>
          ${state.connected ? 'Connected to Job Tracker' : 'Not connected'}
        </span>
        ${!state.connected ? `
          <div style="display:flex;gap:6px">
            <button class="btn btn-secondary" id="btn-retry" style="padding:4px 8px;font-size:11px">Retry</button>
          </div>
        ` : ''}
      </div>
      ${!state.connected ? `
        <div style="display:flex;gap:6px;margin-top:8px">
          <input type="text" id="input-pair-code" placeholder="Pairing code (e.g. A1B2C3D4)" style="flex:1;padding:6px 8px;font-size:11px;border-radius:6px;border:1px solid #334155;background:#0f172a;color:#f8fafc">
          <button class="btn btn-primary" id="btn-pair-code" style="padding:4px 10px;font-size:11px">Pair</button>
        </div>
      ` : ''}
      ${state.error ? `<div style="color:#fca5a5;font-size:11px;margin-top:4px">${escapeHtml(state.error)}</div>` : ''}
    </div>

    ${!state.hasSitePermission && state.currentTabOrigin ? `
      <div class="section">
        <div class="section-title">Custom Portal Permission Required</div>
        <div style="font-size:11px;color:#94a3b8;margin-bottom:8px">Grant access on ${escapeHtml(state.currentTabOrigin)} to scan this custom career portal.</div>
        <div style="font-size:11px;color:#94a3b8;margin-bottom:8px">Reads cookies on this site only to tell whether you're still signed in.</div>
        <button class="btn btn-primary btn-block" id="btn-grant-site">Enable Extension on This Site</button>
      </div>
    ` : ''}

    ${d?.isPortal && apps.length > 0 ? `
      <div class="section">
        <div class="section-title">${escapeHtml(d.platform)} \u00b7 ${apps.length} application${apps.length !== 1 ? 's' : ''} detected</div>
        ${apps.map(app => {
    const status = normalizeStatus(app.statusRaw, { isAction: app.statusElement === 'button' || app.statusElement === 'link' });
    const statusClass = status?.status || 'applied';
    return `
            <div class="app-card">
              <div class="app-title">${escapeHtml(app.jobTitle)}</div>
              <div class="app-meta">
                <span class="status-badge ${statusClass}">${escapeHtml(status ? status.label : `${app.statusRaw} · AI will decide`)}</span>
                ${app.requisitionId ? `<span style="font-family:monospace">#${escapeHtml(app.requisitionId)}</span>` : ''}
                ${app.appliedDate ? `<span>Applied: ${escapeHtml(app.appliedDate)}</span>` : ''}
                ${app.movedForwardDate ? `<span>Moved forward: ${escapeHtml(app.movedForwardDate)}</span>` : ''}
                ${app.interviewDate ? `<span>Interview: ${escapeHtml(app.interviewDate)}</span>` : ''}
                ${app.rejectedDate ? `<span>Rejected: ${escapeHtml(app.rejectedDate)}</span>` : ''}
                ${app.updatedDate && app.updatedDate !== app.rejectedDate && app.updatedDate !== app.interviewDate && app.updatedDate !== app.movedForwardDate ? `<span>Updated: ${escapeHtml(app.updatedDate)}</span>` : ''}
              </div>
            </div>
          `;
  }).join('')}
      </div>

      <div class="section" style="border-bottom:none">
        ${state.syncResult ? `
          <div style="margin-bottom:8px;font-size:12px;color:#94a3b8">
            \u2713 Synced: ${state.syncResult.newlyImported || 0} added, ${state.syncResult.updated} updated, ${state.syncResult.matched - state.syncResult.updated} unchanged${state.syncResult.review ? `, ${state.syncResult.review} to review in the tracker` : ''}
          </div>
        ` : ''}
        <button class="btn btn-primary btn-block" id="btn-sync" ${state.syncing || !state.connected ? 'disabled' : ''}>
          ${state.syncing ? '\u23f3 Syncing\u2026' : '\ud83d\udd04 Sync to Job Tracker'}
        </button>
      </div>
    ` : `
      <div class="empty-state">
        <div class="icon">\ud83d\udd0d</div>
        <div class="message">
          ${!d ? 'Navigate to a career portal to detect applications.' : 'No applications found on this page.'}
        </div>
      </div>
    `}

    <div class="section" style="border-bottom:none">
      <button class="btn btn-secondary btn-block" id="btn-check-now" ${state.checking || !state.connected ? 'disabled' : ''}>
        ${state.checking ? '⏳ Checking stale portals…' : 'Check now'}
      </button>
      ${state.checkResult ? `<div style="font-size:11px;color:#94a3b8;margin-top:6px">${escapeHtml(state.checkResult)}</div>` : ''}
    </div>

    <div class="footer">
      <span>v1.0.0</span>
      <a href="#" id="btn-open-tracker">Open Job Tracker \u2197</a>
    </div>
  `;
}

function renderSettings(): string {
  return `
    <div class="popup-header">
      <button class="btn btn-secondary" id="btn-back" style="padding:6px 8px">\u2190</button>
      <div>
        <div class="title">Settings</div>
        <div class="subtitle">Configure extension</div>
      </div>
    </div>

    <div class="section">
      <div class="section-title">Connection</div>
      <div class="input-group">
        <label>Job Tracker URL</label>
        <input type="text" id="input-url" value="${escapeHtml(state.config.apiUrl)}" placeholder="http://localhost:3001">
      </div>
      <div class="input-group">
        <label>API Token</label>
        <input type="password" id="input-token" value="${escapeHtml(state.config.token)}" placeholder="jt_ext_...">
      </div>
      <div style="font-size:11px;color:#64748b;margin-top:4px">
        Generate a token from Job Tracker Settings \u2192 Extension Token.
      </div>
    </div>

    <div class="section">
      <div class="section-title">Preferences</div>
      <div class="toggle-row">
        <label>Show overlay on portals</label>
        <button class="toggle ${state.config.showOverlay ? 'active' : ''}" id="toggle-overlay"></button>
      </div>
      <div class="toggle-row">
        <label>Check stale portals in the background</label>
        <button class="toggle ${state.config.autoSync ? 'active' : ''}" id="toggle-autosync"></button>
      </div>
      <div class="input-group">
        <label>Check every</label>
        <select id="input-cadence">
          ${[4, 8, 24].map(h => `<option value="${h}" ${state.config.cadenceHours === h ? 'selected' : ''}>${h} hours</option>`).join('')}
        </select>
      </div>
      <div class="input-group">
        <label>Stale after (days without activity)</label>
        <input type="number" id="input-stale-days" min="1" max="365" value="${state.config.staleDays}">
      </div>
      <div class="input-group">
        <label>Quiet hours (no notifications), from / to hour</label>
        <div style="display:flex;gap:6px">
          <input type="number" id="input-quiet-start" min="0" max="23" value="${state.config.quietStart}">
          <input type="number" id="input-quiet-end" min="0" max="23" value="${state.config.quietEnd}">
        </div>
      </div>
      <div style="font-size:11px;color:#64748b;margin-top:4px">
        Alarms don't wake a sleeping device; a missed check runs once when it wakes.
      </div>
    </div>

    <div class="section" style="border-bottom:none">
      <button class="btn btn-primary btn-block" id="btn-save">Save Settings</button>
      <button class="btn btn-secondary btn-block" id="btn-test" style="margin-top:6px">Test Connection</button>
    </div>
  `;
}

// ── Event Bindings ──────────────────────────────────────────────
function bindMainEvents() {
  document.getElementById('btn-rescan')?.addEventListener('click', async () => {
    await loadDetection(true);
    render();
  });

  document.getElementById('btn-settings')?.addEventListener('click', () => {
    state.view = 'settings';
    render();
  });

  document.getElementById('btn-sync')?.addEventListener('click', async () => {
    if (!state.detection || state.syncing) return;
    state.syncing = true;
    render();
    try {
      state.syncResult = await sendMsg({ type: 'SYNC_APPLICATIONS', data: state.detection });
    } catch (err: any) {
      state.error = err?.message || 'Sync failed';
    }
    state.syncing = false;
    render();
  });

  document.getElementById('btn-pair-code')?.addEventListener('click', async () => {
    const code = (document.getElementById('input-pair-code') as HTMLInputElement)?.value?.trim();
    if (!code) {
      state.error = 'Enter a 1-time pairing code from Job Tracker Settings.';
      render();
      return;
    }
    state.error = 'Pairing...';
    render();
    try {
      const res = await sendMsg({ type: 'PAIR_CODE', code });
      if (res?.connected) {
        state.connected = true;
        state.error = null;
      } else {
        state.connected = false;
        state.error = res?.error || 'Invalid or expired pairing code';
      }
    } catch (e: any) {
      state.connected = false;
      state.error = e?.message || 'Pairing failed';
    }
    await loadConfig();
    render();
  });

  document.getElementById('btn-grant-site')?.addEventListener('click', async () => {
    const perms = (chrome as any).permissions;
    if (!state.currentTabOrigin || !perms) return;
    try {
      const granted = await perms.request({ origins: [state.currentTabOrigin], permissions: ['cookies'] });
      if (granted) {
        state.hasSitePermission = true;
        await loadDetection(true);
      }
    } catch (e: any) {
      state.error = e?.message || 'Permission request declined';
    }
    render();
  });

  document.getElementById('btn-check-now')?.addEventListener('click', async () => {
    state.checking = true;
    state.checkResult = null;
    render();
    const res: RunDigest & { error?: string } = await sendMsg({ type: 'RUN_NOW' });
    state.checking = false;
    state.checkResult = res?.error
      ? res.error
      : `Checked ${res.synced} page(s): ${res.updated} updated, ${res.review} to review`
        + (res.authExpired.length ? `. Sign in again: ${res.authExpired.join(', ')}` : '')
        + (res.failed.length ? `. No answer: ${res.failed.join(', ')}` : '')
        + (res.hiddenThrottled?.length ? `. Won't render in background (retry in 2 h): ${res.hiddenThrottled.join(', ')}` : '');
    render();
  });

  document.getElementById('btn-retry')?.addEventListener('click', async () => {
    await checkConnection();
    render();
  });

  document.getElementById('btn-open-tracker')?.addEventListener('click', (e) => {
    e.preventDefault();
    const uiUrl = state.config.apiUrl ? state.config.apiUrl.replace(/:3001\b/, ':5173') : 'http://localhost:5173';
    chrome.tabs.create({ url: uiUrl });
  });
}

function readSchedule(): Pick<ExtensionConfig, 'cadenceHours' | 'staleDays' | 'quietStart' | 'quietEnd'> {
  const num = (id: string, min: number, max: number, fallback: number) => {
    const n = Math.round(Number((document.getElementById(id) as HTMLInputElement | null)?.value));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };
  const cadence = num('input-cadence', 4, 24, state.config.cadenceHours);
  return {
    cadenceHours: cadence === 4 || cadence === 24 ? cadence : 8,
    staleDays: num('input-stale-days', 1, 365, state.config.staleDays),
    quietStart: num('input-quiet-start', 0, 23, state.config.quietStart),
    quietEnd: num('input-quiet-end', 0, 23, state.config.quietEnd),
  };
}

function bindSettingsEvents() {
  document.getElementById('btn-back')?.addEventListener('click', () => {
    state.view = 'main';
    render();
  });

  document.getElementById('toggle-overlay')?.addEventListener('click', (e) => {
    state.config.showOverlay = !state.config.showOverlay;
    (e.target as HTMLElement).classList.toggle('active');
  });

  document.getElementById('toggle-autosync')?.addEventListener('click', (e) => {
    state.config.autoSync = !state.config.autoSync;
    (e.target as HTMLElement).classList.toggle('active');
    // Ask for the digest notification while we still have the user's click.
    if (state.config.autoSync) (chrome as any).permissions?.request({ permissions: ['notifications'] }).catch(() => {});
  });

  document.getElementById('btn-save')?.addEventListener('click', async () => {
    const url = (document.getElementById('input-url') as HTMLInputElement)?.value;
    const token = (document.getElementById('input-token') as HTMLInputElement)?.value;
    state.config = await sendMsg({
      type: 'SAVE_CONFIG',
      data: { apiUrl: url, token, autoSync: state.config.autoSync, showOverlay: state.config.showOverlay, ...readSchedule() },
    });
    await checkConnection();
    state.view = 'main';
    render();
  });

  document.getElementById('btn-test')?.addEventListener('click', async () => {
    const url = (document.getElementById('input-url') as HTMLInputElement)?.value;
    const token = (document.getElementById('input-token') as HTMLInputElement)?.value;
    state.config = await sendMsg({ type: 'SAVE_CONFIG', data: { ...state.config, apiUrl: url, token } });
    await checkConnection();
    render();
  });
}

// ── Initialize ──────────────────────────────────────────────────
async function init() {
  await loadConfig();
  await Promise.all([checkConnection(), loadDetection()]);
  render();
}

init();
