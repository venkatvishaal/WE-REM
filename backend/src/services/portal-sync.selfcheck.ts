// Self-check for Portal Sync Service status normalization and title similarity
import { normalizePortalStatus } from './portal-sync.service';

function assertEqual(actual: any, expected: any, message: string) {
  if (actual !== expected) {
    throw new Error(`Assertion failed: ${message} (expected: ${expected}, got: ${actual})`);
  }
}

console.log('[PortalSync SelfCheck] Testing status normalization...');

// ── Silent Rejection & Inactive Tests ─────────────────────────────
const testCases: Array<[string, string | undefined]> = [
  // Big tech silent rejections
  ['No longer under consideration', 'rejected'],
  ['No longer being considered', 'rejected'],
  ['Archived - Not under consideration', 'rejected'],
  ['Archived', 'rejected'],
  ['Inactive', 'rejected'],
  ['Not selected', 'rejected'],
  ['Application closed', 'rejected'],
  ['We regret to inform you', 'rejected'],
  ['Declined by employer', 'rejected'],
  ['Unsuccessful candidate', 'rejected'],
  ['Not moving forward', 'rejected'],

  // Position filled / Requisition closed
  ['Position has been filled', 'position_filled'],
  ['Requisition closed', 'position_filled'],
  ['Job closed', 'position_filled'],
  ['Posting closed', 'position_filled'],

  // Progression
  ['Interview scheduled', 'interview'],
  ['Phone screen', 'interview'],
  ['Online assessment', 'assessment'],
  ['Coding challenge', 'assessment'],
  ['Under review', 'under_review'],
  ['In review', 'under_review'],
  ['Screening', 'screening'],
  ['Offer extended', 'offer'],
  ['Application received', 'applied'],
  ['Submitted', 'applied'],
];

let passed = 0;
for (const [raw, expected] of testCases) {
  const norm = normalizePortalStatus(raw);
  assertEqual(norm, expected, `Normalizing "${raw}"`);
  passed++;
}

console.log(`[PortalSync SelfCheck] All ${passed} status normalization tests passed!`);
