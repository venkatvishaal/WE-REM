// Review queue (PRD 12): evidence the system would not decide on its own.
import { Router, Request, Response } from 'express';
import { dbAll, dbGet, dbRun } from '../db/database';
import { ah, uid } from '../middleware/auth';
import { applyEvidence, recordFeedback, Evidence } from '../services/evidence.service';
import { toStatus, isEventType, EVENT_TO_STATUS } from '../domain/status';

const router = Router();

router.get('/', ah(async (req: Request, res: Response) => {
  const rows = await dbAll<any>(
    `SELECT r.id, r.kind, r.source, r.payload_json, r.created_at, r.suggested_application_id,
            a.company_name AS suggested_company, a.job_title AS suggested_title, a.status AS suggested_status
     FROM review_items r LEFT JOIN applications a ON a.id = r.suggested_application_id AND a.user_id = r.user_id
     WHERE r.user_id = ? AND r.status = 'open' ORDER BY r.created_at DESC LIMIT 200`,
    [uid(req)],
  );
  res.json({
    count: rows.length,
    data: rows.map(({ payload_json, ...r }) => {
      const p = JSON.parse(payload_json) as Evidence;
      return {
        ...r,
        event: p.event, company: p.company, jobTitle: p.jobTitle, subject: p.subject, rawStatus: p.rawStatus,
        evidence: p.evidence, reason: p.reason, confidence: p.confidence, occurredAt: p.occurredAt,
        proposedStatus: p.event ? EVENT_TO_STATUS[p.event] : null,
      };
    }),
  });
}));

router.get('/count', ah(async (req: Request, res: Response) => {
  const row = await dbGet<{ c: number }>(`SELECT COUNT(*) AS c FROM review_items WHERE user_id = ? AND status = 'open'`, [uid(req)]);
  res.json({ count: row?.c ?? 0 });
}));

/**
 * POST /api/reviews/:id/resolve { action, applicationId?, status? }
 * confirm  — accept the proposal (as the user's decision)
 * link     — attach the evidence to an existing application
 * create   — make it a new application
 * correct  — set a different status
 * ignore / not_job — drop it (not_job also teaches the agent)
 */
router.post('/:id/resolve', ah(async (req: Request, res: Response) => {
  const userId = uid(req);
  const item = await dbGet<any>(`SELECT * FROM review_items WHERE id = ? AND user_id = ? AND status = 'open'`, [req.params.id, userId]);
  if (!item) {
    res.status(404).json({ error: 'Review item not found or already resolved' });
    return;
  }
  const action = String(req.body?.action || '');
  const payload = JSON.parse(item.payload_json) as Evidence;
  const now = new Date().toISOString();
  // The user's decision replaces the uncertain one; a fresh ID keeps both in the audit trail
  const decided: Evidence = { ...payload, confidence: undefined, sourceId: `${payload.sourceId}#review`, reason: `Confirmed by you in review${payload.reason ? ` (${payload.reason})` : ''}` };
  const text = [payload.subject, payload.rawStatus, payload.evidence].filter(Boolean).join(' — ').slice(0, 400) || payload.company || 'portal row';
  let applicationId: string | undefined;

  if (req.body?.applicationId) {
    const own = await dbGet<{ id: string }>('SELECT id FROM applications WHERE id = ? AND user_id = ?', [String(req.body.applicationId), userId]);
    if (!own) { res.status(400).json({ error: 'Unknown application' }); return; }
    applicationId = own.id;
  }

  if (action === 'confirm' || action === 'link' || action === 'create') {
    if (payload.event === 'STATUS_UNCLEAR' && action === 'confirm') {
      res.status(400).json({ error: 'Pick a status (correct) or link it; there is nothing to confirm' });
      return;
    }
    const target = applicationId || (action === 'confirm' ? item.suggested_application_id : undefined);
    const r = await applyEvidence(userId, {
      ...decided,
      applicationId: action === 'create' ? undefined : target || undefined,
      forceNew: action === 'create',
      recordOnly: payload.event === 'STATUS_UNCLEAR',
    });
    applicationId = r.applicationId;
  } else if (action === 'correct') {
    const status = toStatus(String(req.body?.status || ''));
    const target = applicationId || item.suggested_application_id;
    if (!status || !target) { res.status(400).json({ error: 'A valid status and an application are required' }); return; }
    await applyEvidence(userId, { ...decided, applicationId: target, recordOnly: true, event: 'STATUS_UNCLEAR' });
    await applyEvidence(userId, { source: 'user', sourceId: `user:${now}`, event: 'USER_CORRECTION', status, applicationId: target, occurredAt: payload.occurredAt || now, reason: 'Set in review' });
    applicationId = target;
    await recordFeedback(userId, { source: item.source, sourceId: payload.sourceId, text, predicted: payload.event, actualStatus: status });
  } else if (action === 'not_job') {
    await recordFeedback(userId, { source: item.source, sourceId: payload.sourceId, text, predicted: payload.event, actualEvent: 'NOT_JOB_RELATED' });
  } else if (action !== 'ignore') {
    res.status(400).json({ error: 'Unknown action' });
    return;
  }

  if (action === 'confirm' && isEventType(payload.event) && payload.event !== 'STATUS_UNCLEAR') {
    // Agreement is also a label (useful when the agent was unsure)
    await recordFeedback(userId, { source: item.source, sourceId: payload.sourceId, text, predicted: payload.event, actualEvent: payload.event });
  }
  await dbRun(`UPDATE review_items SET status = 'resolved', resolution = ?, resolved_at = ? WHERE id = ?`, [action, now, item.id]);
  if (applicationId) await dbRun('UPDATE applications SET needs_review = 0 WHERE id = ? AND user_id = ?', [applicationId, userId]);
  res.json({ success: true, applicationId });
}));

export default router;
