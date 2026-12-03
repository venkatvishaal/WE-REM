import { Router, Request, Response } from 'express';
import { dbAll, dbGet, dbRun, dbTx } from '../db/database';
import { generateId } from '../utils/crypto';
import { ah, uid } from '../middleware/auth';
import { applyEvidence, recordFeedback, replayApplicationFromTimeline } from '../services/evidence.service';
import { toStatus } from '../domain/status';

const router = Router();

const days = (later: string, earlier = 'a.applied_at') =>
  `CASE WHEN ${later} IS NULL THEN NULL ELSE GREATEST(0, ${later}::timestamptz::date - ${earlier}::timestamptz::date) END`;

// Latest interview email per application; kept even if the application is later rejected
const APP_SELECT = `SELECT a.*,
  (SELECT occurred_at FROM timeline_events t WHERE t.application_id = a.id AND t.event_type = 'interview' ORDER BY occurred_at DESC LIMIT 1) AS interview_at,
  (SELECT COALESCE(description, title) FROM timeline_events t WHERE t.application_id = a.id AND t.event_type = 'interview' ORDER BY occurred_at DESC LIMIT 1) AS interview_note,
  (SELECT COUNT(*) FROM timeline_events t WHERE t.application_id = a.id AND t.event_type = 'interview') AS interview_count,
  (SELECT occurred_at FROM timeline_events t WHERE t.application_id = a.id AND t.event_type IN ('rejected', 'role_closed', 'position_filled', 'inactive', 'withdrawn') ORDER BY occurred_at DESC LIMIT 1) AS rejected_at,
  ${days('a.first_response_at')} AS days_to_first_response,
  ${days('a.last_response_at')} AS days_to_last_response,
  ${days('now()')} AS days_since_applied,
  (SELECT source FROM timeline_events t WHERE t.application_id = a.id AND t.occurred_at = a.last_response_at LIMIT 1) AS last_response_source
  FROM applications a`;

/** The application if it belongs to this user. */
const ownApp = (req: Request) =>
  dbGet<Record<string, any>>('SELECT * FROM applications WHERE id = ? AND user_id = ?', [req.params.id, uid(req)]);

// ── GET /api/applications ──────────────────────────────────────
router.get('/', ah(async (req: Request, res: Response) => {
  const { status, company, search, sort = 'last_activity_at', order = 'desc', page = '1', limit = '20' } = req.query as Record<string, string>;

  const pageNum = Math.max(1, parseInt(page) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit) || 20));
  const offset = (pageNum - 1) * limitNum;

  const conditions: string[] = ['a.user_id = ?'];
  const params: unknown[] = [uid(req)];

  if (status === 'interview' || status === 'interviewed') {
    conditions.push(`a.status IN ('interview', 'interviewed')`);
  } else if (status && status !== 'all') {
    conditions.push('a.status = ?');
    params.push(status);
  }
  if (company) {
    conditions.push('a.company_name ILIKE ?');
    params.push(`%${company}%`);
  }
  if (search) {
    conditions.push('(a.company_name ILIKE ? OR a.job_title ILIKE ? OR a.requisition_id ILIKE ?)');
    params.push(`%${search}%`, `%${search}%`, `%${search}%`);
  }

  const where = `WHERE ${conditions.join(' AND ')}`;
  const allowedSorts = ['last_activity_at', 'applied_at', 'company_name', 'job_title', 'status', 'interview_at', 'last_response_at'];
  const safeSort = allowedSorts.includes(sort) ? sort : 'last_activity_at';
  const safeOrder = order === 'asc' ? 'ASC NULLS FIRST' : 'DESC NULLS LAST';

  const total = (await dbGet<{ count: number }>(`SELECT COUNT(*) AS count FROM applications a ${where}`, params))?.count ?? 0;
  const applications = await dbAll(`${APP_SELECT} ${where} ORDER BY ${safeSort} ${safeOrder} LIMIT ? OFFSET ?`, [...params, limitNum, offset]);

  res.json({ data: applications, pagination: { total, page: pageNum, limit: limitNum, pages: Math.ceil(total / limitNum) } });
}));

