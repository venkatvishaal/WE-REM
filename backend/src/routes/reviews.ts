// Review queue (PRD §12 & v2.0 §§9-10): grouped triage, bulk confirm, merge proposals, FIFO cap, undo replay.
import { Router, Request, Response } from 'express';
import { dbAll, dbGet, dbRun, dbTx } from '../db/database';
import { ah, uid } from '../middleware/auth';
import {
  applyEvidence,
  replayApplicationFromTimeline,
  recordFeedback,
  AUTO_APPLY_CONFIDENCE,
  REVIEW_CONFIDENCE,
  REVIEW_QUEUE_CAP,
  Evidence,
} from '../services/evidence.service';
import {
  toStatus,
  isEventType,
  EVENT_TO_STATUS,
} from '../domain/status';
import { syncExtensionApplications } from '../services/portal-sync.service';

const router = Router();

router.get('/', ah(async (req: Request, res: Response) => {
  const userId = uid(req);
  const rows = await dbAll<any>(
    `SELECT r.id, r.kind, r.source, r.payload_json, r.created_at, r.suggested_application_id,
            a.company_name AS suggested_company, a.job_title AS suggested_title, a.status AS suggested_status
     FROM review_items r LEFT JOIN applications a ON a.id = r.suggested_application_id AND a.user_id = r.user_id
     WHERE r.user_id = ? AND r.status = 'open' ORDER BY r.created_at DESC LIMIT 200`,
    [userId],
  );

  const recentResolved = await dbAll<{ id: string; kind: string; resolution: string | null; resolved_at: string }>(
    `SELECT id, kind, resolution, resolved_at FROM review_items
     WHERE user_id = ? AND status = 'resolved' AND resolution NOT IN ('fifo_evicted', 'undone')
       AND resolved_at IS NOT NULL
     ORDER BY resolved_at DESC LIMIT 5`,
    [userId],
  );

  const data = rows.map(({ payload_json, ...r }) => {
    const p = JSON.parse(payload_json) as Evidence;
    const company = p.company || r.suggested_company || undefined;
    return {
      ...r,
      groupKey: (company || 'Unknown').trim(),
      event: p.event,
      company,
      jobTitle: p.jobTitle,
      subject: p.subject,
      rawStatus: p.rawStatus,
      evidence: p.evidence,
      reason: p.reason,
      confidence: p.confidence,
      occurredAt: p.occurredAt,
      proposedStatus: p.event ? EVENT_TO_STATUS[p.event] : null,
    };
  });

  res.json({
    count: data.length,
    queueCap: REVIEW_QUEUE_CAP,
    confidenceBand: { reviewMin: REVIEW_CONFIDENCE, autoApplyMin: AUTO_APPLY_CONFIDENCE },
    recentResolved,
    data,
  });
}));

router.get('/count', ah(async (req: Request, res: Response) => {
  const row = await dbGet<{ c: number }>(`SELECT COUNT(*) AS c FROM review_items WHERE user_id = ? AND status = 'open'`, [uid(req)]);
  res.json({ count: row?.c ?? 0, queueCap: REVIEW_QUEUE_CAP });
}));

