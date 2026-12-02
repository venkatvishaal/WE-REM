import { Router, Request, Response } from 'express';
import {
  syncExtensionApplications,
  importExtensionApplication,
  generateExtensionToken,
  validateExtensionAuth,
  normalizePortalStatus,
  createPairingCode,
  listExtensionTokens,
  revokeExtensionToken,
} from '../services/portal-sync.service';
import { ah, uid } from '../middleware/auth';
import { dbAll } from '../db/database';
import { isTerminal, toStatus } from '../domain/status';

const router = Router();

const MAX_SYNC_BYTES = 256 * 1024;
const SYNC_RATE_WINDOW_MS = 60_000;
const SYNC_RATE_LIMIT = 20;
const syncRateBuckets = new Map<string, number[]>();

function checkDeviceRateLimit(key: string): number {
  const now = Date.now();
  const recent = (syncRateBuckets.get(key) || []).filter((ts) => now - ts < SYNC_RATE_WINDOW_MS);
  if (recent.length >= SYNC_RATE_LIMIT) {
    const retryAfterSec = Math.max(1, Math.ceil((SYNC_RATE_WINDOW_MS - (now - recent[0])) / 1000));
    syncRateBuckets.set(key, recent);
    return retryAfterSec;
  }
  recent.push(now);
  syncRateBuckets.set(key, recent);
  return 0;
}

// ── Extension authentication middleware ─────────────────────────
async function extensionAuth(req: Request, res: Response, next: () => void): Promise<void> {
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    const auth = await validateExtensionAuth(token);
    if (auth) {
      req.userId = auth.userId;
      (req as any).extensionDeviceId = auth.deviceId;
      next();
      return;
    }
  }
  if (req.userId) {
    next();
    return;
  }
  res.status(401).json({ error: 'Invalid extension token or session' });
}

// ── POST /api/extension/sync — Bulk sync from extension (§8.6: 256KB + rate limit) ──
router.post('/sync', extensionAuth, ah(async (req: Request, res: Response) => {
  const bytes = Buffer.byteLength(JSON.stringify(req.body || {}), 'utf-8');
  if (bytes > MAX_SYNC_BYTES) {
    res.status(413).json({ error: `Payload exceeds 256 KB limit (${bytes} bytes)` });
    return;
  }

  const rateKey = `${uid(req)}:${(req as any).extensionDeviceId || req.ip || 'web'}`;
  const retryAfter = checkDeviceRateLimit(rateKey);
  if (retryAfter > 0) {
    res.setHeader('Retry-After', String(retryAfter));
    res.status(429).json({ error: 'Extension sync rate limit exceeded', retryAfter });
    return;
  }

  const { sourceUrl, platform, companyHint, applications } = req.body;
  if (!sourceUrl || !platform || !Array.isArray(applications)) {
    res.status(400).json({ error: 'Missing required fields: sourceUrl, platform, applications[]' });
    return;
  }
  const result = await syncExtensionApplications(uid(req), { sourceUrl, platform, companyHint, applications });
  res.json(result);
}));

// ── POST /api/extension/import — Import a single untracked application ──
router.post('/import', extensionAuth, ah(async (req: Request, res: Response) => {
  const { companyName, jobTitle, requisitionId, statusRaw, portalUrl, appliedDate, updatedDate, movedForwardDate, interviewDate, rejectedDate, location } = req.body;
  if (!companyName || !jobTitle || !statusRaw) {
    res.status(400).json({ error: 'Missing required fields: companyName, jobTitle, statusRaw' });
    return;
  }
  const result = await importExtensionApplication(uid(req), {
    companyName, jobTitle, requisitionId, statusRaw, portalUrl, appliedDate, updatedDate, movedForwardDate, interviewDate, rejectedDate, location,
  });
  res.json(result);
}));

// ── POST /api/extension/normalize-status — Test status normalization ──
router.post('/normalize-status', extensionAuth, ah(async (req: Request, res: Response) => {
  const { statusTexts } = req.body;
  if (!Array.isArray(statusTexts)) {
    res.status(400).json({ error: 'Expected statusTexts[]' });
    return;
  }
  const results = statusTexts.map((raw: string) => ({
    raw,
    normalized: normalizePortalStatus(raw) || 'unknown',
  }));
  res.json({ results });
}));

// ── Pairing codes & per-device token management (§8.2-8.3) ───────
router.post('/pair-code', ah(async (req: Request, res: Response) => {
  const { deviceId, label } = req.body || {};
  res.json(await createPairingCode(uid(req), deviceId, label));
}));

router.post('/token', ah(async (req: Request, res: Response) => {
  const { deviceId, label } = req.body || {};
  const token = await generateExtensionToken(uid(req), deviceId, label);
  res.json({ token });
}));

router.get('/tokens', ah(async (req: Request, res: Response) => {
  res.json(await listExtensionTokens(uid(req)));
}));

router.delete('/tokens/:id', ah(async (req: Request, res: Response) => {
  const revoked = await revokeExtensionToken(uid(req), req.params.id);
  if (!revoked) {
    res.status(404).json({ error: 'Extension token not found' });
    return;
  }
  res.json({ success: true });
}));

// ── GET /api/extension/due?days=N — Stale open applications with a portal, grouped by host ──
router.get('/due', extensionAuth, ah(async (req: Request, res: Response) => {
  const days = Math.min(365, Math.max(0, Number(req.query.days ?? 7) || 0));
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  const rows = await dbAll<{ id: string; company_name: string; job_title: string; status: string; portal_url: string; last_activity_at: string }>(
    `SELECT id, company_name, job_title, status, portal_url, last_activity_at FROM applications
     WHERE user_id = ? AND portal_url IS NOT NULL AND portal_url <> '' AND last_activity_at < ?
     ORDER BY last_activity_at ASC`,
    [uid(req), cutoff],
  );
  const hosts: Record<string, Array<{ id: string; companyName: string; jobTitle: string; status: string; portalUrl: string; lastActivityAt: string }>> = {};
  for (const r of rows) {
    const status = toStatus(r.status);
    if (status && isTerminal(status)) continue;
    let host: string;
    try { host = new URL(r.portal_url).hostname; } catch { continue; }
    (hosts[host] ||= []).push({ id: r.id, companyName: r.company_name, jobTitle: r.job_title, status: r.status, portalUrl: r.portal_url, lastActivityAt: r.last_activity_at });
  }
  res.json({ days, hosts });
}));

// ── GET /api/extension/ping — Verify extension connection ───────
router.get('/ping', extensionAuth, ah(async (req: Request, res: Response) => {
  res.json({ connected: true, userId: uid(req), deviceId: (req as any).extensionDeviceId || 'session' });
}));

export default router;
