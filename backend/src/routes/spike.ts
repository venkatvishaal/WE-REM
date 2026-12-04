// Phase 0 spike endpoints (PORTAL_VAULT_PLAN.md). Mounted only with ENABLE_SESSION_LIFE=true.
// Operator-only: every call needs `Authorization: Bearer <SESSION_LIFE_TOKEN>` (not a user session).
import * as crypto from 'crypto';
import express, { Router, Request, Response, NextFunction } from 'express';
import { ah } from '../middleware/auth';
import { saveCapture, runDueChecks, report, wipe, loginTest } from '../services/session-life.service';

const router = Router();
router.use(express.json({ limit: '2mb' })); // storage states are bigger than the global 100 KB limit

const digest = (s: string) => crypto.createHash('sha256').update(s).digest();

export function tokenOk(header: string | undefined, secret: string | undefined): boolean {
  if (!secret || secret.length < 32 || !header?.startsWith('Bearer ')) return false;
  return crypto.timingSafeEqual(digest(header.slice(7).trim()), digest(secret));
}

router.use((req: Request, res: Response, next: NextFunction) => {
  if (tokenOk(req.get('authorization'), process.env.SESSION_LIFE_TOKEN)) return next();
  res.status(401).json({ error: 'Bad or missing SESSION_LIFE_TOKEN' });
});

const NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;
const httpsUrl = (u: unknown): u is string => { try { return new URL(String(u)).protocol === 'https:'; } catch { return false; } };

router.post('/sessions', ah(async (req: Request, res: Response) => {
  const { name, url, state } = req.body || {};
  if (!NAME.test(String(name)) || !httpsUrl(url) || !Array.isArray(state?.cookies) || !Array.isArray(state?.origins)) {
    res.status(400).json({ error: 'need name (a-z0-9-), https url, Playwright storage state' });
    return;
  }
  await saveCapture(name, url, state);
  res.json({ saved: [name, `${name}.raw`] });
}));

router.post('/check-now', ah(async (_req: Request, res: Response) => {
  res.json({ checked: await runDueChecks(true) });
}));

router.get('/report', ah(async (_req: Request, res: Response) => {
  res.json(await report());
}));

router.post('/login-test', ah(async (req: Request, res: Response) => {
  const { name, url, username, password } = req.body || {};
  if (!NAME.test(String(name)) || !httpsUrl(url) || typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
    res.status(400).json({ error: 'need name, https url, username, password' });
    return;
  }
  res.json(await loginTest(name, url, username, password));
}));

router.delete('/sessions', ah(async (_req: Request, res: Response) => {
  await wipe();
  res.json({ wiped: true });
}));

export default router;