async function resolveOneItem(
  userId: string,
  item: any,
  action: string,
  opts: { applicationId?: string; status?: string },
): Promise<{ applicationId?: string }> {
  const payload = JSON.parse(item.payload_json) as Evidence;
  const now = new Date().toISOString();
  const decided: Evidence = {
    ...payload,
    confidence: undefined,
    sourceId: `${payload.sourceId}#review`,
    reason: `Confirmed by you in review${payload.reason ? ` (${payload.reason})` : ''}`,
  };
  const text = [payload.subject, payload.rawStatus, payload.evidence].filter(Boolean).join(' — ').slice(0, 400) || payload.company || 'portal row';
  let applicationId: string | undefined = opts.applicationId;

  if (applicationId) {
    const own = await dbGet<{ id: string }>('SELECT id FROM applications WHERE id = ? AND user_id = ?', [applicationId, userId]);
    if (!own) throw Object.assign(new Error('Unknown application'), { statusCode: 400 });
  }

  // 28 Confirming a cross-source merge_proposal snapshots merged_from lineage for reversible /unmerge
  if (action === 'merge' || (item.kind === 'merge_proposal' && action === 'confirm')) {
    const sourceAppId = payload.applicationId;
    const targetAppId = applicationId || item.suggested_application_id;
    if (sourceAppId && targetAppId && sourceAppId !== targetAppId) {
      await dbTx(async () => {
        const srcApp = await dbGet<any>(`SELECT * FROM applications WHERE id = ? AND user_id = ?`, [sourceAppId, userId]);
        const tgtApp = await dbGet<any>(`SELECT merged_from FROM applications WHERE id = ? AND user_id = ?`, [targetAppId, userId]);
        const srcEvents = await dbAll<{ source_id: string | null }>(`SELECT source_id FROM timeline_events WHERE application_id = ? AND source_id IS NOT NULL`, [sourceAppId]);
        const srcEmails = await dbAll<{ id: string }>(`SELECT id FROM email_messages WHERE application_id = ? AND user_id = ?`, [sourceAppId, userId]);
        const srcSnaps = await dbAll<{ id: string }>(`SELECT id FROM portal_snapshots WHERE application_id = ?`, [sourceAppId]);

        let existingLineage: any[] = [];
        try {
          const parsed = JSON.parse(tgtApp?.merged_from || '[]');
          if (Array.isArray(parsed)) existingLineage = parsed;
        } catch { /* ignore */ }
        if (srcApp) {
          existingLineage.push({
            originalApp: srcApp,
            sourceIds: srcEvents.map((e) => e.source_id),
            emailIds: srcEmails.map((e) => e.id),
            snapshotIds: srcSnaps.map((s) => s.id),
            mergedAt: now,
            evidence: payload.reason || payload.evidence || '',
          });
        }

        await dbRun(`UPDATE timeline_events SET application_id = ? WHERE application_id = ?`, [targetAppId, sourceAppId]);
        await dbRun(`UPDATE email_messages SET application_id = ? WHERE application_id = ? AND user_id = ?`, [targetAppId, sourceAppId, userId]);
        await dbRun(`UPDATE portal_snapshots SET application_id = ? WHERE application_id = ?`, [targetAppId, sourceAppId]);
        await dbRun(`UPDATE applications SET merged_from = ?, updated_at = ? WHERE id = ? AND user_id = ?`, [JSON.stringify(existingLineage), now, targetAppId, userId]);
        await dbRun(`DELETE FROM applications WHERE id = ? AND user_id = ?`, [sourceAppId, userId]);
      });
      await replayApplicationFromTimeline(targetAppId, userId, { suppressNotifications: true });
      applicationId = targetAppId;
    }
  } else if (item.kind === 'portal_shape_changed') {
    // The whole held sync is one decision: confirm applies it (and makes it the page's new shape), ignore drops it
    if (action === 'confirm') {
      const held = (payload as any).syncPayload;
      if (!Array.isArray(held?.applications)) throw Object.assign(new Error('Held sync payload missing'), { statusCode: 400 });
      await syncExtensionApplications(userId, held, { trustShape: true });
    } else if (action !== 'ignore') {
      throw Object.assign(new Error('Confirm the new rows or ignore them'), { statusCode: 400 });
    }
  } else if (item.kind === 'resurrection' && action === 'confirm') {
    // 30 Confirming a resurrection explicitly authorizes leaving the terminal state as USER_CORRECTION
    const target = applicationId || item.suggested_application_id || payload.applicationId;
    const targetStatus = (isEventType(payload.event) && EVENT_TO_STATUS[payload.event]) || undefined;
    if (!target || !targetStatus) {
      throw Object.assign(new Error('Resurrection requires a target application and forward status'), { statusCode: 400 });
    }
    await applyEvidence(userId, {
      ...decided,
      source: 'user',
      event: 'USER_CORRECTION',
      status: targetStatus,
      applicationId: target,
      occurredAt: payload.occurredAt || now,
      reason: `Resurrection confirmed by you${payload.reason ? ` (${payload.reason})` : ''}`,
    });
    applicationId = target;
  } else if (action === 'confirm' || action === 'link' || action === 'create') {
    if (payload.event === 'STATUS_UNCLEAR' && action === 'confirm') {
      throw Object.assign(new Error('Pick a status (correct) or link it; there is nothing to confirm'), { statusCode: 400 });
    }
    const target = applicationId || (action === 'confirm' ? (item.suggested_application_id || payload.applicationId) : undefined);
    const r = await applyEvidence(userId, {
      ...decided,
      applicationId: action === 'create' ? undefined : target || undefined,
      forceNew: action === 'create',
      recordOnly: payload.event === 'STATUS_UNCLEAR',
    });
    applicationId = r.applicationId;
  } else if (action === 'correct') {
    const status = toStatus(String(opts.status || ''));
    const target = applicationId || item.suggested_application_id || payload.applicationId;
    if (!status || !target) throw Object.assign(new Error('A valid status and an application are required'), { statusCode: 400 });
    await applyEvidence(userId, { ...decided, applicationId: target, recordOnly: true, event: 'STATUS_UNCLEAR' });
    await applyEvidence(userId, { source: 'user', sourceId: `user:${now}:${item.id}`, event: 'USER_CORRECTION', status, applicationId: target, occurredAt: payload.occurredAt || now, reason: 'Set in review' });
    applicationId = target;
    await recordFeedback(userId, { source: item.source, sourceId: payload.sourceId, text, predicted: payload.event, actualStatus: status });
  } else if (action === 'not_job') {
    await recordFeedback(userId, { source: item.source, sourceId: payload.sourceId, text, predicted: payload.event, actualEvent: 'NOT_JOB_RELATED' });
  } else if (action !== 'ignore') {
    throw Object.assign(new Error('Unknown action'), { statusCode: 400 });
  }

  if (action === 'confirm' && isEventType(payload.event) && payload.event !== 'STATUS_UNCLEAR') {
    await recordFeedback(userId, { source: item.source, sourceId: payload.sourceId, text, predicted: payload.event, actualEvent: payload.event });
  }
  await dbRun(`UPDATE review_items SET status = 'resolved', resolution = ?, resolved_at = ? WHERE id = ?`, [action, now, item.id]);
  if (applicationId) await dbRun('UPDATE applications SET needs_review = FALSE WHERE id = ? AND user_id = ?', [applicationId, userId]);
  return { applicationId };
}

