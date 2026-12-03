/**
 * Split Evaluation Harness (`npm run eval:offline` | `npm run eval:live`) — PRD A.1-A.7.
 * First output line always prints `verdictSource: live|stub`.
 */
import 'dotenv/config';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { EvalSuiteName, loadEvalSet } from './eval-set';
import {
  classifyEmailEvent,
  classifyPortalObservation,
  isGeminiEnabled,
  PROMPT_VERSION,
  setClassifierStub,
  Verdict,
} from '../services/gemini-classifier.service';
import { getModelLadder } from '../config/models';
import { AUTO_APPLY_CONFIDENCE, REVIEW_CONFIDENCE } from '../services/evidence.service';
import { initDb, closeDb } from '../db/database';

const EVAL_VERSION = 'eval-v2.1';

interface ProvenanceBaseline {
  suite: EvalSuiteName;
  evalVersion: string;
  promptVersion: string;
  modelIds: string[];
  gitSha: string;
  runAt: string;
  minTotalCases: number;
  minAccuracy: number;
  minMacroPrecision: number;
  minMacroRecall: number;
  maxFalseOffer: number;
  maxFalseApplied: number;
  maxFalseRejected: number;
  maxAutoApplyFalsePositiveRate: number;
  maxFlipRate: number;
  maxKsDrift: number;
  confidenceHistogram: number[];
}

function getArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

function currentGitSha(): string {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString('utf-8')
      .trim() || 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Wilson 95% score interval for Bernoulli proportion (A.5). */
function wilson95(successes: number, n: number): [number, number] {
  if (n <= 0) return [0, 0];
  const z = 1.96;
  const p = successes / n;
  const denom = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n)) / denom;
  return [Math.max(0, center - half), Math.min(1, center + half)];
}

/** 10-bin confidence histogram + Kolmogorov-Smirnov distance against baseline CDF (A.6). */
function buildHistogram(confs: number[]): number[] {
  const bins = new Array(10).fill(0);
  for (const c of confs) {
    const idx = Math.min(9, Math.max(0, Math.floor(c * 10)));
    bins[idx]++;
  }
  return bins;
}

function ksDistance(aBins: number[], bBins: number[]): number {
  const aTotal = aBins.reduce((s, v) => s + v, 0) || 1;
  const bTotal = bBins.reduce((s, v) => s + v, 0) || 1;
  let cdfA = 0;
  let cdfB = 0;
  let maxDiff = 0;
  for (let i = 0; i < Math.min(aBins.length, bBins.length); i++) {
    cdfA += aBins[i] / aTotal;
    cdfB += bBins[i] / bTotal;
    const d = Math.abs(cdfA - cdfB);
    if (d > maxDiff) maxDiff = d;
  }
  return maxDiff;
}

