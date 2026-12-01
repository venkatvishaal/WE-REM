import { Router, Request, Response } from 'express';
import { syncExtensionApplications, importExtensionApplication, generateExtensionToken, validateExtensionToken, normalizePortalStatus } from '../services/portal-sync.service';
import { ah, uid } from '../middleware/auth';

const router = Router();

// ── Extension authentication middleware ─────────────────────────
// The extension sends Bearer tokens; the web app sends session cookies.
async function extensionAuth(req: Request, res: Response, next: () => void): Promise<void> {
  // If already authenticated via session cookie, proceed
  if (req.userId) { next(); return; }

  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith('Bearer ')) {
    const token = authHeader.slice(7);
    const userId = await validateExtensionToken(token);
    if (userId) {
      req.userId = userId;
      next();
      return;
    }
  }
  res.status(401).json({ error: 'Invalid extension token or session' });
}

// ── POST /api/extension/sync — Bulk sync from extension ─────────
router.post('/sync', extensionAuth, ah(async (req: Request, res: Response) => {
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

// ── POST /api/extension/token — Generate a new extension token ──
router.post('/token', ah(async (req: Request, res: Response) => {
  const token = await generateExtensionToken(uid(req));
  res.json({ token });
}));

// ── GET /api/extension/ping — Verify extension connection ───────
router.get('/ping', extensionAuth, ah(async (req: Request, res: Response) => {
  res.json({ connected: true, userId: uid(req) });
}));

export default router;