router.post('/:id/resolve', ah(async (req: Request, res: Response) => {
  const userId = uid(req);
  const item = await dbGet<any>(`SELECT * FROM review_items WHERE id = ? AND user_id = ? AND status = 'open'`, [req.params.id, userId]);
  if (!item) {
    res.status(404).json({ error: 'Review item not found or already resolved' });
    return;
  }
  try {
    const out = await resolveOneItem(userId, item, String(req.body?.action || ''), {
      applicationId: req.body?.applicationId ? String(req.body.applicationId) : undefined,
      status: req.body?.status ? String(req.body.status) : undefined,
    });
    res.json({ success: true, ...out });
  } catch (err: any) {
    if (err?.statusCode === 400) {
      res.status(400).json({ error: err.message });
      return;
    }
    throw err;
  }
}));

// 10.2 Bulk confirm / ignore / not_job for grouped review cards
router.post('/bulk', ah(async (req: Request, res: Response) => {
  const userId = uid(req);
  const ids: string[] = Array.isArray(req.body?.ids) ? req.body.ids.map(String).slice(0, 50) : [];
  const action = String(req.body?.action || '');
  if (!ids.length || !['confirm', 'ignore', 'not_job'].includes(action)) {
    res.status(400).json({ error: 'Expected non-empty ids[] and action in confirm|ignore|not_job' });
    return;
  }

  let resolved = 0;
  let skipped = 0;
  for (const id of ids) {
    const item = await dbGet<any>(`SELECT * FROM review_items WHERE id = ? AND user_id = ? AND status = 'open'`, [id, userId]);
    if (!item) { skipped++; continue; }
    try {
      await resolveOneItem(userId, item, action, {});
      resolved++;
    } catch {
      skipped++;
    }
  }
  res.json({ success: true, resolved, skipped });
}));

// 10.4 Undo resolution by deleting review-inserted events and replaying timeline_events
router.post('/:id/undo', ah(async (req: Request, res: Response) => {
  const userId = uid(req);
  const item = await dbGet<any>(`SELECT * FROM review_items WHERE id = ? AND user_id = ? AND status = 'resolved'`, [req.params.id, userId]);
  if (!item) {
    res.status(404).json({ error: 'Resolved review item not found' });
    return;
  }
  const payload = JSON.parse(item.payload_json) as Evidence;
  const reviewSourceId = `${payload.sourceId}#review`;
  const userFixSourceId = `user:${item.resolved_at || ''}:${item.id}`;

  const affectedApps = await dbAll<{ application_id: string }>(
    `SELECT DISTINCT t.application_id FROM timeline_events t
     JOIN applications a ON a.id = t.application_id
     WHERE a.user_id = ? AND (t.source_id LIKE ? OR t.source_id = ?)`,
    [userId, `${reviewSourceId}%`, userFixSourceId],
  );

  await dbTx(async () => {
    for (const row of affectedApps) {
      await dbRun(
        `DELETE FROM timeline_events WHERE application_id = ? AND (source_id LIKE ? OR source_id = ?)`,
        [row.application_id, `${reviewSourceId}%`, userFixSourceId],
      );
      await replayApplicationFromTimeline(row.application_id, userId);
    }
    await dbRun(
      `UPDATE review_items SET status = 'open', resolution = NULL, resolved_at = NULL WHERE id = ? AND user_id = ?`,
      [item.id, userId],
    );
  });

  res.json({ success: true, replayedApplications: affectedApps.length });
}));

export default router;
