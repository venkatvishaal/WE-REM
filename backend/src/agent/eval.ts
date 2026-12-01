// Measures the classifier on the frozen test set with the real Gemini API (PRD 13.5).
// Run: npm run eval:agent   (needs GEMINI_API_KEY; costs one model call per case; not run in CI)
// Reports accuracy per event and the costly mistakes: false Offer / Applied / Rejected, and whether
// the 0.90 auto-apply threshold is safe (precision of auto-applied verdicts must stay ≥ 95%).
import 'dotenv/config';
import { EVAL_SET } from './eval-set';
import { classifyEmailEvent, classifyPortalObservation, isGeminiEnabled, Verdict } from '../services/gemini-classifier.service';
import { AUTO_APPLY_CONFIDENCE } from '../services/evidence.service';
import { initDb, closeDb } from '../db/database';

(async () => {
  if (!isGeminiEnabled()) {
    console.error('Set GEMINI_API_KEY in backend/.env to run the evaluation.');
    process.exit(1);
  }
  await initDb('memory://'); // classifier reads per-user corrections; none here

  const rows: Array<{ expected: string; got: string; conf: number; ok: boolean; auto: boolean; label: string }> = [];
  for (const c of EVAL_SET) {
    let v: Verdict | null = null;
    try {
      v = c.kind === 'email'
        ? await classifyEmailEvent({ subject: c.subject || '', sender: c.sender || '', receivedAt: '2026-11-01T10:00:00Z', bodyText: c.body || '' })
        : await classifyPortalObservation({ pageUrl: 'https://careers.example/candidate', platform: 'Example', jobTitle: 'Role', rawStatus: c.rawStatus || '', statusElement: c.statusElement, context: c.context });
    } catch (err: any) {
      console.error(`model error: ${err.message}`);
    }
    const got = v ? (v.isJobRelated ? v.event : 'STATUS_UNCLEAR') : 'NO_ANSWER';
    const conf = v?.confidence ?? 0;
    const ok = got === c.expected;
    rows.push({ expected: c.expected, got, conf, ok, auto: conf >= AUTO_APPLY_CONFIDENCE && got !== 'STATUS_UNCLEAR', label: (c.subject || c.rawStatus || '').slice(0, 50) });
    console.log(`${ok ? '✓' : '✗'} ${(c.subject || `[portal] ${c.rawStatus}`).slice(0, 60).padEnd(60)} expected ${c.expected.padEnd(26)} got ${got} (${conf.toFixed(2)})`);
  }

  const rate = (pred: (r: (typeof rows)[number]) => boolean) => rows.filter(pred).length;
  const falseOf = (ev: string[]) => rate((r) => ev.includes(r.got) && !ev.includes(r.expected));
  const auto = rows.filter((r) => r.auto);
  const autoPrecision = auto.length ? auto.filter((r) => r.ok).length / auto.length : 1;

  console.log('\n── Per event ──');
  for (const ev of [...new Set(rows.map((r) => r.expected))]) {
    const of = rows.filter((r) => r.expected === ev);
    console.log(`${ev.padEnd(28)} ${of.filter((r) => r.ok).length}/${of.length}`);
  }
  console.log('\n── Costly mistakes ──');
  console.log(`False OFFER:    ${falseOf(['OFFER_RECEIVED', 'OFFER_ACCEPTED'])}`);
  console.log(`False APPLIED:  ${falseOf(['APPLICATION_SUBMITTED', 'APPLICATION_ACKNOWLEDGED'])}`);
  console.log(`False REJECTED: ${falseOf(['REJECTION_RECEIVED'])}`);
  console.log(`\nAccuracy: ${rate((r) => r.ok)}/${rows.length}`);
  console.log(`Auto-apply (≥ ${AUTO_APPLY_CONFIDENCE}) precision: ${(autoPrecision * 100).toFixed(0)}% over ${auto.length} verdicts`);
  if (autoPrecision < 0.95) console.log('⚠ Below 95%: raise AUTO_APPLY_CONFIDENCE in evidence.service.ts or improve the examples before trusting automation.');
  await closeDb();
})();
