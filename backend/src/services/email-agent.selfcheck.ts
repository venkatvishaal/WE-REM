// Selfcheck test for EmailContextAgent
import * as assert from 'assert';
import { EmailContextAgent } from './email-agent.service';

const agent = new EmailContextAgent();

console.log('[EmailAgent SelfCheck] Testing email contextual understanding across all 8 statuses...');

// 1. Applied
const a1 = agent.analyze({
  subject: 'Thank you for applying to Google',
  sender: 'noreply@google.com',
  receivedAt: '2026-11-20T00:00:00Z',
  bodyText: 'We have received your application for the Software Engineer Intern role.',
});
assert.strictEqual(a1.targetStatus, 'applied');
console.log('✓ Applied recognized');

// 2. Screening
const a2 = agent.analyze({
  subject: 'Your application is under review',
  sender: 'careers@meta.com',
  receivedAt: '2026-11-21T00:00:00Z',
  bodyText: 'Our recruiting team is reviewing your application for the next steps.',
});
assert.strictEqual(a2.targetStatus, 'screening');
console.log('✓ Screening recognized');

// 3. Interview
const a3 = agent.analyze({
  subject: 'Invitation to Interview with Amazon',
  sender: 'recruiting@amazon.com',
  receivedAt: '2026-11-22T00:00:00Z',
  bodyText: 'We would like to invite you for a Technical Interview. Please book your interview slot on Calendly.',
});
assert.strictEqual(a3.targetStatus, 'interview');
console.log('✓ Interview recognized');

// 4. Had an interview ("interviewed")
const a4 = agent.analyze({
  subject: 'Your interview is complete - Thank you',
  sender: 'support@micro1.ai',
  receivedAt: '2026-11-23T00:00:00Z',
  bodyText: 'Thank you for attending your interview today! Your interview is complete and submitted to the team.',
});
assert.strictEqual(a4.targetStatus, 'interviewed');
console.log('✓ Had an interview recognized');

// 5. Assessment
const a5 = agent.analyze({
  subject: 'Online Coding Assessment Invitation',
  sender: 'no-reply@hackerrankcareers.com',
  receivedAt: '2026-11-24T00:00:00Z',
  bodyText: 'Please complete your HackerRank technical assessment within 48 hours.',
});
assert.strictEqual(a5.targetStatus, 'assessment');
console.log('✓ Assessment recognized');

// 6. Offer
const a6 = agent.analyze({
  subject: 'Offer of Employment: Software Engineer',
  sender: 'hr@stripe.com',
  receivedAt: '2026-11-25T00:00:00Z',
  bodyText: 'Congratulations! We are pleased to offer you the position of Software Engineer. Please find your offer letter attached.',
});
assert.strictEqual(a6.targetStatus, 'offer');
console.log('✓ Offer recognized');

// 7. Rejected (NCR, Qualys, Ford style)
const a7_ncr = agent.analyze({
  subject: 'Your Application for Application Development Engineer (I) – Thank You for Your Interest',
  sender: 'ncr@myworkday.com',
  receivedAt: '2026-11-30T00:00:00Z',
  bodyText: 'We are not able to extend further consideration to you regarding this opportunity.',
});
assert.strictEqual(a7_ncr.targetStatus, 'rejected');

const a7_qualys = agent.analyze({
  subject: 'Thank you for your interest in this role.',
  sender: 'qualys@myworkday.com',
  receivedAt: '2026-11-30T00:00:00Z',
  bodyText: 'unfortunately, we have to inform you that this time we won’t be able to invite you to the next phase of our selection process.',
});
assert.strictEqual(a7_qualys.targetStatus, 'rejected');

const a7_ford = agent.analyze({
  subject: 'Thank you for your interest in Ford Motor Company',
  sender: 'RecruitingNoReply@ford.com',
  receivedAt: '2026-11-24T00:00:00Z',
  bodyText: 'Unfortunately, your application did not meet the minimum requirements for this position.',
});
assert.strictEqual(a7_ford.targetStatus, 'rejected');
console.log('✓ Rejected recognized (including NCR, Qualys, Ford)');

// 8. Position Filled
const a8 = agent.analyze({
  subject: 'Application Update',
  sender: 'mail@hire.lever.co',
  receivedAt: '2026-11-26T00:00:00Z',
  bodyText: 'We recently filled this position and will not be able to move forward with your candidacy at this time.',
});
assert.strictEqual(a8.targetStatus, 'position_filled');
console.log('✓ Position filled recognized');

