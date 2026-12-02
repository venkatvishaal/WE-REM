// Self-check for Portal Sync Service status normalization and title similarity
import { normalizePortalStatus } from './portal-sync.service';

function assertEqual(actual: any, expected: any, message: string) {
  if (actual !== expected) {
    throw new Error(`Assertion failed: ${message} (expected: ${expected}, got: ${actual})`);
  }
}

console.log('[PortalSync SelfCheck] Testing status normalization...');

// ── Silent Rejection & Inactive Tests ─────────────────────────────
// Rules decide only certain wording. undefined = needs the agent's judgement (context), never guessed.
const testCases: Array<[string, string | undefined]> = [
  // Explicit decisions about the candidate
  ['No longer under consideration', 'rejected'],
  ['No longer being considered', 'rejected'],
  ['Archived - Not under consideration', 'rejected'],
  ['Not selected', 'rejected'],
  ['We regret to inform you', 'rejected'],
  ['Declined by employer', 'rejected'],
  ['Unsuccessful candidate', 'rejected'],
  ['Not moving forward', 'rejected'],

  // The role closed: role_closed, not rejected or went-cold inactive (PRD v2.0 §2.6)
  ['Position has been filled', 'role_closed'],
  ['Requisition closed', 'role_closed'],
  ['Job closed', 'role_closed'],
  ['Posting closed', 'role_closed'],
  ['Archived', 'role_closed'],

  // Plain statuses
  ['Under review', 'under_review'],
  ['In review', 'under_review'],
  ['Screening', 'under_review'],
  ['Application received', 'applied'],
  ['Submitted', 'applied'],
  ['On hold', 'on_hold'],
  ['Withdrawn', 'withdrawn'],

  // Needs context: the agent decides (button? promotion? real stage?)
  ['Inactive', undefined],
  ['Application closed', undefined],
  ['Interview scheduled', undefined],
  ['Online assessment', undefined],
  ['Offer extended', undefined],
  ['In Process (Recruiter)', undefined],

  // Never a status: promotions and action buttons
  ['Claim offer', 'not_a_status'],
  ['Claim your offer', 'not_a_status'],
  ['Exclusive offer: 40% off', 'not_a_status'],
  ['View offer', 'not_a_status'],
  ['Schedule interview', 'not_a_status'],
  ['Complete your application', 'not_a_status'],
];

let passed = 0;
for (const [raw, expected] of testCases) {
  const norm = normalizePortalStatus(raw);
  assertEqual(norm, expected, `Normalizing "${raw}"`);
  passed++;
}

console.log(`[PortalSync SelfCheck] All ${passed} status normalization tests passed!`);

// The extension keeps a mirror of these rules for its popup; both must give the same answer.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const path = require('path');
const ext = require(path.resolve(__dirname, '../../../extension/src/shared/status-rules.ts'));
for (const [raw] of testCases) {
  const fromExt = ext.normalizeStatus(raw)?.status;
  assertEqual(fromExt, normalizePortalStatus(raw), `Extension mirror agrees on "${raw}"`);
}
console.log(`[PortalSync SelfCheck] Extension rules agree with the backend on all ${testCases.length} cases`);
