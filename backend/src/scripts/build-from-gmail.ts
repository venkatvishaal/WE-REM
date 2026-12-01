// Builds the local database from scratch, using only Gmail:
//  1. creates your user from the saved Gmail sign-in (data/.tokens.enc),
//  2. full Gmail scrape (repeated until no new job emails) through the rule pipeline,
//  3. the AI agent reads EVERY stored job email (full mode) and applies its verdicts through the pipeline.
// Run with the backend stopped: npx ts-node --transpile-only src/scripts/build-from-gmail.ts
import * as fs from 'fs';
import * as path from 'path';
import { initDb, dbAll, dbGet, dbRun, closeDb } from '../db/database';
import { decrypt } from '../utils/crypto';
import { upsertUser } from '../services/user.service';
import { saveTokens, GmailTokens } from '../services/gmail.service';
import { runGmailSync } from '../services/monitor.service';
import { emailContextAgent } from '../services/email-agent.service';
import { isGeminiEnabled } from '../services/gemini-classifier.service';

const DATA = path.resolve(__dirname, '../../data');

function oldTokens(): GmailTokens {
  const blob = fs.readFileSync(path.join(DATA, '.tokens.enc'), 'utf-8');
  for (const key of [process.env.TOKEN_ENCRYPTION_KEY, process.env.ENCRYPTION_KEY, 'change_this_to_a_random_32char_secret!!', 'default-insecure-key-change-me!!']) {
    if (!key) continue;
    try { return JSON.parse(decrypt(blob, key)); } catch { /* next key */ }
  }
  throw new Error('Could not read data/.tokens.enc; sign in with Google in the app instead');
}

async function gmailAddress(tokens: GmailTokens): Promise<string> {
  const { google } = await import('googleapis');
  const auth = new google.auth.OAuth2(process.env.GMAIL_CLIENT_ID, process.env.GMAIL_CLIENT_SECRET);
  auth.setCredentials(tokens as any);
  const p = await google.gmail({ version: 'v1', auth }).users.getProfile({ userId: 'me' });
  if (!p.data.emailAddress) throw new Error('Gmail returned no address');
  return p.data.emailAddress;
}

(async () => {
  if (fs.existsSync(path.join(DATA, 'pglite'))) throw new Error('data/pglite already exists; move it away first (this script only builds a fresh database)');
  process.env.TELEGRAM_BOT_TOKEN = ''; // no phone alerts for history being rebuilt

  await initDb();
  const tokens = oldTokens();
  const userId = await upsertUser(await gmailAddress(tokens));
  await saveTokens(userId, tokens);
  if (process.env.TELEGRAM_CHAT_ID) {
    await dbRun(`UPDATE users SET telegram_chat_id = ? WHERE id = ?`, [process.env.TELEGRAM_CHAT_ID, userId]);
    await dbRun(`UPDATE settings SET value = 'true' WHERE user_id = ? AND key = 'notify_telegram'`, [userId]);
  }
  console.log('[Build] User created from the saved Gmail sign-in');

  // Full scrape; each pass fetches up to 500 new emails, so repeat until nothing new arrives
  for (let pass = 1; pass <= 10; pass++) {
    const r = await runGmailSync(userId, true);
    console.log(`[Build] Gmail pass ${pass}: ${r.emailsFetched} new emails, ${r.appsCreated} applications created, ${r.appsUpdated} updated`);
    const status = await dbGet<{ sync_status: string }>('SELECT sync_status FROM users WHERE id = ?', [userId]);
    if (status?.sync_status === 'reconnect_needed') throw new Error('Gmail access expired: sign in with Google in the app, then run this again');
    if (r.emailsFetched === 0) break;
  }

  // The agent reads every job email with full context (not just the ones the rules were unsure about)
  if (isGeminiEnabled()) {
    const total = (await dbGet<{ c: number }>('SELECT COUNT(*) AS c FROM email_messages WHERE user_id = ?', [userId]))?.c || 0;
    console.log(`[Build] AI agent reading all ${total} stored emails (full mode)…`);
    const a = await emailContextAgent.runOnStoredEmails(userId, { scope: 'all', mode: 'full', maxGeminiCalls: 5000, refreshCache: true });
    console.log(`[Build] Agent: ${a.geminiAnalyzed} emails read, ${a.appsCreated} created, ${a.appsMoved} moved, ${a.reviewQueued} sent to Review, ${a.geminiDeferred} deferred (retried on later syncs)`);
  } else {
    console.log('[Build] GEMINI_API_KEY not set: skipped the AI agent pass');
  }

  const byStatus = await dbAll<{ status: string; n: number }>('SELECT status, COUNT(*) AS n FROM applications WHERE user_id = ? GROUP BY status ORDER BY n DESC', [userId]);
  const reviews = await dbAll<{ kind: string; n: number }>(`SELECT kind, COUNT(*) AS n FROM review_items WHERE user_id = ? AND status = 'open' GROUP BY kind`, [userId]);
  console.log('\n[Build] Applications by status:');
  for (const r of byStatus) console.log(`  ${r.status.padEnd(14)} ${r.n}`);
  console.log(`  ${'TOTAL'.padEnd(14)} ${byStatus.reduce((s, r) => s + r.n, 0)}`);
  console.log(`[Build] Waiting in Review: ${reviews.map((r) => `${r.n} ${r.kind}`).join(', ') || 'none'}`);
  await closeDb(); // clean shutdown with CHECKPOINT
  console.log('[Build] Done. Start the backend with npm run dev.');
})().catch(async (e) => { console.error('[Build] Failed:', e.message || e); await closeDb().catch(() => {}); process.exit(1); });