// 9. Accenture Special Cases:
// 9a. Accenture Closed Position ("News on your Accenture Application")
const a_acc_closed = agent.analyze({
  subject: 'News on your Accenture Application',
  sender: 'accenture@myworkday.com',
  receivedAt: '2026-07-14T10:33:12.000Z',
  bodyText: `Hi VENKATVISHAAL, Thanks for your interest in the role of Custom Software Engineer at Accenture. However, we regret to inform that due to certain recent developments, we are no longer recruiting for this role. If there are any new open positions that match your profile, we will get in touch with you.
Please note: At Accenture, all assessments and interview are recorded, both before and offer is extended. If you are approached by any entity who demand money in return for a job offer at Accenture please send details to ethics.`,
});
assert.strictEqual(a_acc_closed.targetStatus, 'position_filled');
assert.strictEqual(a_acc_closed.jobTitle, 'Custom Software Engineer');
console.log('✓ Accenture position closed recognized as position_filled with correct role');

// 9b. Accenture Cancelled Interview ("Your Interview has been cancelled!")
const a_acc_cancel = agent.analyze({
  subject: 'Your Interview has been cancelled!',
  sender: 'accenture@myworkday.com',
  receivedAt: '2026-07-15T17:50:10.000Z',
  bodyText: `We can confirm that your SkillInterview for the role of Custom Software Engineer is now cancelled. Good Luck!
*Please take note that, unless there is a formal offer of employment from Accenture, any communication shall not create an offer of employment*`,
});
assert.strictEqual(a_acc_cancel.targetStatus, 'position_filled');
console.log('✓ Accenture cancelled interview recognized as position_filled');

// 9c. Accenture Coding Assessment Rejection with Legal Disclaimer
const a_acc_rej = agent.analyze({
  subject: 'Accenture Recruitment Process Update',
  sender: 'donotreply@email.indiacampus.accenture.com',
  receivedAt: '2026-09-11T06:08:30.000Z',
  bodyText: `Accenture Campus Hi Venkatvishaal T S, Thank you for your interest in pursuing a career with Accenture. We regret to inform you that we cannot proceed with your candidature based on your Coding Assessment performance. We wish you all the best in your future endeavors.
Please note: At Accenture, all assessments and interviews are recorded both before an offer is extended and after onboarding.
Please note that unless a formal employment offer is provided, nothing shall be considered as an offer for employment.
Accenture has not authorized any agency to demand money in return for a job offer at Accenture.`,
});
assert.strictEqual(a_acc_rej.targetStatus, 'rejected');
assert.notStrictEqual(a_acc_rej.targetStatus, 'offer');
console.log('✓ Accenture rejection with legal offer disclaimers correctly recognized as rejected (NOT offer)');

// 10. No-Reply Senders Support
const a_amzn_noreply = agent.analyze({
  subject: 'Keep track of your application',
  sender: 'noreply@mail.amazon.jobs',
  receivedAt: '2026-11-21T00:00:00Z',
  bodyText: 'Thank you for your interest in SDE I Intern , Amazon University Talent Acquisition (ID: 10541345). If you have completed the application: Great!',
});
assert.strictEqual(a_amzn_noreply.isJobRelated, true);
assert.strictEqual(a_amzn_noreply.companyName, 'Amazon');
assert.strictEqual(a_amzn_noreply.requisitionId, '10541345');
assert.strictEqual(a_amzn_noreply.targetStatus, 'applied');

const a_tata_noreply = agent.analyze({
  subject: "TATA Technologies Ltd's Invitation to B.Tech Electronics Assessment (Techpulse) - 14 Nov 2026",
  sender: 'noreplyigetit@tatatechnologies.com',
  receivedAt: '2026-11-14T00:00:00Z',
  bodyText: 'Hi Venkatvishaal, Invitation to complete your assessment.',
});
assert.strictEqual(a_tata_noreply.isJobRelated, true);
assert.strictEqual(a_tata_noreply.companyName, 'Tata Technologies');
assert.strictEqual(a_tata_noreply.targetStatus, 'assessment');

const a_jobalert = agent.analyze({
  subject: 'Accenture in India Custom Software Engineer and 39 other jobs you may be interested in',
  sender: 'LinkedIn Job Alerts <jobalerts-noreply@linkedin.com>',
  receivedAt: '2026-11-29T00:00:00Z',
  bodyText: 'Jobs you may be interested in at Accenture',
});
assert.strictEqual(a_jobalert.isJobRelated, false);
console.log('✓ No-reply emails (Amazon, Tata, Ford) extracted accurately & no-reply job alerts filtered');

// 11. Explicit applied date extraction inside update/rejection emails
const a_body_date = agent.analyze({
  subject: 'Thank you for your interest in Acme Corp',
  sender: 'no-reply@acme.com',
  receivedAt: '2026-11-30T10:00:00Z',
  bodyText: 'You applied on November 18, 2026 for the Software Engineer role. Unfortunately we are unable to move forward with your application.',
});
assert.strictEqual(a_body_date.targetStatus, 'rejected');
assert.ok(a_body_date.appliedDateMentioned?.startsWith('2026-11-18'), 'should extract November 18, 2026 applied date from body');
console.log('✓ Explicit applied date extracted from update/rejection body');