// ── GET /api/applications/:id ──────────────────────────────────
router.get('/:id', ah(async (req: Request, res: Response) => {
  const app = await dbGet(`${APP_SELECT} WHERE a.id = ? AND a.user_id = ?`, [req.params.id, uid(req)]);
  if (!app) {
    res.status(404).json({ error: 'Application not found' });
    return;
  }
  res.json(app);
}));

// ── POST /api/applications ─────────────────────────────────────
router.post('/', ah(async (req: Request, res: Response) => {
  const { company_name, job_title, requisition_id, portal_url, portal_tenant, status = 'applied', location, job_type, salary_range, notes, applied_at } = req.body;

  if (!company_name || !job_title) {
    res.status(400).json({ error: 'company_name and job_title are required' });
    return;
  }

  const id = generateId();
  const now = new Date().toISOString();
  const appliedDate = applied_at ? new Date(applied_at).toISOString() : now;

  await dbRun(
    `INSERT INTO applications
      (id, user_id, company_name, job_title, requisition_id, portal_url, portal_tenant,
       status, location, job_type, salary_range, notes, applied_at, last_activity_at, created_at, updated_at,
       status_source, status_at, applied_at_source, applied_at_precision)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'user', ?, 'user', 'date')`,
    [id, uid(req), company_name, job_title, requisition_id || null, portal_url || null,
     portal_tenant || null, toStatus(String(status)) || 'applied', location || null, job_type || null,
     salary_range || null, notes || null, appliedDate, appliedDate, now, now, appliedDate],
  );

  await dbRun(
    // canonical_event + new_status make the starting status replayable (undo, unmerge, review undo all replay);
    // source 'manual' (not 'user') keeps undo-correction from ever removing the creation itself.
    `INSERT INTO timeline_events (id, application_id, event_type, source, title, occurred_at, canonical_event, new_status)
     VALUES (?, ?, 'applied', 'manual', 'Application Submitted', ?, 'USER_CORRECTION', ?)`,
    [generateId(), id, appliedDate, toStatus(String(status)) || 'applied'],
  );

  res.status(201).json(await dbGet('SELECT * FROM applications WHERE id = ? AND user_id = ?', [id, uid(req)]));
}));

// ── PATCH /api/applications/:id ────────────────────────────────
router.patch('/:id', ah(async (req: Request, res: Response) => {
  const existing = await ownApp(req);
  if (!existing) {
    res.status(404).json({ error: 'Application not found' });
    return;
  }

  // Status changes & sticky on_hold toggles go through the evidence pipeline as an audited user correction
  const isLegacyOnHold = req.body.status === 'on_hold';
  const newStatus = !isLegacyOnHold && req.body.status !== undefined ? toStatus(String(req.body.status)) : undefined;
  if (!isLegacyOnHold && req.body.status !== undefined && !newStatus) {
    res.status(400).json({ error: `Unknown status "${req.body.status}"` });
    return;
  }
  const onHoldToggle = req.body.on_hold_flag !== undefined ? Boolean(req.body.on_hold_flag) : (isLegacyOnHold ? true : undefined);
  const appliedAtOverride = typeof req.body.applied_at === 'string' && req.body.applied_at.trim() ? req.body.applied_at.trim() : undefined;

  const allowedFields = ['company_name', 'job_title', 'requisition_id', 'portal_url', 'portal_tenant', 'location', 'job_type', 'salary_range', 'notes'];
  const setClauses: string[] = [];
  const values: unknown[] = [];
  for (const field of allowedFields) {
    if (req.body[field] !== undefined) {
      setClauses.push(`${field} = ?`);
      values.push(req.body[field]);
    }
  }

  if (setClauses.length === 0 && !newStatus && onHoldToggle === undefined && !appliedAtOverride) {
    res.status(400).json({ error: 'No valid fields to update' });
    return;
  }

  const now = new Date().toISOString();
  if (setClauses.length) {
    setClauses.push('updated_at = ?');
    values.push(now, req.params.id, uid(req));
    await dbRun(`UPDATE applications SET ${setClauses.join(', ')} WHERE id = ? AND user_id = ?`, values);
  }

  if ((newStatus && newStatus !== existing.status) || onHoldToggle !== undefined || appliedAtOverride) {
    const targetStatus = newStatus || toStatus(existing.status) || 'applied';
    await applyEvidence(uid(req), {
      source: 'user',
      sourceId: `user:${now}`,
      event: 'USER_CORRECTION',
      status: targetStatus,
      appliedAt: appliedAtOverride,
      onHold: onHoldToggle,
      applicationId: existing.id,
      occurredAt: now,
      reason: newStatus && newStatus !== existing.status
        ? `Changed by you from ${existing.status} to ${newStatus}`
        : onHoldToggle !== undefined
          ? `On-hold flag ${onHoldToggle ? 'set' : 'cleared'} by you`
          : `Applied date updated by you`,
    });
    // An automatic status the user overrode becomes a lesson for that user's agent
    if (newStatus && newStatus !== existing.status && existing.status_source && existing.status_source !== 'user') {
      const last = await dbGet<{ description: string | null; evidence_excerpt: string | null; canonical_event: string | null }>(
        `SELECT description, evidence_excerpt, canonical_event FROM timeline_events WHERE application_id = ? AND source = ? ORDER BY occurred_at DESC LIMIT 1`,
        [existing.id, existing.status_source],
      );
      if (last) {
        await recordFeedback(uid(req), {
          source: existing.status_source, sourceId: `user:${now}`, text: [last.description, last.evidence_excerpt].filter(Boolean).join(' — ') || existing.company_name,
          predicted: last.canonical_event || existing.status, actualStatus: newStatus,
        });
      }
    }
  }

  res.json(await dbGet(`${APP_SELECT} WHERE a.id = ? AND a.user_id = ?`, [req.params.id, uid(req)]));
}));

