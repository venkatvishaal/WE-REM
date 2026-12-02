// Per-tenant portal probe (Phase 8 gate). Tiers each tenant by the cheapest mode that finds
// applications in >= 80% of runs: A fetch, B headless, C headed only, D none.
//   npx ts-node --transpile-only eval/probe/probe.ts            (reads eval/probe/tenants.json)
//   npx ts-node --transpile-only eval/probe/probe.ts --dry <url> (1 run/mode, no cookies)
// Detection injects the built extension bundle (extension/dist/content/detector.js) with a stub
// chrome.runtime that captures the PORTAL_DETECTED message. Never clicks anything on the page.
import * as fs from 'fs';
import * as path from 'path';
import { chromium, request, Browser, BrowserContext } from 'playwright';

type Cookie = Parameters<BrowserContext['addCookies']>[0][number];
interface Tenant { tenant: string; url: string; cookieJar: Cookie[] }
type Mode = 'fetch' | 'headless' | 'headed';
interface Run { mode: Mode; run: number; render_ms: number; success: boolean; apps: number; peakPssMiB: number | null; error?: string }

const MODES: Mode[] = ['fetch', 'headless', 'headed'];
const TIER: Record<Mode, string> = { fetch: 'A', headless: 'B', headed: 'C' };
const DETECT_TIMEOUT_MS = 20_000;
const DETECTOR = path.resolve(__dirname, '../../../extension/dist/content/detector.js');

// Stub runs before the bundle: the detector only messages chrome.runtime when it finds >= 1 app.
const STUB = `(() => {
  const rt = { id: 'jt-probe', lastError: undefined,
    sendMessage(msg, cb) { if (msg && msg.type === 'PORTAL_DETECTED') window.__jtProbe = msg.data; if (cb) cb(); },
    onMessage: { addListener() {} } };
  if (!window.chrome) window.chrome = {};
  Object.defineProperty(window.chrome, 'runtime', { value: rt, configurable: true });
})();`;

// ── memory: Linux only, PSS summed over a process tree ─────────────
function treePids(root: number): number[] {
  const children = new Map<number, number[]>();
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      children.set(ppid, [...(children.get(ppid) || []), Number(d)]);
    } catch { /* process exited */ }
  }
  const out = [root];
  for (let i = 0; i < out.length; i++) out.push(...(children.get(out[i]) || []));
  return out;
}

function pssMiB(root: number): number {
  let kb = 0;
  for (const pid of treePids(root)) {
    try {
      const m = fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8').match(/^Pss:\s+(\d+) kB/m);
      if (m) kb += Number(m[1]);
    } catch { /* process exited */ }
  }
  return kb / 1024;
}

function samplePss(pid: number | undefined): () => number | null {
  if (process.platform !== 'linux' || !pid) return () => null;
  let peak = 0;
  const tick = () => { try { peak = Math.max(peak, pssMiB(pid)); } catch { /* ignore */ } };
  tick();
  const t = setInterval(tick, 250);
  return () => { clearInterval(t); tick(); return Math.round(peak * 10) / 10; };
}

// ── detection inside a page ────────────────────────────────────────
async function detect(ctx: BrowserContext, url: string, t0: number, html?: string): Promise<{ apps: number; ms: number }> {
  const page = await ctx.newPage();
  if (html !== undefined) {
    // fetch mode: serve the fetched HTML minus its scripts, block every subresource.
    await page.route('**/*', r => r.request().isNavigationRequest() && r.request().frame() === page.mainFrame()
      ? r.fulfill({ status: 200, contentType: 'text/html', body: html.replace(/<script\b[\s\S]*?<\/script>/gi, '') })
      : r.abort());
  }
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await page.addScriptTag({ content: STUB });
  await page.addScriptTag({ content: fs.readFileSync(DETECTOR, 'utf8') });
  const remaining = Math.max(1000, DETECT_TIMEOUT_MS - (Date.now() - t0));
  const found = await page.waitForFunction('window.__jtProbe && window.__jtProbe.applications.length', undefined, { timeout: remaining, polling: 100 })
    .then(h => h.jsonValue() as Promise<number>)
    .catch(() => 0);
  return { apps: found, ms: Date.now() - t0 };
}

let analysisBrowser: Browser | undefined; // shared, only renders already-fetched static HTML

