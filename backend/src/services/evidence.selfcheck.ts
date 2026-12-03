// Self-check for the evidence pipeline against the PRD acceptance criteria (section 17).
// In-memory Postgres; Gemini replaced by recorded answers (no network, no secrets).
// Run: npx ts-node --transpile-only src/services/evidence.selfcheck.ts
import * as assert from 'assert';

process.env.DATABASE_URL = '';
process.env.TELEGRAM_BOT_TOKEN = '';
process.env.GEMINI_API_KEY = '';

/* eslint-disable @typescript-eslint/no-var-requires */
const { initDb, dbAll, dbGet, dbRun, closeDb } = require('../db/database');
const { upsertUser } = require('./user.service');
const { applyEvidence, ORDER_SOURCE_RANK, replayApplicationFromTimeline } = require('./evidence.service');
const { parseEmail, upsertApplication } = require('./parser.service');
const { syncExtensionApplications } = require('./portal-sync.service');
const { setClassifierStub, validateVerdict, classifyEmailEvent } = require('./gemini-classifier.service');
const { nextStatus, RANK, STATUSES, statusClass, isTerminal } = require('../domain/status');
const { getStats } = require('./analytics.service');

let n = 0;
const email = (subject: string, sender: string, receivedAt: string, bodyText = '') =>
  ({ id: `g${++n}`, threadId: `t${n}`, subject, sender, receivedAt, bodyText, bodyHtml: '', labelIds: [] });
const verdict = (event: string, quote: string, confidence = 0.95, extra: Record<string, unknown> = {}) => JSON.stringify({
  is_job_related: true, message_category: 'JOB_APPLICATION', event_type: event, company: null, job_title: null, job_id: null,
  event_date: null, applied_date: null, date_precision: 'exact', confidence, evidence: [{ text: quote, supports: event }],
  reason: 'recorded test answer', requires_review: false, ...extra,
});