// ── DELETE /api/applications/:id ───────────────────────────────
// ── POST /api/applications/:id/undo-correction ─────────────────
// A manual edit always wins and terminal statuses lock, so a misclick would otherwise be permanent.
// Remove the latest manual correction (and the agent lesson it recorded), then re-derive from the timeline.
router.post('/:id/undo-correction', ah(async (req: Request, res: Response) => {
  const userId = uid(req);
  const own = await dbGet<{ id: string }>('SELECT id FROM applications WHERE id = ? AND user_id = ?', [req.params.id, userId]);
  if (!own) {
    res.status(404).json({ error: 'Application not found' });
    return;
  }
  const last = await dbGet<{ id: string; source_id: string }>(
    `SELECT id, source_id FROM timeline_events
     WHERE application_id = ? AND source = 'user' AND canonical_event = 'USER_CORRECTION' AND source_id LIKE 'user:%'
     ORDER BY occurred_at DESC, created_at DESC LIMIT 1`,
    [own.id],
  );
  if (!last) {
    res.status(404).json({ error: 'No manual change to undo' });
    return;
  }
  await dbTx(async () => {
    await dbRun('DELETE FROM timeline_events WHERE id = ?', [last.id]);
    await dbRun('DELETE FROM classification_feedback WHERE user_id = ? AND source_id = ?', [userId, last.source_id]);
    await replayApplicationFromTimeline(own.id, userId, { suppressNotifications: true });
  });
  res.json(await dbGet(`${APP_SELECT} WHERE a.id = ? AND a.user_id = ?`, [own.id, userId]));
}));

router.delete('/:id', ah(async (req: Request, res: Response) => {
  if (!(await ownApp(req))) {
    res.status(404).json({ error: 'Application not found' });
    return;
  }
  await dbRun('DELETE FROM applications WHERE id = ? AND user_id = ?', [req.params.id, uid(req)]);
  res.json({ success: true });
}));

