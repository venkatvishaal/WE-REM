// Phase 0 spike client (PORTAL_VAULT_PLAN.md). The checks themselves run on Render
// (backend/src/services/session-life.service.ts, ENABLE_SESSION_LIFE=true). Run from backend/:
//   npx ts-node --transpile-only eval/probe/session-life.ts capture <name> <status-url>
//       a browser opens on your PC, you log in yourself, press Enter here; the session is uploaded to Render
//   ... session-life.ts check-now           check every live session now (normally every 6 h by itself)
//   ... session-life.ts report              how long each session stayed logged in
//   ... session-life.ts login-test <name> <url> <username>   one password login FROM RENDER; password asked, never saved
//   ... session-life.ts wipe                delete all spike sessions and results (do this when the spike ends)
// Needs SPIKE_API (https://<your-app>.onrender.com) and SESSION_LIFE_TOKEN in backend/.env or the environment.
import 'dotenv/config';
import * as readline from 'readline';
import { chromium } from 'playwright';

const API = (process.env.SPIKE_API || '').replace(/\/+$/, '');
const TOKEN = process.env.SESSION_LIFE_TOKEN || '';

async function call(method: string, path: string, body?: object): Promise<any> {
  if (!/^https?:\/\//.test(API) || !TOKEN) throw new Error('Set SPIKE_API and SESSION_LIFE_TOKEN (backend/.env)');
  const res = await fetch(`${API}/api/spike${path}`, {
    method, headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${res.status} ${json.error || res.statusText}`);
  return json;
}

async function prompt(q: string, hidden = false): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (hidden) (rl as any)._writeToOutput = (s: string) => { if (s.startsWith(q)) process.stdout.write(q); };
  const a = await new Promise<string>(res => rl.question(q, res));
  rl.close();
  if (hidden) process.stdout.write('\n');
  return a;
}

async function capture(name: string, url: string) {
  const browser = await chromium.launch({ headless: false });
  const ctx = await browser.newContext();
  await (await ctx.newPage()).goto(url);
  await prompt('Log in in the browser window, open your applications page, then press Enter here... ');
  const state = await ctx.storageState();
  await browser.close();
  console.log(await call('POST', '/sessions', { name, url, state }), `(${state.cookies.length} cookies)`);
}

async function main() {
  const [cmd, a, b, c] = process.argv.slice(2);
  if (cmd === 'capture' && a && b) return capture(a, b);
  if (cmd === 'check-now') return console.log(await call('POST', '/check-now'));
  if (cmd === 'report') {
    const r = await call('GET', '/report');
    console.table(r.checks.map((x: any) => ({ at: x.at, name: x.name, outcome: x.outcome, apps: x.apps, ms: x.ms, error: x.error || '' })));
    return console.table(r.summary);
  }
  if (cmd === 'login-test' && a && b && c) {
    const password = await prompt(`Password for ${c} (sent once to your server, never saved): `, true);
    return console.log(await call('POST', '/login-test', { name: a, url: b, username: c, password }));
  }
  if (cmd === 'wipe') return console.log(await call('DELETE', '/sessions'));
  throw new Error('usage: capture <name> <url> | check-now | report | login-test <name> <url> <username> | wipe');
}

main().catch(e => { console.error(e.message || e); process.exit(1); });