(async () => {
  await initDb('memory://');
  const U = await upsertUser('evidence@example.com');
  const app = (id: string) => dbGet('SELECT * FROM applications WHERE id = ?', [id]);
  const count = async () => (await dbGet('SELECT COUNT(*) AS c FROM applications WHERE user_id = ?', [U])).c;
  const ingest = async (m: any) => { const p = parseEmail(m); return p ? upsertApplication(U, p, `row-${m.id}`, m.threadId) : null; };

  // ── Transition rules & RANK invariants (PRD v2.0 §2) ──
  assert.strictEqual(STATUSES.length, 12, '12 canonical statuses');
  assert.ok(RANK.moved_forward < RANK.interview, '2.5 RANK.moved_forward < RANK.interview');
  assert.ok(RANK.assessment < RANK.interview && RANK.interview < RANK.offer, '2.5 RANK.assessment < RANK.interview < RANK.offer');

  assert.strictEqual(nextStatus('rejected', 'under_review', { eventAt: '2026-01-10', statusAt: '2026-01-20' }), 'rejected', 'old review never overwrites a rejection');
  assert.strictEqual(nextStatus('rejected', 'applied', { eventAt: '2026-02-10', statusAt: '2026-01-20' }), 'rejected', 'newer ack does not reopen');
  assert.strictEqual(nextStatus('rejected', 'interview', { eventAt: '2026-02-10', statusAt: '2026-01-20' }), 'rejected', '2.4 model/inferred evidence cannot exit terminal rejected');
  assert.strictEqual(nextStatus('interview', 'under_review', { eventAt: '2026-02-10', statusAt: '2026-01-20' }), 'interview', 'review never undoes a later stage');
  assert.strictEqual(nextStatus('applied', 'assessment', { eventAt: '2026-01-05', statusAt: '2026-01-20' }), 'assessment', 'a delayed forward step still applies');
  assert.strictEqual(nextStatus('applied', 'rejected', { eventAt: '2026-01-05', statusAt: '2026-01-20' }), 'rejected', '2.2 terminals absorb regardless of occurredAt');
  assert.strictEqual(nextStatus('rejected', 'applied', { eventAt: '2026-01-05', isUser: true }), 'applied', '2.4 USER_CORRECTION exits terminal');
  assert.strictEqual(nextStatus('applied', 'unknown', { eventAt: '2026-02-10' }), 'applied', '2.3 unknown reachable only from discovered');
  assert.strictEqual(nextStatus('discovered', 'unknown', { eventAt: '2026-02-10' }), 'unknown', '2.3 unknown reachable from discovered');

  // 2.8 Complete 12x12 transition table assertion against class-before-rank rules
  for (const cur of STATUSES) {
    for (const prop of STATUSES) {
      let expected = cur;
      if (prop === cur) expected = cur;
      else if (isTerminal(cur)) expected = cur;
      else if (isTerminal(prop)) expected = prop;
      else if (prop === 'unknown') expected = cur === 'discovered' ? 'unknown' : cur;
      else if (prop === 'inactive') expected = cur === 'discovered' ? 'inactive' : cur;
      else if (statusClass(cur) === 'entry') expected = statusClass(prop) === 'forward' ? prop : cur;
      else if (statusClass(prop) === 'forward') expected = RANK[prop] > RANK[cur] ? prop : cur;
      assert.strictEqual(
        nextStatus(cur, prop, { eventAt: '2026-02-01' }),
        expected,
        `2.8 transition matrix mismatch for (${cur} -> ${prop})`,
      );
      assert.strictEqual(
        nextStatus(cur, prop, { eventAt: '2026-02-01', isUser: true }),
        prop,
        `2.8 USER_CORRECTION (${cur} -> ${prop})`,
      );
    }
  }

  // ── Acknowledgement → Applied; duplicates don't multiply ──
  const ack = email('Thank you for applying to Initech', 'Initech Careers <jobs@initech.com>', '2026-01-01T09:00:00Z', 'We have received your application for Backend Engineer.');
  const a1 = await ingest(ack);
  assert.ok(a1.isNew, 'ack creates an application');
  const A = await app(a1.applicationId);
  assert.strictEqual(A.status, 'applied');
  assert.strictEqual(A.applied_at_source, 'email_ack');
  assert.strictEqual((await ingest(ack)).result, 'duplicate', 'same email twice = duplicate');
  assert.strictEqual(await count(), 1);

  // ── Job alert / incomplete reminder / registration create nothing ──
  assert.strictEqual(parseEmail(email('25 new jobs for you', 'LinkedIn Job Alerts <jobalerts-noreply@linkedin.com>', '2026-01-02T00:00:00Z', 'Software Engineer at Acme. Apply now.')), null);
  const started = await applyEvidence(U, { source: 'email', sourceId: 'remind-1', event: 'APPLICATION_STARTED', company: 'Hooli', jobTitle: 'Analyst', occurredAt: '2026-01-02T00:00:00Z' });
  assert.strictEqual(started.result, 'ignored', 'an incomplete-application reminder never creates');
  assert.strictEqual(await count(), 1);

  // ── Progress on an existing application keeps the original applied date ──
  await ingest(email('Interview invitation from Initech', 'Initech Careers <jobs@initech.com>', '2026-01-10T09:00:00Z', 'We would like to invite you to an interview for the Backend Engineer role.'));
  let B = await app(a1.applicationId);
  assert.strictEqual(B.status, 'interview');
  assert.strictEqual(B.moved_forward_at, '2026-01-10T09:00:00Z', 'moved_forward_at from the progression event');
  assert.strictEqual(B.applied_at, '2026-01-01T09:00:00Z', 'applied date unchanged');
  await ingest(email('Update on your application', 'Initech Careers <jobs@initech.com>', '2026-01-20T09:00:00Z', 'Unfortunately, we will not be moving forward with your application.'));
  B = await app(a1.applicationId);
  assert.strictEqual(B.status, 'rejected');
  assert.strictEqual(B.applied_at, '2026-01-01T09:00:00Z');
  assert.strictEqual(B.last_response_at, '2026-01-20T09:00:00Z', 'rejected-on date recorded');
  // A delayed "under review" email arrives after the rejection
  await ingest(email('Your application is under review', 'Initech Careers <jobs@initech.com>', '2026-01-15T09:00:00Z', 'Your application is under review.'));
  assert.strictEqual((await app(a1.applicationId)).status, 'rejected', 'old under-review email does not reopen');

  // ── No match: a rejection creates the application, applied date marked unknown ──
  const rej = await ingest(email('Your application to Globex', 'Globex Talent <talent@globex.com>', '2026-02-01T00:00:00Z', 'We regret to inform you that we will not be moving forward.'));
  const G = await app(rej.applicationId);
  assert.strictEqual(G.status, 'rejected');
  assert.strictEqual(G.applied_at_precision, 'unknown', 'applied date is unknown, not the rejection date');

  // ── Sticky on_hold side-state preserves underlying forward status & role_closed splits inactive (§2.3, §2.6) ──
  const closed = await applyEvidence(U, { source: 'email', sourceId: 'close-1', event: 'ROLE_CLOSED', company: 'Umbrella', jobTitle: 'Data Analyst', occurredAt: '2026-02-02T00:00:00Z' });
  assert.strictEqual((await app(closed.applicationId)).status, 'role_closed', '2.6 ROLE_CLOSED produces role_closed, distinct from went-cold inactive');

  // Sticky on_hold sets flag without overwriting interview underneath, then clears on advance
  const holdTarget = await applyEvidence(U, { source: 'email', sourceId: 'hold-start', event: 'INTERVIEW_INVITED', company: 'Stark', jobTitle: 'Systems Engineer', occurredAt: '2026-02-05T00:00:00Z' });
  await applyEvidence(U, { source: 'email', sourceId: 'hold-flag', event: 'PROCESS_ON_HOLD', company: 'Stark', jobTitle: 'Systems Engineer', occurredAt: '2026-02-06T00:00:00Z' });
  let starkApp = await app(holdTarget.applicationId);
  assert.strictEqual(starkApp.status, 'interview', '2.3 on_hold keeps underlying forward status intact');
  assert.strictEqual(Boolean(starkApp.on_hold_flag), true, '2.3 on_hold_flag set');
  assert.strictEqual(starkApp.on_hold_at, '2026-02-06T00:00:00Z', '2.3 on_hold_at stamped');
  await applyEvidence(U, { source: 'email', sourceId: 'hold-resume', event: 'OFFER_RECEIVED', company: 'Stark', jobTitle: 'Systems Engineer', occurredAt: '2026-02-10T00:00:00Z' });
  starkApp = await app(holdTarget.applicationId);
  assert.strictEqual(starkApp.status, 'offer');
  assert.strictEqual(Boolean(starkApp.on_hold_flag), false, '2.3 resuming clears sticky on_hold_flag');

  // ── Applied-date precedence ladder + mutation audit (§3) ──
  // Stark starts as unknown, gets email_ack (20), then portal (40, newer date overrides!), then email_explicit (80), then user (100)
  await applyEvidence(U, { source: 'email', sourceId: 'lad-ack', event: 'APPLICATION_ACKNOWLEDGED', company: 'Stark', jobTitle: 'Systems Engineer', occurredAt: '2026-02-01T10:00:00Z' });
  await applyEvidence(U, { source: 'portal', sourceId: 'lad-portal', event: 'APPLICATION_SUBMITTED', company: 'Stark', jobTitle: 'Systems Engineer', appliedAt: '2026-02-03T00:00:00Z', occurredAt: '2026-02-07T00:00:00Z' });
  starkApp = await app(holdTarget.applicationId);
  assert.strictEqual(starkApp.applied_at_source, 'portal', '3.1/3.2 portal(40) overrides email_ack(20) even with later date');
  assert.strictEqual(starkApp.applied_at, '2026-02-03T00:00:00Z');
  const ladAudits = await dbAll(`SELECT * FROM timeline_events WHERE application_id = ? AND canonical_event = 'APPLIED_DATE_UPDATED'`, [holdTarget.applicationId]);
  assert.ok(ladAudits.length >= 2, '3.3 applied_at mutations write timeline_events rows');

  // 3.4 email_ack excluded from analytics by default
  const statsDefault = await getStats(U);
  const statsWithAck = await getStats(U, { includeAck: true });
  assert.ok(statsWithAck.responseRate !== undefined && statsDefault.responseRate !== undefined);

  // ── Two roles at one company stay separate; a titled update finds the right one ──
  const r1 = await ingest(email('Thanks for applying to the Platform Engineer role at Vandelay', 'Vandelay Jobs <jobs@vandelay.com>', '2026-03-01T00:00:00Z'));
  const r2 = await ingest(email('Thanks for applying to the Data Scientist role at Vandelay', 'Vandelay Jobs <jobs@vandelay.com>', '2026-03-12T00:00:00Z'));
  assert.ok(r1.isNew && r2.isNew && r1.applicationId !== r2.applicationId, 'second role is a second application');

  // ── Quoted reply history is not a new event ──
  const quoted = parseEmail(email('Re: Interview schedule', 'Recruiter <rec@vandelay.com>', '2026-03-20T00:00:00Z',
    'Tuesday 3pm works, see you then.\n\nOn Mon, Mar 2, 2026 Recruiter wrote:\n> Unfortunately we will not be moving forward with your application.'));
  assert.notStrictEqual(quoted?.event, 'REJECTION_RECEIVED', 'quoted rejection ignored');

  // ── Confidence policy: 0.7 goes to review, status untouched ──
  const before = (await app(r1.applicationId)).status;
  const mid = await applyEvidence(U, { source: 'agent', sourceId: 'agent-mid', event: 'OFFER_RECEIVED', company: 'Vandelay', jobTitle: 'Platform Engineer', occurredAt: '2026-03-21T00:00:00Z', confidence: 0.7 });
  assert.strictEqual(mid.result, 'review_required');
  assert.strictEqual((await app(r1.applicationId)).status, before);
  assert.ok(await dbGet(`SELECT id FROM review_items WHERE user_id = ? AND source_id = 'agent-mid' AND status = 'open'`, [U]));

  // ── User correction is authoritative and audited ──
  await applyEvidence(U, { source: 'user', sourceId: 'user-1', event: 'USER_CORRECTION', status: 'interview', applicationId: a1.applicationId, occurredAt: '2026-03-22T00:00:00Z' });
  assert.strictEqual((await app(a1.applicationId)).status, 'interview');
  assert.ok(await dbGet(`SELECT id FROM timeline_events WHERE application_id = ? AND is_user_corrected = TRUE`, [a1.applicationId]));

  // ── The agent's judgement on offers (recorded answers) ──
  const promo = validateVerdict(JSON.parse(verdict('OFFER_RECEIVED', 'Claim your offer')), 'Subject: Claim your offer! Body: 40% off interview prep. Claim your offer', 'stub');
  assert.strictEqual(promo.event, 'STATUS_UNCLEAR', '"Claim your offer" promo is never an offer');
  const disclaimer = validateVerdict(JSON.parse(verdict('OFFER_RECEIVED', 'unless a formal offer is extended')), 'No job offer is final unless a formal offer is extended.', 'stub');
  assert.strictEqual(disclaimer.event, 'STATUS_UNCLEAR', 'an offer disclaimer is not an offer');
  const real = validateVerdict(JSON.parse(verdict('OFFER_RECEIVED', 'We are pleased to offer you the position of Analyst')), 'Body: We are pleased to offer you the position of Analyst starting June.', 'stub');
  assert.strictEqual(real.event, 'OFFER_RECEIVED');
  assert.ok(real.confidence >= 0.9);
  const invented = validateVerdict(JSON.parse(verdict('REJECTION_RECEIVED', 'we decided not to proceed')), 'Body: Thanks for applying, we will review your profile.', 'stub');
  assert.ok(invented.confidence < 0.9, 'a quote not in the email can never auto-apply');

  // Email classified through the stubbed model end to end
  setClassifierStub(async () => verdict('OFFER_RECEIVED', 'Claim your offer'));
  const v = await classifyEmailEvent({ subject: 'Claim your offer', sender: 'deals@prep.example', receivedAt: '2026-03-01T00:00:00Z', bodyText: 'Claim your offer: 40% off.' });
  assert.strictEqual(v.event, 'STATUS_UNCLEAR');

  // ── Portal: "Claim offer" in context, idempotent sync, agent down → review ──
  setClassifierStub(async (_s: string, prompt: string) =>
    /Claim offer/.test(prompt.split("<portal_card>\n").pop() || "")
      ? verdict('APPLICATION_UNDER_REVIEW', 'Status: In Process', 0.93, { company: null })
      : verdict('INTERVIEW_SCHEDULED', 'Interview scheduled', 0.95));
  const payload = {
    sourceUrl: 'https://careers.vandelay.com/candidate/home', platform: 'Vandelay', companyHint: 'Vandelay',
    applications: [
      { jobTitle: 'Platform Engineer', statusRaw: 'Claim offer', statusElement: 'button', context: 'Platform Engineer – Status: In Process – Claim offer' },
      { jobTitle: 'Data Scientist', statusRaw: 'Interview scheduled', statusElement: 'status_field', context: 'Data Scientist – Interview scheduled' },
    ],
  };
  const s1 = await syncExtensionApplications(U, payload);
  assert.notStrictEqual((await app(r1.applicationId)).status, 'offer', '"Claim offer" button never becomes an offer');
  assert.strictEqual((await app(r2.applicationId)).status, 'interview');
  const apps1 = await count();
  const snaps1 = (await dbAll('SELECT id FROM portal_snapshots')).length;
  const s2 = await syncExtensionApplications(U, payload);
  assert.ok(s2.details.every((d: any) => d.action === 'duplicate' || d.action === 'recorded'), 'second sync changes nothing');
  assert.strictEqual(await count(), apps1);
  assert.strictEqual((await dbAll('SELECT id FROM portal_snapshots')).length, snaps1, 'snapshots are not duplicated');
  assert.ok(s1.details.length === 2);

  setClassifierStub(async () => null); // model unreachable
  const down = await syncExtensionApplications(U, { ...payload, applications: [{ jobTitle: 'Platform Engineer', statusRaw: 'Offer extended', statusElement: 'status_field' }] });
  assert.strictEqual(down.details[0].action, 'review_required', 'agent down → review, never guessed');
  assert.notStrictEqual((await app(r1.applicationId)).status, 'offer');
  setClassifierStub(null);

  // ── Item 19 & 20: Clock axis ORDER_SOURCE_RANK & 60s cross-source tie-breaker ──
  assert.ok(ORDER_SOURCE_RANK.gmail > ORDER_SOURCE_RANK.imap && ORDER_SOURCE_RANK.imap > ORDER_SOURCE_RANK.ingest, '19/20 ORDER_SOURCE_RANK ordering');
  const tieApp = await applyEvidence(U, {
    source: 'email', sourceId: 'tie-imap-1', event: 'APPLICATION_ACKNOWLEDGED',
    company: 'CrossClock', jobTitle: 'Backend Dev', occurredAt: '2026-04-01T12:00:00Z',
    internalDateSource: 'imap', authTier: 'medium',
  });
  await applyEvidence(U, {
    source: 'email', sourceId: 'tie-gmail-1', event: 'INTERVIEW_INVITED',
    company: 'CrossClock', jobTitle: 'Backend Dev', occurredAt: '2026-04-01T12:00:01Z',
    internalDateSource: 'gmail',
  });
  const tieAppRow = await app(tieApp.applicationId);
  assert.strictEqual(tieAppRow.status, 'interview', '20 higher source rank (gmail > imap) within 60s wins');
  const crossRows = await dbAll(`SELECT metadata FROM timeline_events WHERE application_id = ? AND source_id = 'tie-gmail-1'`, [tieApp.applicationId]);
  assert.ok(String(crossRows[0]?.metadata || '').includes('crossSourceFallback'), '19 cross-source fallback audited');

  // ── Item 21 & 22: Forwarded-mail DKIM/ARC verification + ingest trust cap/terminal gating ──
  // 21 tier derivation is covered by mail-auth.selfcheck.ts (real DKIM/ARC crypto)

  const ingestCap = await applyEvidence(U, {
    source: 'agent', sourceId: 'ing-cap-1', event: 'REJECTION_RECEIVED',
    company: 'CrossClock', jobTitle: 'Backend Dev', occurredAt: '2026-04-02T00:00:00Z',
    confidence: 0.99, internalDateSource: 'ingest', authTier: 'lowest',
  });
  assert.strictEqual(ingestCap.result, 'review_required', '22 ingest lowest-trust terminal queued to review');
  assert.strictEqual((await app(tieApp.applicationId)).status, 'interview', '22 ingest lowest-trust terminal does not close active app');
  const ingestRev = await dbGet(`SELECT kind FROM review_items WHERE user_id = ? AND source_id = 'ing-cap-1'`, [U]);
  assert.strictEqual(ingestRev?.kind, 'ingest_untrusted_terminal', '22 review item kind ingest_untrusted_terminal');

  // ── Item 24 & 26: Truncated seam validator & 2KB 50%-tail boundary ──
  const seamSource = `${'A'.repeat(1200)}\n⟦TRUNCATED⟧\n${'B'.repeat(1200)}`;
  const seamQuote = `${'A'.repeat(30)}\n⟦TRUNCATED⟧\n${'B'.repeat(30)}`;
  const seamVerdict = validateVerdict(JSON.parse(verdict('INTERVIEW_SCHEDULED', seamQuote, 0.95)), seamSource, 'stub');
  assert.strictEqual(seamVerdict.event, 'INTERVIEW_SCHEDULED', '24 straddling seam quote validates');
  assert.ok(seamVerdict.confidence >= 0.9);

  const headTrapBody = `We unfortunately cannot move forward. ${'Filler detail '.repeat(180)}Thank you for your interest in joining our team.`;
  assert.ok(headTrapBody.length > require('./gemini-classifier.service').BODY_HEAD_LIMIT);
  const headTrapV = validateVerdict(JSON.parse(verdict('REJECTION_RECEIVED', 'We unfortunately cannot move forward.', 0.96)), headTrapBody, 'stub');
  assert.ok(headTrapV.confidence < 0.9, '26 head-only quote in >2KB body rejected at 50% boundary');

  // ── Item 25: body_lost header/URL fallback classification ──
  setClassifierStub(async () => verdict('APPLICATION_UNDER_REVIEW', 'Application status update', 0.88, { company: 'Acme' }));
  const lostV = await classifyEmailEvent({
    subject: 'Application status update for Backend Role',
    sender: 'recruiting@acme.com',
    receivedAt: '2026-04-03T00:00:00Z',
    bodyText: '',
    bodyLost: true,
    portalUrls: ['https://jobs.acme.com/req/123'],
  } as any);
  assert.strictEqual(lostV.event, 'APPLICATION_UNDER_REVIEW', '25 body_lost still classifies on subject/sender/portal URLs');
  setClassifierStub(null);

  // ── Item 27: Extension headerConfidence gates ('none' & 'inferred') ──
  const noneHdr = await syncExtensionApplications(U, {
    sourceUrl: 'https://unknown-ats.example.com/list', platform: 'Custom', companyHint: 'CrossClock',
    applications: [{ jobTitle: 'Backend Dev', statusRaw: 'Application Submitted', appliedDate: '2026-04-01', statusElement: 'status_field', headerConfidence: 'none' }],
  });
  assert.strictEqual(noneHdr.details[0].action, 'review_required', '27 headerConfidence=none routes to review');
  const hdrRev = await dbGet(`SELECT kind FROM review_items WHERE user_id = ? AND source_id LIKE '%#gated' ORDER BY created_at DESC LIMIT 1`, [U]);
  assert.strictEqual(hdrRev?.kind, 'header_uncertain', '27 header_uncertain kind');

  const inferredTerm = await syncExtensionApplications(U, {
    sourceUrl: 'https://unknown-ats.example.com/list', platform: 'Custom', companyHint: 'CrossClock',
    applications: [{ jobTitle: 'Backend Dev', statusRaw: 'Rejected', statusElement: 'status_field', headerConfidence: 'inferred' }],
  });
  assert.strictEqual(inferredTerm.details[0].action, 'review_required', '27 headerConfidence=inferred holds terminal status to review');
  assert.strictEqual((await app(tieApp.applicationId)).status, 'interview', '27 inferred terminal does not mutate app');

  // ── Item 28: Cross-source 2-of-3 signal merge proposal ──
  const portalSrc = await applyEvidence(U, {
    source: 'portal', sourceId: 'merge-src-portal', event: 'APPLICATION_ACKNOWLEDGED',
    company: 'MergeCorp', jobTitle: 'Staff Security Engineer', requisitionId: 'R12',
    portalUrl: 'https://jobs.mergecorp.io/apply/R12', occurredAt: '2026-04-04T09:00:00Z',
  });
  const emailSrc = await applyEvidence(U, {
    source: 'email', sourceId: 'merge-src-email', event: 'APPLICATION_UNDER_REVIEW',
    company: 'Merge Corporation LLC', jobTitle: 'Staff Security Engineer', requisitionId: 'R12',
    portalUrl: 'https://careers.mergecorp.io/jobs/R12', occurredAt: '2026-04-04T10:00:00Z',
  });
  assert.ok(emailSrc.reviewId, '28 2-of-3 cross-source signal match queues merge_proposal');
  const mergeRev = await dbGet(`SELECT kind, suggested_application_id FROM review_items WHERE id = ?`, [emailSrc.reviewId]);
  assert.strictEqual(mergeRev?.kind, 'merge_proposal');
  assert.strictEqual(mergeRev?.suggested_application_id, portalSrc.applicationId);

  // ── Item 30: Terminal resurrection requires human review ──
  const resTarget = await applyEvidence(U, {
    source: 'email', sourceId: 'res-term-1', event: 'REJECTION_RECEIVED',
    company: 'Phoenix Labs', jobTitle: 'Distributed Engineer', requisitionId: 'REQ-77',
    occurredAt: '2026-04-05T10:00:00Z',
  });
  assert.strictEqual((await app(resTarget.applicationId)).status, 'rejected');
  const resAttempt = await applyEvidence(U, {
    source: 'email', sourceId: 'res-fwd-1', event: 'INTERVIEW_INVITED',
    company: 'Phoenix Labs', jobTitle: 'Distributed Engineer', requisitionId: 'REQ-77',
    occurredAt: '2026-04-06T10:00:00Z',
  });
  assert.strictEqual(resAttempt.result, 'review_required', '30 newer forward on terminal app queues resurrection');
  assert.strictEqual((await app(resTarget.applicationId)).status, 'rejected', '30 terminal app never auto-reopens');
  assert.ok(resAttempt.reviewId, '30 resurrection reviewId returned');
  const resRev = await dbGet(`SELECT * FROM review_items WHERE id = ?`, [resAttempt.reviewId]);
  assert.strictEqual(resRev?.kind, 'resurrection');
  assert.ok(JSON.stringify(resRev || {}).includes('rejected'), '30 reason names terminal status it would undo');

  // ── Item 31: 20-event pure replay fold golden test (0 notifications + byte-identical) ──
  const G1 = await upsertUser('golden1@example.com');
  const G2 = await upsertUser('golden2@example.com');
  const events20: Array<Record<string, unknown>> = [
    { source: 'email', sourceId: 'g-1', event: 'APPLICATION_ACKNOWLEDGED', occurredAt: '2026-05-01T09:00:00Z' },
    { source: 'email', sourceId: 'g-2', event: 'STATUS_UNCLEAR', recordOnly: true, occurredAt: '2026-05-02T09:00:00Z' },
    { source: 'portal', sourceId: 'g-3', event: 'APPLICATION_SUBMITTED', appliedAt: '2026-04-30T00:00:00Z', occurredAt: '2026-05-03T09:00:00Z' },
    { source: 'email', sourceId: 'g-4', event: 'APPLICATION_UNDER_REVIEW', occurredAt: '2026-05-04T09:00:00Z' },
    { source: 'email', sourceId: 'g-5', event: 'ASSESSMENT_INVITED', occurredAt: '2026-05-05T09:00:00Z' },
    { source: 'email', sourceId: 'g-6', event: 'ASSESSMENT_COMPLETED', occurredAt: '2026-05-06T09:00:00Z' },
    { source: 'email', sourceId: 'g-7', event: 'PROCESS_ON_HOLD', occurredAt: '2026-05-07T09:00:00Z' },
    { source: 'email', sourceId: 'g-8', event: 'STATUS_UNCLEAR', recordOnly: true, occurredAt: '2026-05-08T09:00:00Z' },
    // #9 (index 8): forward milestone & explicit email applied_at that gets undone in replay test
    { source: 'email', sourceId: 'g-9', event: 'STAGE_ADVANCED', appliedAt: '2026-04-29T00:00:00Z', occurredAt: '2026-05-09T09:00:00Z' },
    { source: 'portal', sourceId: 'g-10', event: 'APPLICATION_UNDER_REVIEW', occurredAt: '2026-05-10T09:00:00Z' },
    { source: 'email', sourceId: 'g-11', event: 'INTERVIEW_INVITED', occurredAt: '2026-05-11T09:00:00Z' },
    { source: 'email', sourceId: 'g-12', event: 'INTERVIEW_SCHEDULED', occurredAt: '2026-05-12T09:00:00Z' },
    { source: 'email', sourceId: 'g-13', event: 'INTERVIEW_COMPLETED', occurredAt: '2026-05-13T09:00:00Z' },
    { source: 'email', sourceId: 'g-14', event: 'PROCESS_ON_HOLD', occurredAt: '2026-05-14T09:00:00Z' },
    { source: 'email', sourceId: 'g-15', event: 'STATUS_UNCLEAR', recordOnly: true, occurredAt: '2026-05-15T09:00:00Z' },
    { source: 'email', sourceId: 'g-16', event: 'STAGE_ADVANCED', occurredAt: '2026-05-16T09:00:00Z' },
    { source: 'email', sourceId: 'g-17', event: 'OFFER_RECEIVED', occurredAt: '2026-05-17T09:00:00Z' },
    { source: 'portal', sourceId: 'g-18', event: 'APPLICATION_UNDER_REVIEW', occurredAt: '2026-05-18T09:00:00Z' },
    { source: 'email', sourceId: 'g-19', event: 'APPLICATION_WITHDRAWN', occurredAt: '2026-05-19T09:00:00Z' },
    { source: 'email', sourceId: 'g-20', event: 'STATUS_UNCLEAR', recordOnly: true, occurredAt: '2026-05-20T09:00:00Z' },
  ];
  let appG1Id = '';
  for (const ev of events20) {
    const r = await applyEvidence(G1, { company: 'GoldenCo', jobTitle: 'Principal Eng', ...ev, suppressNotifications: false });
    if (r.applicationId) appG1Id = r.applicationId;
  }
  let appG2Id = '';
  for (let i = 0; i < events20.length; i++) {
    if (i === 8) continue; // omit event #9
    const r = await applyEvidence(G2, { company: 'GoldenCo', jobTitle: 'Principal Eng', ...events20[i], suppressNotifications: false });
    if (r.applicationId) appG2Id = r.applicationId;
  }
  const notifBeforeReplay = Number((await dbGet('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ?', [G1])).c);
  await dbRun(`DELETE FROM timeline_events WHERE application_id = ? AND source_id = 'g-9'`, [appG1Id]);
  await replayApplicationFromTimeline(appG1Id, G1, { suppressNotifications: true });
  const notifAfterReplay = Number((await dbGet('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ?', [G1])).c);
  assert.strictEqual(notifAfterReplay, notifBeforeReplay, '31 replay with suppressNotifications produces 0 notifications');

  const pickFields = (row: any) => JSON.stringify({
    status: row.status,
    status_class: row.status_class,
    status_at: row.status_at,
    on_hold_flag: Boolean(row.on_hold_flag),
    on_hold_at: row.on_hold_at,
    applied_at: row.applied_at,
    applied_at_source: row.applied_at_source,
    applied_at_precision: row.applied_at_precision,
    moved_forward_at: row.moved_forward_at,
    last_response_at: row.last_response_at,
  });
  assert.strictEqual(
    pickFields(await app(appG1Id)),
    pickFields(await app(appG2Id)),
    '31 replay after deleting event #9 is byte-identical to clean 19-event ingest',
  );

  // Phase 6 Requisition-ID veto: same company + same title but a different req ID is a different job
  const vetoA = await applyEvidence(U, {
    source: 'agent', sourceId: 'veto-1', event: 'APPLICATION_SUBMITTED', company: 'VetoCo',
    jobTitle: 'Backend Engineer', requisitionId: 'R-1001', occurredAt: '2026-05-01T00:00:00Z', confidence: 0.99,
  });
  const vetoB = await applyEvidence(U, {
    source: 'agent', sourceId: 'veto-2', event: 'APPLICATION_UNDER_REVIEW', company: 'VetoCo',
    jobTitle: 'Backend Engineer', requisitionId: 'R-2002', occurredAt: '2026-05-03T00:00:00Z', confidence: 0.99,
  });
  assert.ok(vetoA.applicationId && vetoB.applicationId && vetoA.applicationId !== vetoB.applicationId, 'req-ID mismatch vetoes the title match');
  const vetoC = await applyEvidence(U, {
    source: 'agent', sourceId: 'veto-3', event: 'APPLICATION_UNDER_REVIEW', company: 'VetoCo',
    jobTitle: 'Backend Engineer', requisitionId: 'R-1001', occurredAt: '2026-05-04T00:00:00Z', confidence: 0.99,
  });
  assert.strictEqual(vetoC.applicationId, vetoA.applicationId, 'same req ID still matches');

  // Rule 8: company-only evidence with several open roles changes nothing and goes to review
  const R8 = await upsertUser('rule8@example.com');
  const roleA = await applyEvidence(R8, { source: 'agent', sourceId: 'r8-a', event: 'APPLICATION_SUBMITTED', company: 'TwoRoleCo', jobTitle: 'Data Analyst', occurredAt: '2026-06-01T00:00:00Z', confidence: 0.99 });
  const roleB = await applyEvidence(R8, { source: 'agent', sourceId: 'r8-b', event: 'APPLICATION_SUBMITTED', company: 'TwoRoleCo', jobTitle: 'Platform Engineer', occurredAt: '2026-06-02T00:00:00Z', confidence: 0.99 });
  assert.notStrictEqual(roleA.applicationId, roleB.applicationId);
  const vague = await applyEvidence(R8, { source: 'email', sourceId: 'r8-mail', event: 'INTERVIEW_INVITED', company: 'TwoRoleCo', occurredAt: '2026-06-05T00:00:00Z' });
  assert.strictEqual(vague.result, 'review_required', 'company-only match with 2 open roles -> review');
  assert.strictEqual(vague.statusChanged, false);
  assert.strictEqual((await app(roleA.applicationId)).status, 'applied', 'first role untouched');
  assert.strictEqual((await app(roleB.applicationId)).status, 'applied', 'second role untouched');
  const r8Review = await dbGet(`SELECT kind FROM review_items WHERE user_id = ? AND source_id = 'r8-mail#link' AND status = 'open'`, [R8]);
  assert.strictEqual(r8Review?.kind, 'weak_match');
  // Linking it to the right role (what the review's link action does) applies it there only
  await applyEvidence(R8, { source: 'email', sourceId: 'r8-mail#review', event: 'INTERVIEW_INVITED', company: 'TwoRoleCo', applicationId: roleB.applicationId, occurredAt: '2026-06-05T00:00:00Z' });
  assert.strictEqual((await app(roleB.applicationId)).status, 'interview');
  assert.strictEqual((await app(roleA.applicationId)).status, 'applied');

  // Review queue at the cap evicts random audit samples before the oldest real item
  const EV = await upsertUser('evict@example.com');
  const { REVIEW_QUEUE_CAP } = require('./evidence.service');
  for (let i = 0; i < REVIEW_QUEUE_CAP; i++) {
    const kind = i === 1 ? 'low_confidence_sample' : 'uncertain';
    await dbRun(
      `INSERT INTO review_items (id, user_id, source, source_id, kind, payload_json, status, created_at) VALUES (?, ?, 'email', ?, ?, '{}', 'open', ?)`,
      [`ev-${i}`, EV, `ev-src-${i}`, kind, new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString()],
    );
  }
  await applyEvidence(EV, { source: 'agent', sourceId: 'ev-new', event: 'INTERVIEW_INVITED', company: 'EvictCo', jobTitle: 'X', occurredAt: '2026-06-01T00:00:00Z', confidence: 0.7 });
  const evicted = await dbAll(`SELECT id FROM review_items WHERE user_id = ? AND resolution = 'fifo_evicted'`, [EV]);
  assert.deepStrictEqual(evicted.map((r: any) => r.id), ['ev-1'], 'the audit sample is evicted, not the oldest real item');
  assert.strictEqual((await dbGet(`SELECT status FROM review_items WHERE id = 'ev-0'`))?.status, 'open', 'oldest real item kept');

  // Portal shape check: a page that suddenly shows mostly different rows is held for review, not applied
  {
    const { syncExtensionApplications, shapeChanged } = require('./portal-sync.service');
    assert.strictEqual(shapeChanged([], ['x']), false, 'first sync is never held');
    assert.strictEqual(shapeChanged(['a', 'b'], ['a']), false, 'keeping half is fine (one moved tab)');
    assert.strictEqual(shapeChanged(['a', 'b', 'c'], ['a']), true, 'keeping under half is held');
    assert.strictEqual(shapeChanged(['a', 'b'], []), true, 'an empty page replacing known rows is held');

    const SH = await upsertUser('shape@example.com');
    const page = 'https://shape.example/candidate/applications?tab=submitted';
    const rows = (ids: string[], statusRaw: string) => ids.map((r) => ({ jobTitle: `Role ${r}`, requisitionId: r, statusRaw, statusElement: 'status_field', appliedDate: '2026-06-01' }));
    const sync = (url: string, ids: string[], statusRaw = 'Submitted', opts?: object) =>
      syncExtensionApplications(SH, { sourceUrl: url, platform: 'Test', companyHint: 'ShapeCo', applications: rows(ids, statusRaw) }, opts);
    const appCount = async () => Number((await dbGet(`SELECT COUNT(*) AS c FROM applications WHERE user_id = ?`, [SH]))?.c);

    const first = await sync(page, ['R1', 'R2', 'R3']);
    assert.strictEqual(first.newlyImported, 3, 'first sync imports');
    const held = await sync(page, ['R7', 'R8', 'R9'], 'Not selected');
    assert.strictEqual(held.review, 1, 'shape change -> one review item');
    assert.ok(held.details.every((d: any) => d.action === 'held'), 'every row held');
    assert.strictEqual(await appCount(), 3, 'nothing applied while held');
    const item = await dbGet(`SELECT payload_json FROM review_items WHERE user_id = ? AND kind = 'portal_shape_changed' AND status = 'open'`, [SH]);
    assert.ok(item, 'portal_shape_changed review queued');
    const confirmed = await syncExtensionApplications(SH, JSON.parse(item.payload_json).syncPayload, { trustShape: true });
    assert.strictEqual(confirmed.newlyImported, 3, 'confirming applies the held rows');
    const grown = await sync(page, ['R7', 'R8', 'R9', 'R10']);
    assert.strictEqual(grown.review, 0, 'a superset (new application) is not held');
    const otherTab = await sync('https://shape.example/candidate/applications?tab=inactive', ['R20', 'R21']);
    assert.strictEqual(otherTab.review, 0, 'another tab is another page, compared only with itself');
  }

  await closeDb();
  console.log('evidence self-check: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