async function runOnce(t: Tenant, mode: Mode, run: number): Promise<Run> {
  const t0 = Date.now();
  let stop: () => number | null = () => null;
  try {
    if (mode === 'fetch') {
      stop = samplePss(process.pid); // the fetcher's own cost; the analysis browser is not counted
      const cookies = t.cookieJar.map(c => ({
        name: c.name, value: c.value, domain: c.domain ?? new URL(c.url ?? t.url).hostname, path: c.path ?? '/',
        expires: c.expires ?? -1, httpOnly: c.httpOnly ?? false, secure: c.secure ?? false, sameSite: c.sameSite ?? 'Lax' as const,
      }));
      const api = await request.newContext({ storageState: { cookies, origins: [] } });
      const res = await api.get(t.url, { timeout: 45_000 });
      const html = await res.text();
      await api.dispose();
      analysisBrowser ??= await chromium.launch();
      const ctx = await analysisBrowser.newContext({ javaScriptEnabled: true });
      try {
        const r = await detect(ctx, res.url(), t0, html);
        return { mode, run, render_ms: r.ms, success: r.apps > 0, apps: r.apps, peakPssMiB: stop() };
      } finally { await ctx.close(); }
    }
    // Fresh browser per run so PSS reflects one render; launchServer exposes the pid.
    const server = await chromium.launchServer({ headless: mode === 'headless' });
    stop = samplePss(server.process().pid);
    try {
      const browser = await chromium.connect(server.wsEndpoint());
      const ctx = await browser.newContext();
      if (t.cookieJar.length) await ctx.addCookies(t.cookieJar);
      const r = await detect(ctx, t.url, t0);
      return { mode, run, render_ms: r.ms, success: r.apps > 0, apps: r.apps, peakPssMiB: stop() };
    } finally { await server.close(); }
  } catch (e) {
    return { mode, run, render_ms: Date.now() - t0, success: false, apps: 0, peakPssMiB: stop(), error: String((e as Error).message || e).split('\n')[0] };
  }
}

function shuffle<T>(a: T[]): T[] {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export function tierOf(runs: Run[], perMode: number): { tier: string; mode: Mode | null } {
  const need = Math.ceil(perMode * 0.8); // 8 of 10
  for (const m of MODES) if (runs.filter(r => r.mode === m && r.success).length >= need) return { tier: TIER[m], mode: m };
  return { tier: 'D', mode: null };
}

async function main() {
  const dry = process.argv.indexOf('--dry');
  const tenantsFile = path.join(__dirname, 'tenants.json');
  const tenants: Tenant[] = dry >= 0
    ? [{ tenant: 'dry-run', url: process.argv[dry + 1], cookieJar: [] }]
    : JSON.parse(fs.readFileSync(tenantsFile, 'utf8'));
  if (dry >= 0 && !/^https?:\/\//.test(tenants[0].url || '')) throw new Error('usage: --dry <http(s) url>');
  if (!fs.existsSync(DETECTOR)) throw new Error(`missing ${DETECTOR}; run "npm run build" in extension/`);
  const perMode = dry >= 0 ? 1 : 10;

  const results = [];
  for (const t of tenants) {
    if (!t.tenant || !/^https?:\/\//.test(t.url) || !Array.isArray(t.cookieJar)) throw new Error(`bad tenant entry: ${JSON.stringify(t.tenant)}`);
    const plan = shuffle(MODES.flatMap(mode => Array.from({ length: perMode }, (_, i) => ({ mode, run: i + 1 }))));
    const runs: Run[] = [];
    for (const p of plan) {
      const r = await runOnce(t, p.mode, p.run);
      runs.push(r);
      console.log(`${t.tenant} ${p.mode}#${p.run} ${r.success ? 'ok' : 'miss'} apps=${r.apps} ${r.render_ms}ms pss=${r.peakPssMiB ?? 'n/a'}${r.error ? ' err=' + r.error : ''}`);
    }
    const { tier, mode } = tierOf(runs, perMode);
    const chosen = runs.filter(r => r.mode === (mode ?? 'headed'));
    const pss = chosen.map(r => r.peakPssMiB).filter((x): x is number => x !== null);
    results.push({
      tenant: t.tenant, url: t.url, tier, mode,
      median_render_ms: median(chosen.filter(r => r.success || !mode).map(r => r.render_ms)),
      peakPssMiB: pss.length ? Math.max(...pss) : null,
      successByMode: Object.fromEntries(MODES.map(m => [m, runs.filter(r => r.mode === m && r.success).length])),
      runs,
    });
  }
  await analysisBrowser?.close();

  const out = path.join(__dirname, dry >= 0 ? 'probe-results.dry.json' : 'probe-results.json');
  fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), platform: process.platform, runsPerMode: perMode, results }, null, 2));
  console.table(results.map(r => ({ tenant: r.tenant, tier: r.tier, mode: r.mode ?? '-', median_render_ms: r.median_render_ms, peakPssMiB: r.peakPssMiB })));
  console.log(`wrote ${out}`);
}

// self-check for the tier rule
{
  const mk = (mode: Mode, ok: number): Run[] => Array.from({ length: 10 }, (_, i) => ({ mode, run: i, render_ms: 1, success: i < ok, apps: 0, peakPssMiB: null }));
  console.assert(tierOf([...mk('fetch', 8), ...mk('headless', 10), ...mk('headed', 10)], 10).tier === 'A');
  console.assert(tierOf([...mk('fetch', 7), ...mk('headless', 8), ...mk('headed', 10)], 10).tier === 'B');
  console.assert(tierOf([...mk('fetch', 0), ...mk('headless', 7), ...mk('headed', 9)], 10).tier === 'C');
  console.assert(tierOf([...mk('fetch', 7), ...mk('headless', 7), ...mk('headed', 7)], 10).tier === 'D');
}

main().catch(e => { console.error(e); process.exit(1); });