// ── POST /api/applications/:id/unmerge — Re-split merged cross-source apps (§28) ──
router.post('/:id/unmerge', ah(async (req: Request, res: Response) => {
  const userId = uid(req);
  const target = await ownApp(req);
  if (!target) {
    res.status(404).json({ error: 'Application not found' });
    return;
  }

  let lineages: any[] = [];
  try {
    const parsed = JSON.parse(target.merged_from || '[]');
    if (Array.isArray(parsed)) lineages = parsed;
  } catch { /* ignore */ }

  if (!lineages.length) {
    res.status(400).json({ error: 'This application has no merged history to split' });
    return;
  }

  const { dbTx } = await import('../db/database');
  const { replayApplicationFromTimeline } = await import('../services/evidence.service');

  const lastMerge = lineages[lineages.length - 1];
  const remainingLineages = lineages.slice(0, -1);
  const orig = lastMerge.originalApp;
  const sourceIds: string[] = Array.isArray(lastMerge.sourceIds) ? lastMerge.sourceIds : [];
  const emailIds: string[] = Array.isArray(lastMerge.emailIds) ? lastMerge.emailIds : [];
  const snapshotIds: string[] = Array.isArray(lastMerge.snapshotIds) ? lastMerge.snapshotIds : [];
  const now = new Date().toISOString();

  await dbTx(async () => {
    await dbRun(
      `INSERT INTO applications
        (id, user_id, company_name, job_title, requisition_id, portal_url, portal_tenant,
         status, portal_verification_mode, location, job_type, salary_range, notes,
         applied_at, applied_at_source, applied_at_precision, last_activity_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
      [
        orig.id, userId, orig.company_name, orig.job_title, orig.requisition_id || null,
        orig.portal_url || null, orig.portal_tenant || null, orig.status || 'applied',
        orig.portal_verification_mode || 'email_only', orig.location || null, orig.job_type || null,
        orig.salary_range || null, orig.notes || null, orig.applied_at || now,
        orig.applied_at_source || 'unknown', orig.applied_at_precision || 'unknown',
        orig.last_activity_at || now, orig.created_at || now, now,
      ],
    );

    if (sourceIds.length) {
      const ph = sourceIds.map(() => '?').join(', ');
      await dbRun(
        `UPDATE timeline_events SET application_id = ? WHERE application_id = ? AND source_id IN (${ph})`,
        [orig.id, target.id, ...sourceIds],
      );
    }
    if (emailIds.length) {
      const ph = emailIds.map(() => '?').join(', ');
      await dbRun(
        `UPDATE email_messages SET application_id = ? WHERE user_id = ? AND application_id = ? AND id IN (${ph})`,
        [orig.id, userId, target.id, ...emailIds],
      );
    }
    if (snapshotIds.length) {
      const ph = snapshotIds.map(() => '?').join(', ');
      await dbRun(
        `UPDATE portal_snapshots SET application_id = ? WHERE application_id = ? AND id IN (${ph})`,
        [orig.id, target.id, ...snapshotIds],
      );
    }

    await dbRun(
      `UPDATE applications SET merged_from = ?, updated_at = ? WHERE id = ? AND user_id = ?`,
      [remainingLineages.length ? JSON.stringify(remainingLineages) : null, now, target.id, userId],
    );

    await replayApplicationFromTimeline(target.id, userId, { suppressNotifications: true });
    await replayApplicationFromTimeline(orig.id, userId, { suppressNotifications: true });
  });

  res.json({ success: true, restoredApplicationId: orig.id, targetApplicationId: target.id });
}));

// ── GET /api/applications/:id/timeline ────────────────────────
router.get('/:id/timeline', ah(async (req: Request, res: Response) => {
  const events = await dbAll(
    `SELECT t.* FROM timeline_events t JOIN applications a ON a.id = t.application_id
     WHERE t.application_id = ? AND a.user_id = ? ORDER BY t.occurred_at ASC`,
    [req.params.id, uid(req)],
  );
  res.json(events);
}));

// ── POST /api/applications/:id/notes ──────────────────────────
router.post('/:id/notes', ah(async (req: Request, res: Response) => {
  const { content } = req.body;
  if (!content) {
    res.status(400).json({ error: 'content is required' });
    return;
  }
  if (!(await ownApp(req))) {
    res.status(404).json({ error: 'Application not found' });
    return;
  }

  const now = new Date().toISOString();
  const eventId = generateId();
  await dbRun(
    `INSERT INTO timeline_events (id, application_id, event_type, source, title, description, occurred_at)
     VALUES (?, ?, 'note', 'manual', 'Note Added', ?, ?)`,
    [eventId, req.params.id, content, now],
  );
  await dbRun(`UPDATE applications SET last_activity_at = ?, updated_at = ? WHERE id = ? AND user_id = ?`, [now, now, req.params.id, uid(req)]);

  res.status(201).json(await dbGet('SELECT * FROM timeline_events WHERE id = ?', [eventId]));
}));

export default router;
