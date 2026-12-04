// Phase 0 spike (PORTAL_VAULT_PLAN.md), run inside the Render service: how long does a captured portal login
// session survive when replayed from a datacenter IP, and does a password login from here get challenged?
// Statuses are read with the real extension detector. Enabled only with ENABLE_SESSION_LIFE=true.
// shortcut: spike only — one browser at a time in the API process (512 MB); move to a separate worker after Phase 0.
import * as fs from 'fs';
import * as path from 'path';
import type { Browser, BrowserContext } from 'playwright';
import { dbAll, dbGet, dbRun } from '../db/database';
import { encrypt, decrypt, generateId } from '../utils/crypto';
import { encryptionKey } from './gmail.service';

type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>;
export type Outcome = 'ok' | 'login' | 'challenge' | 'unknown' | 'error';
export interface Check { at: string; name: string; host: string; outcome: Outcome; apps: number; path: string; ms: number; cookie_expires_min: string | null; error?: string | null }

export const DETECTOR = path.resolve(__dirname, '../../../extension/dist/content/detector.js');
// Runs before the detector bundle and captures what it would have sent to the extension's background.
export const STUB = `(() => {
  const rt = { id: 'jt-probe', lastError: undefined,
    sendMessage(msg, cb) { if (msg && msg.type === 'PORTAL_DETECTED') window.__jtProbe = msg.data; if (msg && msg.type === 'LOGIN_PAGE') window.__jtLogin = msg.url; if (cb) cb(); },
    onMessage: { addListener() {} } };
  if (!window.chrome) window.chrome = {};
  Object.defineProperty(window.chrome, 'runtime', { value: rt, configurable: true });
})();`;

const CHECK_EVERY_MS = 6 * 3600_000;
const WAIT_MS = 25_000;
const CHALLENGE = /captcha|are you a robot|verify (?:it'?s|that it'?s) you|verification code|one[- ]time (?:pass)?code|unusual activity|security check|enter the code/i;

/** Order matters: a login page with a CAPTCHA is a challenge; a page with apps is ok even if a sign-in link shows. */
export function classify(p: { challenge: boolean; login: boolean; apps: number }): Outcome {
  if (p.challenge) return 'challenge';
  if (p.apps > 0) return 'ok';
  if (p.login) return 'login';
  return 'unknown';
}

const isDead = (o?: string) => o === 'login' || o === 'challenge';

export function summarize(log: Check[], capturedAt: Record<string, string>) {
  return Object.entries(capturedAt).map(([name, start]) => {
    const runs = log.filter(c => c.name === name);
    const lastOk = runs.filter(c => c.outcome === 'ok').pop();
    const dead = runs.find(c => isDead(c.outcome));
    const hours = (a: string) => Math.round((Date.parse(a) - Date.parse(start)) / 36e5 * 10) / 10;
    return {
      name, checks: runs.length, errors: runs.filter(c => c.outcome === 'error' || c.outcome === 'unknown').length,
      aliveHours: lastOk ? hours(lastOk.at) : 0,
      endedBy: dead ? `${dead.outcome} after ${hours(dead.at)}h` : 'still alive',
    };
  });
}

function earliestExpiry(state: StorageState, host: string): string | null {
  const exp = state.cookies.filter(c => host.endsWith(c.domain.replace(/^\./, '')) && c.expires > 0).map(c => c.expires);
  return exp.length ? new Date(Math.min(...exp) * 1000).toISOString() : null; // null = session cookies only
}

async function launch(): Promise<Browser> {
  if (!fs.existsSync(DETECTOR)) throw new Error(`missing ${DETECTOR}; build the extension first`);
  const { chromium } = await import('playwright');
  return chromium.launch({ args: ['--disable-dev-shm-usage'] }); // container /dev/shm is tiny
}

/** Opens url in ctx, runs the extension detector, returns what it saw. Never returns page text. */
async function visit(ctx: BrowserContext, url: string): Promise<{ outcome: Outcome; apps: number; path: string }> {
  const page = await ctx.newPage();
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
    await page.addScriptTag({ content: STUB });
    await page.addScriptTag({ content: fs.readFileSync(DETECTOR, 'utf8') });
    await page.waitForFunction('(window.__jtProbe && window.__jtProbe.applications.length) || window.__jtLogin', undefined, { timeout: WAIT_MS, polling: 250 }).catch(() => {});
    const r = await page.evaluate(`({ apps: (window.__jtProbe && window.__jtProbe.applications.length) || 0,
      login: !!window.__jtLogin, text: document.body ? document.body.innerText.slice(0, 5000) : '' })`) as { apps: number; login: boolean; text: string };
    const u = new URL(page.url());
    return { outcome: classify({ challenge: CHALLENGE.test(r.text), login: r.login, apps: r.apps }), apps: r.apps, path: u.host + u.pathname };
  } finally { await page.close(); }
}

