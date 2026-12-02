import { Router, Request, Response } from 'express';
import { ah, uid, requireUser } from '../middleware/auth';
import { dbAll } from '../db/database';
import { emailContextAgent } from '../services/email-agent.service';
import { isGeminiEnabled, resolveGeminiModel } from '../services/gemini-classifier.service';
import { probeGeminiModels } from '../config/models';

const router = Router();

const AGENT_RATE_WINDOW_MS = 60_000;
const AGENT_RATE_LIMIT = 10;
const agentRateBuckets = new Map<string, number[]>();

function checkAgentRateLimit(userId: string): number {
  const now = Date.now();
  const recent = (agentRateBuckets.get(userId) || []).filter((ts) => now - ts < AGENT_RATE_WINDOW_MS);
  if (recent.length >= AGENT_RATE_LIMIT) {
    const retryAfter = Math.max(1, Math.ceil((AGENT_RATE_WINDOW_MS - (now - recent[0])) / 1000));
    agentRateBuckets.set(userId, recent);
    return retryAfter;
  }
  recent.push(now);
  agentRateBuckets.set(userId, recent);
  return 0;
}

// ── POST /api/agent/run ──────────────────────────────────────────
// Runs the Email Context Agent over stored emails to categorize and move applications
router.post('/run', ah(async (req: Request, res: Response) => {
  const userId = uid(req);
  const retryAfter = checkAgentRateLimit(userId);
  if (retryAfter > 0) {
    res.setHeader('Retry-After', String(retryAfter));
    res.status(429).json({ error: 'Agent rate limit exceeded. Wait a minute before retrying.', retryAfter });
    return;
  }
  const scope = req.body?.scope || 'all'; // 'all' | 'unprocessed'
  const dryRun = Boolean(req.body?.dryRun);
  const mode = req.body?.mode === 'full' ? 'full' : 'hybrid';
  const maxGeminiCalls = typeof req.body?.maxGeminiCalls === 'number' ? req.body.maxGeminiCalls : 40;
  const refreshCache = Boolean(req.body?.refreshCache);

  const result = await emailContextAgent.runOnStoredEmails(userId, {
    scope,
    dryRun,
    mode,
    maxGeminiCalls,
    refreshCache,
  });
  res.json({
    success: true,
    scope,
    dryRun,
    mode,
    geminiModel: isGeminiEnabled() ? resolveGeminiModel() : null,
    ...result,
  });
}));

// ── GET /api/agent/status ────────────────────────────────────────
// Returns current application status distribution across all 8 target statuses
router.get('/status', ah(async (req: Request, res: Response) => {
  const userId = uid(req);
  const rows = await dbAll<{ status: string; count: number }>(
    `SELECT status, COUNT(*) as count FROM applications WHERE user_id = ? GROUP BY status`,
    [userId],
  );

  const counts: Record<string, number> = {
    applied: 0,
    screening: 0,
    interview: 0,
    interviewed: 0,
    assessment: 0,
    offer: 0,
    rejected: 0,
    position_filled: 0,
  };

  for (const r of rows) {
    counts[r.status] = (counts[r.status] || 0) + Number(r.count);
  }

  // Also count applications with interview events in timeline for "interviewed"
  const interviewedTimelineCount = await dbAll<{ count: number }>(
    `SELECT COUNT(DISTINCT a.id) as count
     FROM applications a
     JOIN timeline_events t ON t.application_id = a.id
     WHERE a.user_id = ? AND t.event_type = 'interview'`,
    [userId],
  );

  res.json({
    distribution: counts,
    hadInterviewCount: Number(interviewedTimelineCount[0]?.count || 0),
    geminiEnabled: isGeminiEnabled(),
    geminiModel: isGeminiEnabled() ? resolveGeminiModel() : null,
  });
}));

// ── POST /api/agent/analyze-email ────────────────────────────────
// Analyzes a single email's context on demand
router.post('/analyze-email', ah(async (req: Request, res: Response) => {
  const retryAfter = checkAgentRateLimit(uid(req));
  if (retryAfter > 0) {
    res.setHeader('Retry-After', String(retryAfter));
    res.status(429).json({ error: 'Agent rate limit exceeded', retryAfter });
    return;
  }
  const { subject, sender, bodyText, receivedAt } = req.body || {};
  if (!subject && !bodyText) {
    res.status(400).json({ error: 'subject or bodyText is required' });
    return;
  }

  const analysis = emailContextAgent.analyze({
    subject: subject || '',
    sender: sender || '',
    bodyText: bodyText || '',
    receivedAt: receivedAt || new Date().toISOString(),
  });

  res.json(analysis);
}));

// ── GET /api/agent/models-health — Probe Gemini failover ladder (§5.4, §32 auth required) ──
router.get('/models-health', requireUser, ah(async (_req: Request, res: Response) => {
  res.json({ models: await probeGeminiModels() });
}));

export default router;