async function runSuite(
  suite: EvalSuiteName,
  isLive: boolean,
  runs: number,
  rebaseline: boolean,
  sweep = false,
): Promise<{ passed: boolean; failures: string[]; metrics?: SuiteMetrics }> {
  const cases = loadEvalSet(suite);
  const baselinePath = path.resolve(__dirname, `eval-baseline-${suite}.json`);
  const baseline: ProvenanceBaseline = JSON.parse(fs.readFileSync(baselinePath, 'utf-8'));
  const activeModels = getModelLadder();

  // A.4 Baseline provenance validation
  const provenanceMismatches: string[] = [];
  if (baseline.evalVersion !== EVAL_VERSION) provenanceMismatches.push(`evalVersion baseline=${baseline.evalVersion} current=${EVAL_VERSION}`);
  if (baseline.promptVersion !== PROMPT_VERSION) provenanceMismatches.push(`promptVersion baseline=${baseline.promptVersion} current=${PROMPT_VERSION}`);
  if (isLive && JSON.stringify(baseline.modelIds) !== JSON.stringify(activeModels)) {
    provenanceMismatches.push(`modelIds baseline=${baseline.modelIds.join(',')} current=${activeModels.join(',')}`);
  }
  // A thinking-level sweep compares against the floors only; provenance is for the shipped config.
  if (provenanceMismatches.length && !rebaseline && !sweep) {
    console.warn(`\n[Eval WARN] Stale baseline provenance for suite=${suite}: ${provenanceMismatches.join('; ')}. Pass --rebaseline to update.`);
    return { passed: false, failures: [`stale baseline provenance (${provenanceMismatches.join('; ')}); rerun with --rebaseline`] };
  }

  if (!isLive) {
    setClassifierStub(async (sys, prompt) => {
      if (!sys.includes('<email_body>')) throw new Error('System instruction must declare <email_body> boundary');
      const isEmail = prompt.includes('<email_body>\n') && prompt.includes('</email_body>');
      const isPortal = prompt.includes('<portal_card>\n') && prompt.includes('</portal_card>');
      if (!isEmail && !isPortal) throw new Error('Prompt missing explicit boundary delimiter');

      const payload = isEmail
        ? (prompt.split('<email_body>\n').pop() || '')
        : (prompt.split('<portal_card>\n').pop() || '');
      const matched = cases.find((c) =>
        isEmail && c.kind === 'email'
          ? payload.includes(`\nSubject: ${c.subject || ''}\n`) && (!c.body || payload.includes(c.body.slice(0, 40)))
          : isPortal && c.kind === 'portal'
            ? payload.includes(`Detected status text: "${c.rawStatus || ''}"`) && (!c.context || payload.includes(c.context.slice(0, 40)))
            : false,
      );
      const ev = matched?.stubEvent || matched?.expected || 'STATUS_UNCLEAR';
      const quote = matched?.stubQuote || (matched?.body || matched?.context || '').slice(0, 60);
      const conf = matched?.stubConfidence ?? 0.92;
      return JSON.stringify({
        is_job_related: matched ? matched.jobRelated || Boolean(matched.stubEvent) : false,
        message_category: matched?.jobRelated ? 'JOB_APPLICATION' : 'UNRELATED',
        event_type: ev,
        company: null,
        job_title: null,
        job_id: null,
        event_date: null,
        applied_date: null,
        date_precision: 'exact',
        confidence: conf,
        evidence: quote ? [{ text: quote, supports: ev }] : [],
        reason: `eval:${suite}:${matched?.id || 'unknown'}`,
        requires_review: ev === 'STATUS_UNCLEAR',
      });
    });
  }

  const droppedByReason: Record<string, number> = {
    below_floor: 0,
    no_company: 0,
    parse_fail: 0,
    validator_downgraded: 0,
  };

  const rows: Array<{
    id: string;
    expected: string;
    got: string;
    conf: number;
    ok: boolean;
    auto: boolean;
    flipped: boolean;
  }> = [];
  const thoughts: number[] = [];
  const answeredBy = new Set<string>();

  for (const c of cases) {
    const runOutcomes: Array<{ got: string; conf: number; downgraded?: string }> = [];
    for (let r = 0; r < runs; r++) {
      let v: Verdict | null = null;
      try {
        v = c.kind === 'email'
          ? await classifyEmailEvent({
              subject: c.subject || '',
              sender: c.sender || '',
              receivedAt: '2026-11-01T10:00:00Z',
              bodyText: c.body || '',
              priority: 'interactive',
            })
          : await classifyPortalObservation({
              pageUrl: 'https://careers.example/candidate',
              platform: 'Example',
              jobTitle: 'Role',
              rawStatus: c.rawStatus || '',
              statusElement: c.statusElement,
              context: c.context,
            });
      } catch (err: any) {
        console.error(`[Eval] Error on ${c.id} run ${r + 1}: ${err.message}`);
      }
      if (!v) {
        droppedByReason.parse_fail++;
        runOutcomes.push({ got: 'NO_ANSWER', conf: 0 });
        continue;
      }
      answeredBy.add(v.model);
      if (typeof v.thoughtsTokens === 'number') thoughts.push(v.thoughtsTokens);
      if (v.downgraded) droppedByReason.validator_downgraded++;
      if (v.confidence < REVIEW_CONFIDENCE) droppedByReason.below_floor++;
      if (v.isJobRelated && !v.company && c.kind === 'email' && c.expected !== 'STATUS_UNCLEAR') {
        droppedByReason.no_company++;
      }
      const got = v.isJobRelated ? v.event : 'STATUS_UNCLEAR';
      runOutcomes.push({ got, conf: v.confidence, downgraded: v.downgraded });
    }

    const first = runOutcomes[0];
    const flipped = runOutcomes.some((o) => o.got !== first.got);
    const ok = first.got === c.expected;
    rows.push({
      id: c.id,
      expected: c.expected,
      got: first.got,
      conf: first.conf,
      ok,
      auto: first.conf >= AUTO_APPLY_CONFIDENCE && first.got !== 'STATUS_UNCLEAR',
      flipped,
    });
    if (!ok || flipped) {
      console.log(
        `${flipped ? '⟳ FLIP' : '✗'} [${suite}:${c.id}] expected=${c.expected} got=${first.got} conf=${first.conf.toFixed(2)}`,
      );
    }
  }

  if (!isLive) setClassifierStub(null);

  const classes = [...new Set(rows.map((r) => r.expected))];
  let macroSumP = 0;
  let macroSumR = 0;
  let macroClasses = 0;

  console.log(`\n── Suite: ${suite} (n=${rows.length}, runs=${runs}) ──`);
  for (const cls of classes) {
    const tp = rows.filter((r) => r.expected === cls && r.got === cls).length;
    const fp = rows.filter((r) => r.expected !== cls && r.got === cls).length;
    const fn = rows.filter((r) => r.expected === cls && r.got !== cls).length;
    const n = tp + fn;
    const precision = tp + fp > 0 ? tp / (tp + fp) : 1;
    const recall = n > 0 ? tp / n : 1;
    const [wLo, wHi] = wilson95(tp, n);
    const isThin = n < 3;
    if (!isThin) {
      macroSumP += precision;
      macroSumR += recall;
      macroClasses++;
    }
    console.log(
      `${cls.padEnd(28)} n=${String(n).padStart(2)} P=${(precision * 100).toFixed(0).padStart(3)}% R=${(recall * 100).toFixed(0).padStart(3)}% CI95=[${(wLo * 100).toFixed(0)}%,${(wHi * 100).toFixed(0)}%]${isThin ? ' [thin: n<3]' : ''}`,
    );
  }

  const total = rows.length;
  const accuracy = rows.filter((r) => r.ok).length / total;
  const macroPrecision = macroClasses > 0 ? macroSumP / macroClasses : accuracy;
  const macroRecall = macroClasses > 0 ? macroSumR / macroClasses : accuracy;
  const flipRate = rows.filter((r) => r.flipped).length / total;

  const confHist = buildHistogram(rows.map((r) => r.conf));
  const ksDrift = ksDistance(confHist, baseline.confidenceHistogram || []);

  const autoApplied = rows.filter((r) => r.auto);
  const autoFalsePositives = autoApplied.filter((r) => !r.ok).length;
  const autoFpRate = autoApplied.length ? autoFalsePositives / autoApplied.length : 0;

  const falseOf = (ev: string[]) => rows.filter((r) => ev.includes(r.got) && !ev.includes(r.expected)).length;
  const falseOffer = falseOf(['OFFER_RECEIVED', 'OFFER_ACCEPTED']);
  const falseApplied = falseOf(['APPLICATION_SUBMITTED', 'APPLICATION_ACKNOWLEDGED']);
  const falseRejected = falseOf(['REJECTION_RECEIVED']);

  console.log('\n── Summary & Drift Metrics ──');
  console.log(`Accuracy:                    ${(accuracy * 100).toFixed(1)}% (${rows.filter((r) => r.ok).length}/${total})`);
  console.log(`Macro P/R (n>=3 classes=${macroClasses}): ${(macroPrecision * 100).toFixed(1)}% / ${(macroRecall * 100).toFixed(1)}%`);
  console.log(`Stability flipRate:          ${(flipRate * 100).toFixed(1)}% (runs=${runs})`);
  console.log(`KS confidence drift:         ${ksDrift.toFixed(3)} (max=${baseline.maxKsDrift})`);
  console.log(`droppedByReason:             ${JSON.stringify(droppedByReason)}`);
  console.log(`False OFFER/APPLIED/REJ:     ${falseOffer} / ${falseApplied} / ${falseRejected}`);
  console.log(`Auto-apply FP rate:          ${(autoFpRate * 100).toFixed(1)}% (${autoFalsePositives}/${autoApplied.length})`);

  const meanThoughts = thoughts.length ? thoughts.reduce((a, b) => a + b, 0) / thoughts.length : 0;
  const metrics: SuiteMetrics = { accuracy, macroPrecision, macroRecall, flipRate, meanThoughts, answered: thoughts.length, models: [...answeredBy] };

  if (rebaseline) {
    // Floors are never rewritten here (variance must not leak into a floor). Model ids and the confidence
    // histogram only come from live runs: a stub's fixed 0.92 confidences are not a distribution.
    const updated: ProvenanceBaseline = {
      ...baseline,
      evalVersion: EVAL_VERSION,
      promptVersion: PROMPT_VERSION,
      gitSha: currentGitSha(),
      runAt: new Date().toISOString(),
      ...(isLive ? { modelIds: activeModels, confidenceHistogram: confHist } : {}),
    };
    fs.writeFileSync(baselinePath, JSON.stringify(updated, null, 2) + '\n', 'utf-8');
    console.log(`[Eval] Rebaselined ${suite} (${baselinePath}) at gitSha=${updated.gitSha}`);
    return { passed: true, failures: [] };
  }

  const failures: string[] = [];
  if (total < baseline.minTotalCases) failures.push(`total ${total} < minTotalCases ${baseline.minTotalCases}`);
  if (accuracy < baseline.minAccuracy) failures.push(`accuracy ${accuracy.toFixed(3)} < ${baseline.minAccuracy}`);
  if (macroPrecision < baseline.minMacroPrecision) failures.push(`macroPrecision(n>=3) ${macroPrecision.toFixed(3)} < ${baseline.minMacroPrecision}`);
  if (macroRecall < baseline.minMacroRecall) failures.push(`macroRecall(n>=3) ${macroRecall.toFixed(3)} < ${baseline.minMacroRecall}`);
  if (falseOffer > baseline.maxFalseOffer) failures.push(`falseOffer ${falseOffer} > ${baseline.maxFalseOffer}`);
  if (falseApplied > baseline.maxFalseApplied) failures.push(`falseApplied ${falseApplied} > ${baseline.maxFalseApplied}`);
  if (falseRejected > baseline.maxFalseRejected) failures.push(`falseRejected ${falseRejected} > ${baseline.maxFalseRejected}`);
  if (autoFpRate > baseline.maxAutoApplyFalsePositiveRate) failures.push(`autoFpRate ${autoFpRate.toFixed(3)} > ${baseline.maxAutoApplyFalsePositiveRate}`);
  if (flipRate > baseline.maxFlipRate) failures.push(`flipRate ${flipRate.toFixed(3)} > ${baseline.maxFlipRate}`);
  if (ksDrift > baseline.maxKsDrift) failures.push(`ksDrift ${ksDrift.toFixed(3)} > ${baseline.maxKsDrift}`);

  return { passed: failures.length === 0, failures, metrics };
}