async function record(c: Check): Promise<void> {
  await dbRun(
    `INSERT INTO spike_checks (id, at, name, host, outcome, apps, path, ms, cookie_expires_min, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [generateId(), c.at, c.name, c.host, c.outcome, c.apps, c.path, c.ms, c.cookie_expires_min, c.error ?? null],
  );
  console.log(`[SessionLife] ${c.name} ${c.outcome} apps=${c.apps} ${c.ms}ms${c.error ? ' err=' + c.error : ''}`);
}

async function putSession(name: string, url: string, refresh: boolean, capturedAt: string, state: StorageState): Promise<void> {
  await dbRun(
    `INSERT INTO spike_sessions (name, url, refresh, captured_at, state_enc) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (name) DO UPDATE SET url = excluded.url, refresh = excluded.refresh, captured_at = excluded.captured_at, state_enc = excluded.state_enc`,
    [name, url, refresh, capturedAt, encrypt(JSON.stringify(state), encryptionKey())],
  );
}

/** A fresh capture replaces both copies and clears their history. */
export async function saveCapture(name: string, url: string, state: StorageState): Promise<void> {
  const at = new Date().toISOString();
  await dbRun(`DELETE FROM spike_checks WHERE name IN (?, ?)`, [name, `${name}.raw`]);
  await putSession(name, url, true, at, state);        // refreshed after each good check, like the real worker
  await putSession(`${name}.raw`, url, false, at, state); // never refreshed: raw cookie lifetime
}

let busy = false;

/** Checks every live session whose last check is older than 6 h (or all live ones with force). */
export async function runDueChecks(force = false): Promise<number> {
  if (busy) return 0;
  busy = true;
  let done = 0;
  try {
    const sessions = await dbAll<{ name: string; url: string; refresh: boolean; state_enc: string }>('SELECT name, url, refresh, state_enc FROM spike_sessions ORDER BY name');
    for (const s of sessions) {
      const last = await dbGet<{ at: string; outcome: string }>('SELECT at, outcome FROM spike_checks WHERE name = ? ORDER BY at DESC LIMIT 1', [s.name]);
      if (isDead(last?.outcome)) continue; // stop poking a portal once the session is gone
      if (!force && last && Date.now() - Date.parse(last.at) < CHECK_EVERY_MS) continue;
      const host = new URL(s.url).host;
      const t0 = Date.now();
      const state = JSON.parse(decrypt(s.state_enc, encryptionKey())) as StorageState;
      const browser = await launch(); // one browser per session, closed right after: keeps peak memory low
      try {
        const ctx = await browser.newContext({ storageState: state });
        const r = await visit(ctx, s.url);
        const fresh = await ctx.storageState();
        if (r.outcome === 'ok' && s.refresh) await dbRun('UPDATE spike_sessions SET state_enc = ? WHERE name = ?', [encrypt(JSON.stringify(fresh), encryptionKey()), s.name]);
        await record({ at: new Date().toISOString(), name: s.name, host, ...r, ms: Date.now() - t0, cookie_expires_min: earliestExpiry(s.refresh ? fresh : state, new URL(s.url).hostname) });
      } catch (e) {
        await record({ at: new Date().toISOString(), name: s.name, host, outcome: 'error', apps: 0, path: '', ms: Date.now() - t0, cookie_expires_min: null, error: String((e as Error).message || e).split('\n')[0].slice(0, 300) });
      } finally { await browser.close(); }
      done++;
    }
  } finally { busy = false; }
  return done;
}

export async function report() {
  const sessions = await dbAll<{ name: string; captured_at: string }>('SELECT name, captured_at FROM spike_sessions');
  const log = await dbAll<Check>('SELECT at, name, host, outcome, apps, path, ms, cookie_expires_min, error FROM spike_checks ORDER BY at');
  return { summary: summarize(log, Object.fromEntries(sessions.map(s => [s.name, s.captured_at]))), checks: log };
}

export async function wipe(): Promise<void> {
  await dbRun('DELETE FROM spike_checks');
  await dbRun('DELETE FROM spike_sessions');
}

/** One password login from this server. The password is used once and never stored or logged. */
export async function loginTest(name: string, url: string, username: string, password: string): Promise<{ outcome: Outcome; apps: number; path: string }> {
  if (busy) throw new Error('A check is running; try again in a minute');
  busy = true;
  const browser = await launch().catch((e) => { busy = false; throw e; });
  const t0 = Date.now();
  try {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {});
    const pw = page.locator('input[type="password"]:visible').first();
    if (!(await pw.count())) await page.getByRole('button', { name: /sign in|log in/i }).first().click({ timeout: 10_000 }).catch(() => {});
    const user = page.locator('[data-automation-id="email"], input[type="email"], input[autocomplete="username"], input[name*="user" i], input[type="text"]').locator('visible=true').first();
    await user.fill(username, { timeout: 15_000 });
    await pw.fill(password, { timeout: 15_000 });
    await pw.press('Enter');
    await page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => {});
    await page.waitForTimeout(5_000);
    await page.close();
    const r = await visit(ctx, url);
    await record({ at: new Date().toISOString(), name: `${name}.login-test`, host: new URL(url).host, ...r, ms: Date.now() - t0, cookie_expires_min: null });
    // A good login also starts a lifetime track that began in the cloud
    if (r.outcome === 'ok') await putSession(`${name}.cloudlogin`, url, true, new Date().toISOString(), await ctx.storageState());
    return r;
  } finally { await browser.close(); busy = false; }
}

let timer: NodeJS.Timeout | null = null;

export function startSessionLife(): void {
  if (timer) return;
  const tick = () => runDueChecks().catch((e) => console.warn('[SessionLife] tick failed:', e?.message || e));
  // Due-ness lives in the DB, so restarts and deploys don't reset the 6 h schedule
  timer = setInterval(tick, 15 * 60_000);
  timer.unref();
  setTimeout(tick, 2 * 60_000).unref();
  console.log('[SessionLife] Phase 0 session checks enabled');
}