// 12. Siemens, Qualcomm, Enverus role & screening extraction (greeting-safe + en-dash)
const a_siemens_apply = agent.analyze({
  subject: 'Thank you for applying to Siemens Gamesa Renewable Energy, Venkatvishaal',
  sender: 'Siemens Energy Talent Acquisition <talent-acquisition.hr@siemens-energy.com>',
  receivedAt: '2026-09-16T19:37:53.000Z',
  bodyText: 'Hi Venkatvishaal,\nWe’ve received your application for our Intern - Software Development and Testing (303119) position.',
});
assert.strictEqual(a_siemens_apply.companyName, 'Siemens Energy');
assert.strictEqual(a_siemens_apply.jobTitle, 'Intern - Software Development and Testing');
assert.strictEqual(a_siemens_apply.requisitionId, '303119');
assert.strictEqual(a_siemens_apply.targetStatus, 'applied');

const a_siemens_follow = agent.analyze({
  subject: 'Follow your application status, Venkatvishaal',
  sender: '"Siemens P&O Talent Acquisition" <talentacquisition.people_organization@siemens.com>',
  receivedAt: '2026-11-28T12:18:10.000Z',
  bodyText: "Hi Venkatvishaal,\nThank you for your interest in our Software Engineer Intern (530239) position.\nWe're currently reviewing resumes with our hiring manager.",
});
assert.strictEqual(a_siemens_follow.jobTitle, 'Software Engineer Intern');
assert.strictEqual(a_siemens_follow.requisitionId, '530239');
assert.strictEqual(a_siemens_follow.targetStatus, 'screening');

const a_qualcomm = agent.analyze({
  subject: 'Successfully submitted application for Venkatvishaal T S',
  sender: 'qualcomm@myworkday.com',
  receivedAt: '2026-08-19T05:07:42.000Z',
  bodyText: 'Hi Venkatvishaal T S, Thank you for choosing Qualcomm. We have received your application for the position 1 year Internship_SW_CDC - 3086710 .',
});
assert.strictEqual(a_qualcomm.companyName, 'Qualcomm');
assert.strictEqual(a_qualcomm.jobTitle, '1 year Internship_SW_CDC');
assert.strictEqual(a_qualcomm.requisitionId, '3086710');

const a_enverus = agent.analyze({
  subject: 'Your application for Technical Product Intern – GenAI - 26383 at  Enverus',
  sender: 'enverus@myworkday.com',
  receivedAt: '2026-11-30T14:54:32.000Z',
  bodyText: 'We are reviewing your application.',
});
assert.strictEqual(a_enverus.jobTitle, 'Technical Product Intern – GenAI');
console.log('✓ Siemens, Qualcomm, Enverus greeting/role/en-dash extraction passed');

// Per-model thinking level: global override > per-model map > default; bad values fall through
{
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { thinkingLevelFor, DEFAULT_THINKING_LEVEL } = require('../config/models');
  const saved = { g: process.env.GEMINI_THINKING_LEVEL, m: process.env.GEMINI_THINKING_LEVELS };
  delete process.env.GEMINI_THINKING_LEVEL;
  process.env.GEMINI_THINKING_LEVELS = 'gemini-4-hydrogen=low, gemini-3.8-flash=bogus';
  assert.strictEqual(thinkingLevelFor('gemini-4-hydrogen'), 'low', 'per-model level');
  assert.strictEqual(thinkingLevelFor('models/gemini-4-hydrogen'), 'low', 'models/ prefix ignored');
  assert.strictEqual(thinkingLevelFor('gemini-3.8-flash'), DEFAULT_THINKING_LEVEL, 'invalid per-model value falls back');
  assert.strictEqual(thinkingLevelFor('gemini-3.5-flash-lite'), DEFAULT_THINKING_LEVEL, 'unlisted model uses default');
  process.env.GEMINI_THINKING_LEVEL = 'HIGH';
  assert.strictEqual(thinkingLevelFor('gemini-4-hydrogen'), 'high', 'global override wins (case-insensitive)');
  process.env.GEMINI_THINKING_LEVEL = 'nonsense';
  assert.strictEqual(thinkingLevelFor('gemini-4-hydrogen'), 'low', 'invalid override falls through to per-model');
  for (const [k, v] of [['GEMINI_THINKING_LEVEL', saved.g], ['GEMINI_THINKING_LEVELS', saved.m]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  console.log('✓ Per-model thinking level precedence');
}

console.log('\n[EmailAgent SelfCheck] ALL TESTS (INCLUDING ACCENTURE & NO-REPLY REAL-WORLD SCENARIOS) PASSED PERFECTLY!');