interface SuiteMetrics { accuracy: number; macroPrecision: number; macroRecall: number; flipRate: number; meanThoughts: number; answered: number; models: string[] }

/** Runs the suite once per thinking level and names the lowest level that clears every baseline floor. */
async function thinkingSweep(levels: string[], suites: EvalSuiteName[], runs: number): Promise<void> {
  const table: string[] = [];
  let pick: string | undefined;
  for (const level of levels) {
    process.env.GEMINI_THINKING_LEVEL = level;
    let ok = true;
    for (const s of suites) {
      const res = await runSuite(s, true, runs, false, true);
      const m = res.metrics!;
      // Above minimal, zero thought tokens means the level was silently ignored by the model
      const accepted = level === 'minimal' || m.meanThoughts > 0;
      ok = ok && res.passed && accepted;
      table.push(`${level.padEnd(8)} ${s.padEnd(8)} acc=${(m.accuracy * 100).toFixed(1)}% P=${(m.macroPrecision * 100).toFixed(1)}% R=${(m.macroRecall * 100).toFixed(1)}% flip=${(m.flipRate * 100).toFixed(1)}% thoughts=${m.meanThoughts.toFixed(0)} accepted=${accepted} model=${m.models.join('+') || 'none'} ${res.passed ? 'PASS' : `FAIL (${res.failures.join('; ')})`}`);
    }
    if (ok && !pick) pick = level;
  }
  console.log(`\n── Thinking-level sweep ──\n${table.join('\n')}`);
  console.log(pick ? `\n[Eval] Lowest level at/above baseline: ${pick} (ship it per model: GEMINI_THINKING_LEVELS=<model>=<level>, for the model shown in its rows)` : '\n[Eval] No level cleared the baseline');
}

