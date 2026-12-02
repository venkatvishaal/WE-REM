import { useState, useEffect } from 'react';
import { Check, Mail, Bell, Shield, Sliders, RefreshCw, Key, Send, Puzzle, Copy, Sparkles, Bot, Play } from 'lucide-react';
import { api, AuthStatus, signInWithGoogle } from '../api/client';
import CompanyPortals from './CompanyPortals';

type SettingsMap = Record<string, string>;

function Toggle({ id, checked, onChange }: { id: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label style={{ display: 'inline-flex', alignItems: 'center', cursor: 'pointer' }}>
      <input
        id={id}
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        style={{ display: 'none' }}
      />
      <div
        style={{
          width: 38,
          height: 22,
          borderRadius: 999,
          backgroundColor: checked ? 'var(--color-primary)' : 'var(--border-strong)',
          transition: 'background-color 140ms var(--ease-standard)',
          position: 'relative',
          padding: 2,
        }}
      >
        <div
          style={{
            width: 18,
            height: 18,
            borderRadius: '50%',
            backgroundColor: '#FFFFFF',
            transform: checked ? 'translateX(16px)' : 'translateX(0)',
            transition: 'transform 140ms var(--ease-standard)',
          }}
        />
      </div>
    </label>
  );
}

export default function Settings({ auth }: { auth?: AuthStatus }) {
  const [settings, setSettings] = useState<SettingsMap>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [syncStatus, setSyncStatus] = useState<any>(null);
  const [authStatus, setAuthStatus] = useState<boolean | null>(null);
  const [telegramConnected, setTelegramConnected] = useState(!!auth?.telegramConnected);
  const [agentRunning, setAgentRunning] = useState(false);
  const [agentScope, setAgentScope] = useState<'all' | 'unprocessed'>('all');
  const [agentResult, setAgentResult] = useState<any>(null);

  useEffect(() => {
    Promise.all([api.settings.get(), api.monitor.status(), api.auth.status()])
      .then(([s, sync, auth]) => {
        setSettings(s);
        setSyncStatus(sync);
        setAuthStatus(auth.gmailConnected && !auth.reconnectNeeded);
        setTelegramConnected(auth.telegramConnected);
        if (s.extension_token) setExtensionToken(s.extension_token);
      })
      .finally(() => setLoading(false));
  }, []);

  const setSetting = (key: string, value: string | boolean) => {
    setSettings((prev) => ({ ...prev, [key]: String(value) }));
  };

  const handleRunAgent = async () => {
    setAgentRunning(true);
    setAgentResult(null);
    try {
      const res = await api.agent.run({ scope: agentScope });
      setAgentResult(res);
    } catch (err: any) {
      alert(err.message || 'Failed to run context agent');
    } finally {
      setAgentRunning(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await api.settings.update(settings);
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } finally {
      setSaving(false);
    }
  };

  const handleConnectGmail = () => signInWithGoogle();

  const handleDisconnectGmail = async () => {
    if (!confirm('Disconnect Gmail? Job Tracker loses Gmail access and stops syncing. Your saved applications stay.')) return;
    await api.account.disconnectGmail();
    setAuthStatus(false);
  };

  const handleSignOut = async () => {
    await api.auth.logout();
    window.location.href = '/';
  };

  const handleDeleteAccount = async () => {
    const typed = prompt('This permanently deletes your account, every saved application and email, and revokes Gmail access. It cannot be undone.\n\nType DELETE to confirm.');
    if (typed !== 'DELETE') return;
    await api.account.delete();
    window.location.href = '/';
  };

  const connectTelegram = async () => {
    setTelegramStatus(null);
    try {
      const { url } = await api.notifications.telegramLink();
      window.open(url, '_blank', 'noopener');
      setTelegramStatus('Press Start in the Telegram chat that opened, then reload this page.');
    } catch (err: any) {
      setTelegramStatus(err?.message || 'Could not create a Telegram link');
    }
  };

  const disconnectTelegram = async () => {
    await api.notifications.telegramDisconnect();
    setTelegramConnected(false);
    setSetting('notify_telegram', false);
    setTelegramStatus('Telegram disconnected.');
  };

  const [reparsing, setReparsing] = useState(false);
  const [reparseStatus, setReparseStatus] = useState<string | null>(null);
  const [telegramStatus, setTelegramStatus] = useState<string | null>(null);
  const [extensionToken, setExtensionToken] = useState<string | null>(null);
  const [pairingCode, setPairingCode] = useState<{ code: string; expiresAt: string } | null>(null);
  const [extTokens, setExtTokens] = useState<Array<{ id: string; device_id: string; label: string; issued_at: string; expires_at: string; revoked_at: string | null; last_used_at: string | null }>>([]);
  const [ingestInfo, setIngestInfo] = useState<{ forwardingAddress: string; gmail: { verificationMode: string }; imap: { configured: boolean; host?: string; port?: number; username?: string } } | null>(null);
  const [imapForm, setImapForm] = useState({ host: '', port: '993', username: '', password: '' });
  const [tokenCopied, setTokenCopied] = useState(false);
  const [generatingToken, setGeneratingToken] = useState(false);

  const loadExtensionTokens = async () => {
    try {
      const [tokens, ingest] = await Promise.all([api.extension.listTokens(), api.ingest.status()]);
      setExtTokens(tokens);
      setIngestInfo(ingest);
    } catch { /* ignore */ }
  };

  useEffect(() => { loadExtensionTokens(); }, []);

  const handleGeneratePairingCode = async () => {
    setGeneratingToken(true);
    try {
      setPairingCode(await api.extension.createPairCode('Chrome Extension'));
    } catch (err: any) {
      alert(err.message || 'Failed to generate pairing code');
    } finally {
      setGeneratingToken(false);
    }
  };

  const handleRevokeExtensionToken = async (id: string) => {
    await api.extension.revokeToken(id);
    await loadExtensionTokens();
  };

  const testTelegram = async () => {
    setTelegramStatus('Sending…');
    try {
      setTelegramStatus((await api.notifications.testTelegram()).message);
    } catch (err: any) {
      setTelegramStatus(err?.message || 'Test failed');
    }
  };

  const handleGenerateExtensionToken = async () => {
    setGeneratingToken(true);
    try {
      const { token } = await api.extension.generateToken();
      setExtensionToken(token);
    } catch (err: any) {
      alert(err.message || 'Failed to generate token');
    } finally {
      setGeneratingToken(false);
    }
  };

  const handleCopyToken = () => {
    if (extensionToken) {
      navigator.clipboard.writeText(extensionToken);
      setTokenCopied(true);
      setTimeout(() => setTokenCopied(false), 2000);
    }
  };

  const handleSyncNow = async () => {
    await api.monitor.syncNow(false);
    const status = await api.monitor.status();
    setSyncStatus(status);
  };

  const handleFullScrape = async () => {
    await api.monitor.syncNow(true);
    const status = await api.monitor.status();
    setSyncStatus(status);
  };

  const handleReparse = async () => {
    setReparsing(true);
    setReparseStatus(null);
    try {
      const res: any = await api.monitor.reparse();
      setReparseStatus(`Reparsed ${res.parsed}/${res.total} emails (${res.appsCreated} new, ${res.appsUpdated} updated)`);
    } catch (e: any) {
      setReparseStatus('Reparse error: ' + e.message);
    } finally {
      setReparsing(false);
    }
  };

  if (loading) {
    return (
      <div className="card" style={{ padding: 'var(--space-8)', textAlign: 'center' }}>
        <span className="text-body" style={{ color: 'var(--text-muted)' }}>
          Loading settings…
        </span>
      </div>
    );
  }

  const renderSaveLabel = () => {
    if (saving) return 'Saving...';
    if (saved) {
      return (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <Check size={14} /> Saved
        </span>
      );
    }
    return 'Save changes';
  };

  const renderAuthAction = () => {
    if (authStatus) {
      return (
        <div style={{ display: 'flex', gap: 'var(--space-2)', flexWrap: 'wrap' }}>
          <button className="btn btn-secondary btn-sm" onClick={handleSyncNow} disabled={syncStatus?.isRunning}>
            <RefreshCw size={14} className={syncStatus?.isRunning ? 'spinning' : ''} /> Sync Now
          </button>
          <button className="btn btn-primary btn-sm" onClick={handleFullScrape} disabled={syncStatus?.isRunning} title="Scrape all applications across all platforms from the last 365 days">
            <RefreshCw size={14} className={syncStatus?.isRunning ? 'spinning' : ''} /> Scrape All
          </button>
          <button className="btn btn-ghost btn-sm" onClick={handleReparse} disabled={reparsing} title="Reparse all emails already saved in your database">
            {reparsing ? 'Reparsing...' : 'Reparse DB Emails'}
          </button>
          <button className="btn btn-ghost btn-sm" onClick={handleDisconnectGmail} style={{ color: 'var(--error)' }}>
            Disconnect Gmail
          </button>
        </div>
      );
    }
    return (
      <button className="btn btn-primary btn-sm" onClick={handleConnectGmail}>
        <Key size={14} /> Connect Gmail
      </button>
    );
  };

  return (
    <>
      <div className="page-header">
        <div>
          <h1 className="page-title">Settings</h1>
          <p className="page-subtitle">Manage connection, monitoring preferences, and security</p>
        </div>

        <button className={`btn ${saved ? 'btn-secondary' : 'btn-primary'} btn-sm`} onClick={handleSave} disabled={saving}>
          {renderSaveLabel()}
        </button>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-5)' }}>
        {/* Section 1: Account & Gmail */}
        <div className="card">
          <div className="card-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}>
              <Mail size={18} style={{ color: 'var(--color-primary)' }} />
              <span className="card-title">Gmail Integration</span>
            </div>
          </div>
          <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 'var(--space-3)' }}>
              <div>
                <div style={{ fontWeight: 600, color: 'var(--text-primary)', fontSize: 14 }}>Connection Status</div>
                <div className="text-caption" style={{ color: 'var(--text-secondary)' }}>
                  {authStatus ? `Read-only access to ${auth?.email || 'your Gmail'}` : 'Not connected'}
                  {ingestInfo?.gmail?.verificationMode === 'testing_100_user_cap' ? ' · Unverified OAuth testing mode (100-user cap)' : ''}
                </div>
              </div>

              {renderAuthAction()}
            </div>

            {ingestInfo && (
              <div style={{ paddingTop: 'var(--space-3)', borderTop: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: 'var(--space-2)' }}>
                <div className="text-caption" style={{ fontWeight: 600, color: 'var(--text-primary)' }}>
                  Alternative Email Gateways (No Restricted OAuth Required)
                </div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', padding: '6px 10px', background: 'var(--surface-secondary)', borderRadius: 'var(--radius-sm)' }}>
                  <span className="font-mono text-caption" style={{ color: 'var(--color-primary)' }}>
                    Forwarding: {ingestInfo.forwardingAddress}
                  </span>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button className="btn btn-ghost btn-sm" onClick={() => navigator.clipboard.writeText(ingestInfo.forwardingAddress)}>
                      <Copy size={12} /> Copy
                    </button>
                    <button className="btn btn-ghost btn-sm" onClick={async () => { const r = await api.ingest.rotateForwardToken(); setIngestInfo((p) => p ? { ...p, forwardingAddress: r.forwardingAddress } : p); }}>
                      Rotate
                    </button>
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                  <input className="input" style={{ maxWidth: 160, fontSize: 12 }} placeholder="IMAP host (imap.gmail.com)" value={imapForm.host} onChange={(e) => setImapForm((p) => ({ ...p, host: e.target.value }))} />
                  <input className="input" style={{ maxWidth: 70, fontSize: 12 }} placeholder="993" value={imapForm.port} onChange={(e) => setImapForm((p) => ({ ...p, port: e.target.value }))} />
                  <input className="input" style={{ maxWidth: 160, fontSize: 12 }} placeholder="Email username" value={imapForm.username} onChange={(e) => setImapForm((p) => ({ ...p, username: e.target.value }))} />
                  <input className="input" type="password" style={{ maxWidth: 140, fontSize: 12 }} placeholder="App password" value={imapForm.password} onChange={(e) => setImapForm((p) => ({ ...p, password: e.target.value }))} />
                  <button className="btn btn-secondary btn-sm" onClick={async () => { await api.ingest.saveImap({ ...imapForm, port: Number(imapForm.port) || 993 }); await loadExtensionTokens(); }}>
                    Save IMAP
                  </button>
                  {ingestInfo.imap.configured && (
                    <button className="btn btn-ghost btn-sm" onClick={async () => { await api.ingest.clearImap(); await loadExtensionTokens(); }}>
                      Clear ({ingestInfo.imap.host})
                    </button>
                  )}
                </div>
              </div>
            )}

            {reparseStatus && (
              <div className="text-caption" style={{ color: 'var(--color-primary)', fontWeight: 500 }}>
                {reparseStatus}
              </div>
            )}

            {syncStatus && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  paddingTop: 'var(--space-3)',
                  borderTop: '1px solid var(--border-subtle)',
                }}
              >
                <div>
                  <div className="text-caption" style={{ color: 'var(--text-muted)' }}>Last Gmail Sync</div>
                  <div className="font-mono text-small" style={{ color: 'var(--text-primary)' }}>
                    {syncStatus.lastSync ? new Date(syncStatus.lastSync).toLocaleString() : 'Never'}
                  </div>
                </div>
                <div className="font-mono text-caption" style={{ color: 'var(--text-muted)' }}>
                  {syncStatus.syncEveryMinutes > 0 ? `Every ${syncStatus.syncEveryMinutes} min` : 'Syncs when app is used'}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Section 2: Application Monitoring */}
        <div className="card">
          <div className="card-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}>
              <Sliders size={18} style={{ color: 'var(--color-primary)' }} />
              <span className="card-title">Application Ingestion & Monitoring</span>
            </div>
          </div>
          <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div>
                <div style={{ fontWeight: 600, color: 'var(--text-primary)', fontSize: 14 }}>Sync Gmail on App Use</div>
                <div className="text-caption" style={{ color: 'var(--text-secondary)' }}>Automatically fetch new application and status emails whenever you open or use the app</div>
              </div>
              <Toggle
                id="toggle-gmail-sync"
                checked={settings.gmail_sync_enabled === 'true'}
                onChange={(v) => setSetting('gmail_sync_enabled', v)}
              />
            </div>

            {auth?.portalChecks && <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingTop: 'var(--space-3)', borderTop: '1px solid var(--border-subtle)' }}>
              <div>
                <div style={{ fontWeight: 600, color: 'var(--text-primary)', fontSize: 14 }}>Automatic portal checks</div>
                <div className="text-caption" style={{ color: 'var(--text-secondary)' }}>Every 6 hours, read your status on the company portals you are signed in to</div>
              </div>
              <Toggle
                id="toggle-portal-verify"
                checked={settings.portal_verify_enabled === 'true'}
                onChange={(v) => setSetting('portal_verify_enabled', v)}
              />
            </div>}
          </div>
        </div>

        {auth?.portalChecks && <CompanyPortals />}

        {/* Section: Universal Browser Extension */}
        <div className="card">
          <div className="card-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}>
              <Puzzle size={18} style={{ color: 'var(--color-primary)' }} />
              <span className="card-title">Browser Extension (Universal Portal Sync)</span>
            </div>
            <div style={{ display: 'flex', gap: 'var(--space-2)' }}>
              <button
                className="btn btn-primary btn-sm"
                disabled={generatingToken}
                onClick={handleGeneratePairingCode}
              >
                <Key size={14} /> Pair New Device
              </button>
              <button
                className="btn btn-secondary btn-sm"
                disabled={generatingToken}
                onClick={async () => { await handleGenerateExtensionToken(); await loadExtensionTokens(); }}
              >
                <Key size={14} /> {extensionToken ? 'Regenerate Token' : 'Manual Token'}
              </button>
            </div>
          </div>
          <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
            <div className="text-caption" style={{ color: 'var(--text-secondary)', lineHeight: 1.5 }}>
              Sync silent status updates directly from your browser tabs on <strong>Workday, Greenhouse, Lever, SmartRecruiters, Ashby, iCIMS, Jobvite, Taleo, BambooHR, Workable, Oracle, SuccessFactors, BrassRing, LinkedIn</strong> and opt-in custom portals without storing passwords.
            </div>

            {pairingCode && (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: 'var(--space-2) var(--space-3)', background: 'var(--surface-secondary)', borderRadius: 'var(--radius-md)', border: '1px solid var(--color-primary)' }}>
                <div>
                  <div className="text-caption" style={{ color: 'var(--text-muted)' }}>1-Time Pairing Code (valid 10 min)</div>
                  <div className="font-mono" style={{ fontSize: 16, fontWeight: 700, color: 'var(--color-primary)', letterSpacing: 2 }}>{pairingCode.code}</div>
                </div>
                <button className="btn btn-ghost btn-sm" onClick={() => navigator.clipboard.writeText(pairingCode.code)}>
                  <Copy size={14} /> Copy Code
                </button>
              </div>
            )}

            {extTokens.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div className="text-caption" style={{ fontWeight: 600, color: 'var(--text-secondary)' }}>Connected Devices</div>
                {extTokens.map((t) => (
                  <div key={t.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12, padding: '6px 10px', background: 'var(--surface-secondary)', borderRadius: 'var(--radius-sm)', opacity: t.revoked_at ? 0.5 : 1 }}>
                    <div>
                      <span style={{ fontWeight: 600 }}>{t.label}</span>
                      <span className="font-mono" style={{ color: 'var(--text-muted)', marginLeft: 8 }}>{t.device_id.slice(0, 14)}</span>
                      <span style={{ color: 'var(--text-muted)', marginLeft: 8 }}>
                        {t.revoked_at ? 'Revoked' : t.last_used_at ? `Last used ${new Date(t.last_used_at).toLocaleDateString()}` : `Issued ${new Date(t.issued_at).toLocaleDateString()}`}
                      </span>
                    </div>
                    {!t.revoked_at && (
                      <button className="btn btn-ghost btn-sm" style={{ color: 'var(--status-rejected)' }} onClick={() => handleRevokeExtensionToken(t.id)}>
                        Revoke
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}

            {extensionToken && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)', padding: 'var(--space-2) var(--space-3)', background: 'var(--surface-secondary)', borderRadius: 'var(--radius-md)', border: '1px solid var(--border-subtle)' }}>
                <span className="font-mono text-caption" style={{ color: 'var(--color-primary)', wordBreak: 'break-all', flex: 1 }}>
                  {extensionToken}
                </span>
                <button className="btn btn-ghost btn-sm" onClick={handleCopyToken} style={{ flexShrink: 0 }}>
                  {tokenCopied ? <><Check size={14} /> Copied</> : <><Copy size={14} /> Copy Token</>}
                </button>
              </div>
            )}

            <div style={{ background: 'var(--surface-tertiary, rgba(255,255,255,0.02))', padding: 'var(--space-3)', borderRadius: 'var(--radius-md)', fontSize: 12, color: 'var(--text-muted)' }}>
              <div style={{ fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>How to install & connect:</div>
              <ol style={{ paddingLeft: 18, margin: 0, lineHeight: 1.6 }}>
                <li>Open <code>chrome://extensions</code> (or <code>edge://extensions</code>) and enable <strong>Developer mode</strong> (top right).</li>
                <li>Click <strong>Load unpacked</strong> and select the <code>extension</code> folder in this project (<code>c:\TSVV\Job_Trc\extension</code>).</li>
                <li>Click the <strong>Job Tracker</strong> extension icon in your browser toolbar, open ⚙ Settings, and paste your API token.</li>
              </ol>
            </div>
          </div>
        </div>

        {/* Section: AI Email Context Agent */}
        <div className="card">
          <div className="card-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}>
              <Bot size={18} style={{ color: 'var(--color-primary)' }} />
              <span className="card-title">AI Email Context Agent</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}>
              <select
                className="select select-sm"
                value={agentScope}
                onChange={(e) => setAgentScope(e.target.value as any)}
                disabled={agentRunning}
                style={{ fontSize: 13, height: 32, padding: '0 8px' }}
              >
                <option value="all">Scan All Emails</option>
                <option value="unprocessed">Scan Only Unprocessed</option>
              </select>
              <button
                className="btn btn-primary btn-sm"
                disabled={agentRunning}
                onClick={handleRunAgent}
              >
                {agentRunning ? (
                  <><RefreshCw size={14} className="spin" /> Analyzing...</>
                ) : (
                  <><Sparkles size={14} /> Run Context Agent</>
                )}
              </button>
            </div>
          </div>
          <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
            <div className="text-caption" style={{ color: 'var(--text-secondary)', lineHeight: 1.5 }}>
              Reads through all your job emails, understands the true contextual intent (polite phrasing, contrastive clauses, outcome pivots), and automatically moves applications to the exact status:
            </div>

            {/* Target Statuses Tags */}
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, margin: '4px 0' }}>
              {[
                { label: 'Applied', color: '#64748b' },
                { label: 'Screening', color: '#0ea5e9' },
                { label: 'Interview', color: '#8b5cf6' },
                { label: 'Assessment', color: '#f59e0b' },
                { label: 'Offer', color: '#10b981' },
                { label: 'Rejected', color: '#ef4444' },
                { label: 'Position filled', color: '#f43f5e' },
              ].map((s) => (
                <span
                  key={s.label}
                  style={{
                    fontSize: 11,
                    fontWeight: 600,
                    padding: '3px 8px',
                    borderRadius: 999,
                    backgroundColor: `${s.color}15`,
                    color: s.color,
                    border: `1px solid ${s.color}35`,
                  }}
                >
                  ● {s.label}
                </span>
              ))}
            </div>

            {/* Agent Results Display */}
            {agentResult && (
              <div style={{ background: 'var(--surface-secondary)', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-md)', padding: 'var(--space-3)' }}>
                <div style={{ fontWeight: 600, fontSize: 13, color: 'var(--color-primary)', marginBottom: 6 }}>
                  ✓ Analysis Complete: {agentResult.totalAnalyzed} emails evaluated
                </div>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)', display: 'flex', flexWrap: 'wrap', gap: 16, marginBottom: 8 }}>
                  <span><strong>{agentResult.appsMoved}</strong> applications moved</span>
                  {(agentResult.appsCreated ?? 0) > 0 && <span><strong>{agentResult.appsCreated}</strong> newly tracked</span>}
                  {(agentResult.datesCorrected ?? 0) > 0 && <span><strong>{agentResult.datesCorrected}</strong> applied dates fixed</span>}
                  <span><strong>{agentResult.titlesUpgraded}</strong> roles upgraded</span>
                  {agentResult.geminiEnabled && (
                    <span>
                      <strong>{agentResult.geminiAnalyzed ?? 0}</strong> via Gemini ({agentResult.geminiModel || 'gemini'}), <strong>{agentResult.geminiCached ?? 0}</strong> cached
                    </span>
                  )}
                </div>
                {agentResult.actions && agentResult.actions.length > 0 && (
                  <div style={{ maxHeight: 180, overflowY: 'auto', fontSize: 12, borderTop: '1px solid var(--border-subtle)', paddingTop: 6 }}>
                    {agentResult.actions.slice(0, 10).map((act: any, idx: number) => (
                      <div key={idx} style={{ padding: '3px 0', display: 'flex', justifyContent: 'space-between', color: 'var(--text-muted)' }}>
                        <span><strong>{act.companyName}</strong> ({act.jobTitle}): {act.previousStatus} → <span style={{ color: 'var(--text-primary)', fontWeight: 600 }}>{act.newStatus}</span></span>
                      </div>
                    ))}
                    {agentResult.actions.length > 10 && (
                      <div style={{ color: 'var(--text-muted)', fontSize: 11, fontStyle: 'italic', marginTop: 4 }}>
                        + {agentResult.actions.length - 10} more applications updated
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Section 3: Notifications */}
        <div className="card">
          <div className="card-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}>
              <Bell size={18} style={{ color: 'var(--color-primary)' }} />
              <span className="card-title">Notifications</span>
            </div>
          </div>
          <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div>
                <div style={{ fontWeight: 600, color: 'var(--text-primary)', fontSize: 14 }}>In-App Activity Notifications</div>
                <div className="text-caption" style={{ color: 'var(--text-secondary)' }}>Record status changes in notification feed</div>
              </div>
              <Toggle
                id="toggle-notify-in-app"
                checked={settings.notify_in_app !== 'false'}
                onChange={(v) => setSetting('notify_in_app', v)}
              />
            </div>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingTop: 'var(--space-3)', borderTop: '1px solid var(--border-subtle)' }}>
              <div>
                <div style={{ fontWeight: 600, color: 'var(--text-primary)', fontSize: 14 }}>Telegram alerts</div>
                <div className="text-caption" style={{ color: 'var(--text-secondary)' }}>
                  {telegramConnected
                    ? 'Connected. You get a phone message for every new job email.'
                    : 'Get a phone message for every new job email. Click Connect Telegram, then press Start in the chat that opens.'}
                </div>
                {telegramStatus && (
                  <div className="text-caption" style={{ color: 'var(--color-primary)', marginTop: 4 }}>{telegramStatus}</div>
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)', flexShrink: 0 }}>
                {telegramConnected ? (
                  <>
                    <button className="btn btn-ghost btn-sm" onClick={testTelegram}>Send test message</button>
                    <button className="btn btn-ghost btn-sm" onClick={disconnectTelegram}>Disconnect</button>
                  </>
                ) : (
                  <button className="btn btn-secondary btn-sm" onClick={connectTelegram}><Send size={14} /> Connect Telegram</button>
                )}
                <Toggle
                  id="toggle-notify-telegram"
                  checked={settings.notify_telegram === 'true'}
                  onChange={(v) => setSetting('notify_telegram', v)}
                />
              </div>
            </div>
          </div>
        </div>

        {/* Section 4: Architecture & Security */}
        <div className="card" style={{ background: 'var(--surface-secondary)' }}>
          <div className="card-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }}>
              <Shield size={18} style={{ color: 'var(--color-primary)' }} />
              <span className="card-title">Account & Privacy</span>
            </div>
          </div>
          <div className="card-body">
            <p className="text-caption" style={{ color: 'var(--text-secondary)', lineHeight: 1.6 }}>
              Signed in as <strong>{auth?.email}</strong>. Job Tracker has read-only Gmail access and stores only job emails (first 4 KB of text), encrypted tokens and your applications. <a href="/privacy">Read the privacy note</a>.
            </p>
            <div style={{ display: 'flex', gap: 'var(--space-2)', marginTop: 'var(--space-3)', flexWrap: 'wrap' }}>
              <button className="btn btn-secondary btn-sm" onClick={handleSignOut}>Sign out</button>
              <button className="btn btn-ghost btn-sm" onClick={handleDeleteAccount} style={{ color: 'var(--error)' }}>Delete my data</button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
