// Lets the AI agent read every stored email it has not judged yet (full mode); cached verdicts are reused.
// Run with the backend stopped: npx ts-node --transpile-only src/scripts/agent-pass.ts
import { initDb, dbAll, closeDb } from '../db/database';
import { emailContextAgent } from '../services/email-agent.service';

(async () => {
  process.env.TELEGRAM_BOT_TOKEN = ''; // history, not news: no phone alerts
  await initDb();
  for (const { id } of await dbAll<{ id: string }>('SELECT id FROM users')) {
    const a = await emailContextAgent.runOnStoredEmails(id, { scope: 'unprocessed', mode: 'full', maxGeminiCalls: 5000 });
    console.log(`[AgentPass] ${a.geminiAnalyzed} read, ${a.geminiCached} cached, ${a.appsCreated} created, ${a.appsMoved} moved, ${a.reviewQueued} to Review, ${a.geminiDeferred} still waiting`);
  }
  const byStatus = await dbAll<{ status: string; n: number }>('SELECT status, COUNT(*) AS n FROM applications GROUP BY status ORDER BY n DESC');
  console.log(byStatus.map((r) => `${r.status}: ${r.n}`).join(', '));
  await closeDb();
})().catch(async (e) => { console.error('[AgentPass] Failed:', e.message || e); await closeDb().catch(() => {}); process.exit(1); });