(async () => {
  const isLive = process.argv.includes('--live');
  // A.1 Always emit verdictSource on line 1 so a stub run cannot masquerade as live
  console.log(`verdictSource: ${isLive ? 'live' : 'stub'}`);

  if (isLive && !isGeminiEnabled()) {
    console.error('Set GEMINI_API_KEY in backend/.env to run live evaluation (--live).');
    process.exit(1);
  }

  const suiteArg = (getArg('--suite') || 'tuning').toLowerCase();
  const suites: EvalSuiteName[] = suiteArg === 'all' ? ['tuning', 'heldout'] : suiteArg === 'heldout' ? ['heldout'] : ['tuning'];
  const runsArg = parseInt(getArg('--runs') || (isLive ? '3' : '1'), 10);
  const runs = Math.max(1, Number.isNaN(runsArg) ? 1 : runsArg);
  const rebaseline = process.argv.includes('--rebaseline');
  // The heldout floor is frozen from a real run only: a stub run would bake the stub's answers into it.
  if (rebaseline && suites.includes('heldout') && !isLive) {
    console.error('[Eval] Refusing --rebaseline on heldout without --live: heldout can only be rebaselined from a live run.');
    process.exit(1);
  }
  const levelsArg = getArg('--thinking-levels');
  if (levelsArg) {
    if (!isLive) {
      console.error('[Eval] --thinking-levels needs --live (the stub has no thinking).');
      process.exit(1);
    }
    await initDb('memory://');
    await thinkingSweep(levelsArg.split(',').map((l) => l.trim().toLowerCase()).filter(Boolean), suites, runs);
    await closeDb();
    return;
  }

  await initDb('memory://');
  const allFailures: string[] = [];

  for (const s of suites) {
    const res = await runSuite(s, isLive, runs, rebaseline);
    if (!res.passed) {
      allFailures.push(...res.failures.map((f) => `[${s}] ${f}`));
    }
  }

  await closeDb();

  if (allFailures.length) {
    console.error('\n[Eval] FAILED GATE:\n - ' + allFailures.join('\n - '));
    process.exit(1);
  }
  console.log('\n[Eval] PASSED GATE');
})();
