// Self-check for the evidence pipeline against the PRD acceptance criteria (section 17).
// In-memory Postgres; Gemini replaced by recorded answers (no network, no secrets).
// Run: npx ts-node --transpile-only src/services/evidence.selfcheck.ts
import * as assert from 'assert';

process.env.DATABASE_URL = '';
process.env.TELEGRAM_BOT_TOKEN = '';
process.env.GEMINI_API_KEY = '';

/* eslint-disable @typescript-eslint/no-var-requires */
const { initDb, dbAll, dbGet, closeDb } = require('../db/database');
const { upsertUser } = require('./user.service');
const { applyEvidence } = require('./evidence.service');
const { parseEmail, upsertApplication } = require('./parser.service');
const { syncExtensionApplications } = require('./portal-sync.service');
const { setClassifierStub, validateVerdict, classifyEmailEvent } = require('./gemini-classifier.service');
const { nextStatus } = require('../domain/status');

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

  // ── Transition rules (PRD 9) ──
  assert.strictEqual(nextStatus('rejected', 'under_review', { eventAt: '2026-01-10', statusAt: '2026-01-20' }), 'rejected', 'old review never overwrites a rejection');
  assert.strictEqual(nextStatus('rejected', 'applied', { eventAt: '2026-02-10', statusAt: '2026-01-20' }), 'rejected', 'newer ack does not reopen');
  assert.strictEqual(nextStatus('rejected', 'interview', { eventAt: '2026-02-10', statusAt: '2026-01-20' }), 'interview', 'newer interview is new evidence');
  assert.strictEqual(nextStatus('interview', 'under_review', { eventAt: '2026-02-10', statusAt: '2026-01-20' }), 'interview', 'review never undoes a later stage');
  assert.strictEqual(nextStatus('applied', 'assessment', { eventAt: '2026-01-05', statusAt: '2026-01-20' }), 'assessment', 'a delayed forward step still applies');
  assert.strictEqual(nextStatus('applied', 'rejected', { eventAt: '2026-01-05', statusAt: '2026-01-20' }), 'applied', 'a delayed email never closes a newer state');
  assert.strictEqual(nextStatus('rejected', 'applied', { eventAt: '2026-01-05', isUser: true }), 'applied', 'user correction wins');
  assert.strictEqual(nextStatus('applied', 'unknown', { eventAt: '2026-02-10' }), 'applied', 'unknown never replaces a known state');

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

  // ── Role closed is inactive, not rejected ──
  const closed = await applyEvidence(U, { source: 'email', sourceId: 'close-1', event: 'ROLE_CLOSED', company: 'Umbrella', jobTitle: 'Data Analyst', occurredAt: '2026-02-02T00:00:00Z' });
  assert.strictEqual((await app(closed.applicationId)).status, 'inactive');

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
  assert.ok(await dbGet(`SELECT id FROM timeline_events WHERE application_id = ? AND is_user_corrected = 1`, [a1.applicationId]));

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
    /Claim offer/.test(prompt.split("--- PORTAL PAGE")[1] || "")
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

  await closeDb();
  console.log('evidence self-check: all passed');
})().catch((e) => { console.error(e); process.exit(1); });
