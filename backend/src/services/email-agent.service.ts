import { dbAll, dbRun, dbGet } from '../db/database';
import {
  extractPortalInfo,
  formatTenantName,
  extractExplicitAppliedDate,
  outcomeText,
  REJECTION_BODY_PATTERN,
  POSITION_FILLED_BODY_PATTERN,
  INTERVIEW_BODY_PATTERN,
} from '../utils/workday-patterns';
import { parseEmail, extractEmailMetadata, stripHtml } from './parser.service';
import { classifyEmailEvent, isGeminiEnabled, ClassifierUnavailable, PROMPT_VERSION, Verdict, reassembleEmailBody } from './gemini-classifier.service';
import { applyEvidence, Evidence, REVIEW_CONFIDENCE } from './evidence.service';
import { stripQuotedReply } from './parser.service';

export type TargetApplicationStatus =
  | 'applied'
  | 'screening'
  | 'interview'
  | 'interviewed'
  | 'assessment'
  | 'offer'
  | 'rejected'
  | 'position_filled';

export interface AgentEmailAnalysis {
  isJobRelated: boolean;
  companyName: string;
  jobTitle: string;
  requisitionId?: string;
  appliedDateMentioned?: string;
  targetStatus: TargetApplicationStatus;
  confidence: number;
  reasoning: string;
  keySnippet: string;
  actionRequired: boolean;
  nextStep?: string;
}

export interface AgentSyncResult {
  totalAnalyzed: number;
  appsMoved: number;
  appsCreated: number;
  datesCorrected: number;
  titlesUpgraded: number;
  geminiEnabled: boolean;
  geminiAnalyzed: number;
  geminiCached: number;
  breakdown: Record<string, number>;
  reviewQueued: number;
  geminiDeferred: number;
  actions: Array<{
    applicationId: string;
    companyName: string;
    jobTitle: string;
    previousStatus: string;
    newStatus: string;
    reasoning: string;
    emailSubject: string;
    emailDate: string;
    source?: 'rules' | 'gemini' | 'gemini-cache';
  }>;
}

// ── Contextual Pattern Definitions ──────────────────────────────

/**
 * Strips out corporate legal boilerplate, fraud warnings, anti-bribery notices,
 * and assessment monitoring disclaimers that frequently contain words like
 * "job offer", "offer of employment", "formal offer" in a negative or non-binding context.
 */
export function stripEmailBoilerplate(text: string): string {
  let cleaned = text;

  // 1. Cut off at legal disclaimer stating "unless a formal offer..." or "nothing contained in this email..."
  cleaned = cleaned.replace(/(?:\*?\s*please\s+(?:take\s+)?note,?\s*that,?\s*)?unless\s+(?:there\s+is\s+|a\s+)?formal\s+(?:employment\s+)?offer[\s\S]*$/i, '');
  cleaned = cleaned.replace(/nothing\s+contained\s+in\s+this\s+email[\s\S]*?shall\s+be\s+(?:considered|construed)\s+as\s+an?\s+offer[\s\S]*$/i, '');
  cleaned = cleaned.replace(/shall\s+not\s+(?:be\s+assumed\s+or\s+treated\s+to\s+be\s+as\s+a\s+commitment\s+or\s+)?(?:by\s+itself\s+)?(?:create|constitute)\s+an?\s+offer[\s\S]*$/i, '');
  cleaned = cleaned.replace(/does\s+not\s+(?:by\s+itself\s+)?(?:create|constitute)\s+an?\s+offer\s+of\s+employment[\s\S]*$/i, '');
  cleaned = cleaned.replace(/does\s+not\s+constitute\s+a\s+contract\s+or\s+offer\s+of\s+employment[\s\S]*$/i, '');

  // 2. Cut off at recruitment fraud warning ("has not authorized any agency...", "demand money...", etc.)
  cleaned = cleaned.replace(/(?:[A-Za-z\s]+)\s+has\s+not\s+authorized\s+any\s+agency[\s\S]*$/i, '');
  cleaned = cleaned.replace(/(?:demand|collect|require)\s+money[\s\S]*?(?:in\s+return\s+for|in\s+exchange\s+for)\s+a\s+job\s+offer[\s\S]*$/i, '');
  cleaned = cleaned.replace(/beware\s+of\s+(?:fraudulent\s+)?job\s+offers[\s\S]*$/i, '');

  // 3. Cut off at audit/recording notice ("At Accenture, all assessments and interview(s) are recorded...")
  cleaned = cleaned.replace(/At\s+[A-Za-z\s]+,\s*all\s+assessments\s+and\s+interview(?:s)?\s+are\s+recorded[\s\S]*$/i, '');

  // 4. Cut off at social/footer links & privacy statement
  cleaned = cleaned.replace(/Stay\s+Connected\s+LEARN\s+MORE\s+ABOUT[\s\S]*$/i, '');
  cleaned = cleaned.replace(/[A-Za-z\s]+\s+is\s+committed\s+to\s+keeping\s+your\s+personal\s+data\s+secure[\s\S]*$/i, '');

  // 5. Cut off confidentiality notices
  cleaned = cleaned.replace(/(?:This\s+email\s+and\s+any\s+files\s+transmitted\s+with\s+it\s+are\s+confidential)[\s\S]*$/i, '');

  return cleaned.trim();
}

const STATUS_SIGNAL_RE = /\b(not moving forward|regret to inform|not selected|no longer under consideration|position has been filled|role closed|requisition closed|pleased to offer|delighted to offer|offer letter|invite you to (?:an? )?interview|interview scheduled|coding assessment|online assessment)\b/i;

/**
 * 4.5 Counter-extract after stripEmailBoilerplate / stripQuotedReply:
 * if stripping accidentally removed a sentence bearing a real status keyword, re-inject it
 * as an explicitly labelled line so validateVerdict() can verify the exact quote.
 */
export function counterExtractAfterStrip(rawBeforeStrip: string, strippedText: string): string {
  const unquotedTailRemoved = rawBeforeStrip
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((line) => {
      if (!line || line.startsWith('>')) return false;
      if (/^On .+ wrote:$/i.test(line)) return false;
      if (!STATUS_SIGNAL_RE.test(line)) return false;
      return !strippedText.toLowerCase().includes(line.toLowerCase().slice(0, 40));
    });
  if (!unquotedTailRemoved.length) return strippedText;
  const unique = [...new Set(unquotedTailRemoved)].slice(0, 3);
  return `${strippedText}\n\n[Counter-extracted status signal]: ${unique.join(' | ')}`.trim();
}

// Position Closed / Cancelled patterns
const POSITION_FILLED_PATTERNS = [
  /\b(?:position|role|requisition|opening) has (?:now |since )?been (?:filled|closed|canceled|cancelled|withdrawn)\b/i,
  /\bno longer recruiting for this (?:role|position|opening)\b/i,
  /\b(?:recently |have )filled this position\b/i,
  /\b(?:interview|skillinterview) (?:for the role of .*)?is now (?:cancelled|canceled)\b/i,
  /\bwe have (?:now |since )?closed this (?:position|role|requisition)\b/i,
  /\bdecided to (?:cancel|close|freeze) (?:this|the) (?:role|position|requisition)\b/i,
  /\bnot moving forward with this requisition\b/i,
  /\bposition is no longer open\b/i,
  /\bposition has been placed on hold\b/i,
];

// Rejection patterns
const REJECTION_PATTERNS = [
  /\bwe regret to inform you\b/i,
  /\bcannot proceed with your candidature\b/i,
  /\bnot (?:able )?to proceed with your (?:application|candidature)\b/i,
  /\bwill not be proceeding with your (?:application|candidacy)\b/i,
  /\bunfortunately.{0,40}(?:not (?:be )?moving|not selected|unable to|cannot)\b/i,
  /\bnot (?:been )?selected (?:for|to|as)\b/i,
  /\bhave not been selected\b/i,
  /\bwere not selected\b/i,
  /\bdid not meet the (?:minimum )?requirements\b/i,
  /\bdecided to move forward with other candidates\b/i,
  /\bproceeding with other candidates\b/i,
  /\bunsuccessful in your application\b/i,
  /\bno longer under consideration\b/i,
  /\bunable to extend (?:further )?consideration\b/i,
];

// Strict, high-precision Offer patterns
const OFFER_PATTERNS = [
  /\b(?:pleased|delighted|thrilled|excited|happy) to (?:offer|extend (?:you )?(?:an? )?offer|make you an offer)\b/i,
  /\bwe are (?:pleased|delighted|proud) to offer you\b/i,
  /\bformal offer of (?:employment|internship)\b/i,
  /\bofficial (?:job |employment )?offer letter\b/i,
  /\battached is your (?:formal )?offer\b/i,
  /\bplease find (?:your|attached) (?:the )?(?:job |formal |employment )?offer\b/i,
  /\bcongratulations.{0,40}(?:we are offering you|extending an offer|receive(?:d)? an offer)\b/i,
  /\byour offer letter (?:is|has been) (?:attached|generated|ready|issued)\b/i,
  /\baccept (?:or decline )?your (?:job |employment )?offer\b/i,
  /\bwelcome to the team!?(?:\s|$)/i,
];

// Disqualifiers for offer (prevents legal boilerplate, news, advice, or negative context)
const OFFER_DISQUALIFIERS = [
  /unless (?:there is |a )?formal offer/i,
  /not (?:by itself )?(?:create|constitute|be considered) an? offer/i,
  /shall not be assumed or treated to be as a commitment or an offer/i,
  /does not constitute a contract or offer/i,
  /in return for a (?:job )?offer/i,
  /in exchange for a (?:job )?offer/i,
  /both before an offer is extended/i,
  /both before and offer is extended/i,
  /prior to an offer being extended/i,
  /beware of (?:fraudulent )?(?:job )?offers/i,
  /demand money.{0,40}offer/i,
  /without ever receiving a (?:formal )?offer/i,
  /not able to offer|unable to offer|cannot offer|won't be able to offer/i,
];

// "Had an interview" / Completed interview patterns (sent AFTER an interview took place)
const HAD_INTERVIEW_PATTERNS = [
  /\byour interview (?:is|has been) (?:complete|completed|submitted)\b/i,
  /\bthank you for (?:taking the time to )?(?:attend|participate in|interview with us|meeting with us|speaking with us)\b/i,
  /\bthank you for (?:your time|interviewing) (?:today|yesterday|earlier)\b/i,
  /\bhope you enjoyed (?:meeting|speaking with) (?:our team|us|the team)\b/i,
  /\bfollowing up on (?:our|your) (?:interview|conversation|discussion) (?:today|earlier)\b/i,
  /\bafter (?:our|your) interview\b/i,
  /\bfeedback (?:from|on|regarding) (?:your|our) interview\b/i,
  /\bfinishing the (?:ai )?interview\b/i,
  /\bcompleted your (?:ai |video |technical )?interview\b/i,
  /\bpost.?interview\b/i,
];

// Forward-looking Interview Invitation patterns (upcoming interview)
const INTERVIEW_INVITE_PATTERNS = [
  /\binterview (?:invite|invitation|request)\b/i,
  /\binvitation to (?:an? )?interview\b/i,
  /\bpleased to invite you (?:to|for) an? (?:interview|round)\b/i,
  /\blike to invite you (?:to|for) an? (?:interview|chat|discussion)\b/i,
  /\b(?:schedule|book) (?:your|an?) interview\b/i,
  /\btime to schedule your interview\b/i,
  /\bselected for (?:an?|the) interview\b/i,
  /\bshortlisted for (?:an?|the) interview\b/i,
  /\btechnical (?:interview|round|discussion)\b/i,
  /\bmanagerial (?:interview|round)\b/i,
  /\binterview has been (?:successfully )?scheduled\b/i,
  /\blooking forward to (?:your|our) interview\b/i,
  /\bnext round of interviews\b/i,
  /\bexpired interview slots|update your availability so we can schedule an interview\b/i,
  /calendly\.com\/|goodtime\.io\/|hirevue\.com\/|zoom\.us\/j\/|teams\.microsoft\.com\/l\/meetup/i,
];

// Assessment patterns (coding test, cognitive test, HackerRank, etc.)
const ASSESSMENT_PATTERNS = [
  /\b(?:online|coding|technical|skills?|cognitive|aptitude) assessment\b/i,
  /\baptitude.{0,25}assessment\b/i,
  /\binvitation to .{0,50}(?:assessment|casestudy|case study)\b/i,
  /\binvite to submit .{0,30}(?:casestudy|case study|assignment|test)\b/i,
  /\bassessment credential/i,
  /\bparticipation confirmation in assessments\b/i,
  /\b(?:online|coding|technical) test\b/i,
  /\bcoding challenge\b/i,
  /\bhackerrank\s+(?:test|assessment|challenge|coding|invite|invitation)\b/i,
  /\bcodility\s+(?:test|assessment|challenge|invite|invitation)\b/i,
  /\bshl assessment\b/i,
  /\bhirevue assessment\b/i,
  /\bpymetrics\s+(?:assessment|games?|test|invite)\b/i,
  /\bmettl\s+(?:assessment|test|invite)\b/i,
  /\btake.?home (?:test|assignment|project|challenge)\b/i,
  /\bwelcome to amazon assessments\b/i,
  /\breminder to complete your (?:amazon )?assessment\b/i,
  /\bcomplete your assessment\b/i,
  /\binvitation to complete (?:an?|the|your) assessment\b/i,
  /\bassessment link\b/i,
];

// Screening patterns (recruiter review, initial screen, phone chat)
const SCREENING_PATTERNS = [
  /\bapplication.{0,20}under.{0,10}review\b/i,
  /\breviewing (?:your )?application\b/i,
  /\breviewing resumes?\b/i,
  /\bcurrently reviewing\b.*\b(?:hiring manager|resumes|applications)\b/i,
  /\brecruiter (?:phone|screening|call)\b/i,
  /\bphone screen\b/i,
  /\bquick 15-minute\b/i,
  /\bpreliminary (?:screening|call|chat)\b/i,
  /\bunder consideration\b/i,
  /\bnext steps (?:with|for|regarding) your application\b/i,
  /\bprofile is being reviewed\b/i,
];

// Application submission confirmation
const APPLIED_PATTERNS = [
  /\bthank.?you (?:for )?(?:apply|applying|application|interest)\b/i,
  /\bthanks for (?:apply|applying|your application)\b/i,
  /\bapplication (?:received|submitted|confirmation|acknowledgment|success)\b/i,
  /\bkeep track of your application\b/i,
  /\bwe (?:have )?received your application\b/i,
  /\bsuccessfully submitted\b/i,
  /\bconfirming your application\b/i,
];

// Non-job patterns to ignore (newsletters, job alerts, promos, verification codes, drafts)
const NON_JOB_PATTERNS = [
  /\bone-time pass(?:code|word)|\botp\b|verification code|verify your email|verify your candidate account|reset your password|login verification|security code/i,
  /\bsecurity alert\b|\bsecurity notice\b|\bpricing update\b|confirm your .*email address/i,
  /\bjob alert|jobs matching your preferences|new jobs posted|recommended jobs|jobs you may be interested in|daily job alert|\b\d+\+\s*new job\(s\)|new job opportunities|career postings alert|immediate requirement for|\bapply now\b|applications invited/i,
  /\bcompete in weekly contest|webinar|hackathon by|join discord|black friday|cyber monday|white friday|sale ends\b/i,
  /\bcontinue to apply for the job\b|\bwe saved a draft of your job application\b/i,
  /\bweekly digest\b|\bcan you give me a testimonial\b|\bpre-placement interviews\b|\blakh\b|\bhiring challenge: your assessment is live\b|\bis live! have you attempted your assessment yet\b/i,
  /^(?:re|fwd?|fw):.*@(?:gmail|yahoo|outlook|hotmail)\./i,
  /jobalerts-noreply@linkedin\.com|newsletters-noreply@linkedin\.com|recommendationnc@naukri\.com|noreply@njoyn\.com|jobs2web\.com|match\.indeed\.com/i,
  /donotreply@tryhackme|info\.paperpal|e\.udemymail\.com|leetcode\.com|hackerearth\.com|beehiiv\.com|substack\.com|no-reply@lablab\.build|noreply@medium\.com|noreply@glassdoor\.com|noreply@unstop\.news|noreply@wfglobal\.org|no-reply@render\.com|accounts\.google\.com|CloudPlatform-noreply@google\.com|noreply@github\.com|welcome@supabase\.com|streaks@chess\.com|noreply@codingame\.com|DoNotReply@acciojob\.com|kickresume\.com|coursecareers\.com|comptia\.org|pinterest\.com|devinterview\.ai|codecademy\.com/i,
];

const AGENT_BATCH_CONCURRENCY = Math.max(1, parseInt(process.env.AGENT_BATCH_CONCURRENCY || '2', 10) || 2);
let batchActiveCount = 0;
const batchWaiters: Array<() => void> = [];

/** Global semaphore capping concurrent batch classifier calls (§33) without starving interactive calls. */
async function withBatchConcurrency<T>(fn: () => Promise<T>): Promise<T> {
  // The releasing call hands its slot straight to the next waiter (count unchanged), so a newcomer
  // arriving between release and wake-up can never squeeze past the cap.
  if (batchActiveCount >= AGENT_BATCH_CONCURRENCY) await new Promise<void>((resolve) => batchWaiters.push(resolve));
  else batchActiveCount++;
  try {
    return await fn();
  } finally {
    const next = batchWaiters.shift();
    if (next) next();
    else batchActiveCount--;
  }
}

export class EmailContextAgent {
  /**
   * Understands the full context and discourse of a single email message.
   */
  public analyze(email: {
    subject: string;
    sender: string;
    bodyText: string;
    receivedAt: string;
  }): AgentEmailAnalysis {
    const subject = email.subject || '';
    const rawBody = email.bodyText || '';
    const bodyClean = outcomeText(stripEmailBoilerplate(rawBody));
    const fullText = `${subject}\n${bodyClean}`;

    // 1. Is it job related?
    const isNonJob = NON_JOB_PATTERNS.some((p) => p.test(subject) || p.test(email.sender) || p.test(rawBody.slice(0, 600))) ||
      (/^(?:re|fwd?|fw):/i.test(subject) && /@(?:gmail|yahoo|outlook|hotmail)\./i.test(email.sender));
    if (isNonJob) {
      return {
        isJobRelated: false,
        companyName: '',
        jobTitle: '',
        targetStatus: 'applied',
        confidence: 0,
        reasoning: 'Non-job notification (newsletter, security code, or alert)',
        keySnippet: '',
        actionRequired: false,
      };
    }

    // 2. Extract standard parsed fields (and fallback metadata for custom no-reply emails)
    const parsed = parseEmail({
      id: 'agent_eval',
      threadId: '',
      subject,
      sender: email.sender,
      receivedAt: email.receivedAt,
      bodyText: rawBody,
      bodyHtml: '',
      labelIds: [],
    });

    const fallbackMeta = !parsed ? extractEmailMetadata(subject, email.sender, rawBody) : null;
    const companyName = parsed?.companyName || fallbackMeta?.companyName || 'Unknown Company';
    const jobTitle = parsed?.jobTitle || fallbackMeta?.jobTitle || 'Position Applied';
    const requisitionId = parsed?.requisitionId || fallbackMeta?.requisitionId;
    const appliedDateMentioned = extractExplicitAppliedDate(fullText, email.receivedAt);

    // 3. Contextual Decision Engine (evaluating against user's 8 statuses)
    let targetStatus: TargetApplicationStatus = 'applied';
    let confidence = 0.5;
    let reasoning = 'Application received acknowledgment';
    let keySnippet = subject;
    let actionRequired = false;
    let nextStep: string | undefined;

    // Negative outcomes (Position Closed & Rejection) checked with high precision
    const posFilledMatch =
      POSITION_FILLED_PATTERNS.find((p) => p.test(bodyClean)) ||
      (POSITION_FILLED_BODY_PATTERN.test(bodyClean) ? POSITION_FILLED_BODY_PATTERN : null) ||
      (/position has been filled|role has been filled|opening has been closed/i.test(subject) ? /position has been filled|role has been filled|opening has been closed/i : null);

    const rejectionMatch =
      REJECTION_PATTERNS.find((p) => p.test(bodyClean)) ||
      (REJECTION_BODY_PATTERN.test(bodyClean) ? REJECTION_BODY_PATTERN : null) ||
      (/not (?:been )?selected|unsuccessful in your application/i.test(subject) ? /not (?:been )?selected|unsuccessful in your application/i : null);

    // ── Tier 1: Affirmative Verified Offer of Employment ──
    const rawOfferMatch = OFFER_PATTERNS.find((p) => p.test(subject) || p.test(bodyClean));
    const isDisqualifiedOffer = OFFER_DISQUALIFIERS.some((p) => p.test(subject) || p.test(rawBody));
    const isRealOffer = rawOfferMatch && !isDisqualifiedOffer && !posFilledMatch && !rejectionMatch;

    if (isRealOffer) {
      targetStatus = 'offer';
      confidence = 0.98;
      reasoning = 'Formal job/internship offer extended';
      keySnippet = extractSnippetAround(bodyClean, rawOfferMatch!) || subject;
      actionRequired = true;
      nextStep = 'Review offer details and deadlines';
    }

    // ── Tier 2: Position Filled / Requisition Closed ──
    else if (posFilledMatch) {
      targetStatus = 'position_filled';
      confidence = 0.96;
      reasoning = 'Position or requisition was closed / cancelled by employer';
      keySnippet = extractSnippetAround(bodyClean, posFilledMatch) || subject;
    }

    // ── Tier 3: Rejection / Candidate Not Selected ──
    else if (rejectionMatch) {
      targetStatus = 'rejected';
      confidence = 0.96;
      reasoning = 'Candidate not selected / application declined by employer';
      keySnippet = extractSnippetAround(bodyClean, rejectionMatch) || subject;
    }

    // ── Tier 4: "Had an interview" (Completed interview) ──
    else if (HAD_INTERVIEW_PATTERNS.some((p) => p.test(fullText))) {
      const match = HAD_INTERVIEW_PATTERNS.find((p) => p.test(fullText))!;
      targetStatus = 'interviewed';
      confidence = 0.92;
      reasoning = 'Interview has been completed / post-interview follow-up';
      keySnippet = extractSnippetAround(fullText, match) || subject;
    }

    // ── Tier 5: Interview Invitation / Scheduled ──
    else if (INTERVIEW_INVITE_PATTERNS.some((p) => p.test(fullText)) || INTERVIEW_BODY_PATTERN.test(bodyClean)) {
      const match = INTERVIEW_INVITE_PATTERNS.find((p) => p.test(fullText)) || INTERVIEW_BODY_PATTERN;
      targetStatus = 'interview';
      confidence = 0.92;
      reasoning = 'Invitation to schedule or attend an interview';
      keySnippet = extractSnippetAround(fullText, match) || subject;
      actionRequired = true;
      nextStep = 'Schedule or prepare for interview';
    }

    // ── Tier 6: Assessment / Online Test ──
    else if (ASSESSMENT_PATTERNS.some((p) => p.test(fullText))) {
      const match = ASSESSMENT_PATTERNS.find((p) => p.test(fullText))!;
      targetStatus = 'assessment';
      confidence = 0.90;
      reasoning = 'Online assessment or coding challenge invitation';
      keySnippet = extractSnippetAround(fullText, match) || subject;
      actionRequired = true;
      nextStep = 'Complete online assessment before deadline';
    }

    // ── Tier 7: Screening / Under Review ──
    else if (SCREENING_PATTERNS.some((p) => p.test(fullText))) {
      const match = SCREENING_PATTERNS.find((p) => p.test(fullText))!;
      targetStatus = 'screening';
      confidence = 0.85;
      reasoning = 'Application is actively under review / recruiter screening phase';
      keySnippet = extractSnippetAround(fullText, match) || subject;
    }

    // ── Tier 8: Explicit Applied Confirmation or Known Parsed App Email ──
    else if (parsed || APPLIED_PATTERNS.some((p) => p.test(fullText))) {
      targetStatus = 'applied';
      confidence = 0.80;
      reasoning = 'Application submitted and acknowledged';
      keySnippet = subject;
    }

    // If neither parseEmail nor any job-application contextual signal matched, ignore noise
    else {
      return {
        isJobRelated: false,
        companyName,
        jobTitle,
        requisitionId,
        targetStatus: 'applied',
        confidence: 0,
        reasoning: 'Not an active job application status email',
        keySnippet: '',
        actionRequired: false,
      };
    }

    return {
      isJobRelated: true,
      companyName,
      jobTitle,
      requisitionId,
      appliedDateMentioned,
      targetStatus,
      confidence,
      reasoning,
      keySnippet: keySnippet.slice(0, 200).trim(),
      actionRequired,
      nextStep,
    };
  }

  /**
   * Decides whether an email should be evaluated by Gemini in hybrid or full mode.
   */
  private isHardNonJob(subject: string, sender: string, rawBody: string): boolean {
    return (
      NON_JOB_PATTERNS.some((p) => p.test(subject) || p.test(sender) || p.test(rawBody.slice(0, 600))) ||
      (/^(?:re|fwd?|fw):/i.test(subject) && /@(?:gmail|yahoo|outlook|hotmail)\./i.test(sender))
    );
  }

  private shouldUseGemini(
    ruleAnalysis: AgentEmailAnalysis,
    email: { subject: string; sender: string; bodyText: string },
    mode: 'hybrid' | 'full',
  ): boolean {
    if (this.isHardNonJob(email.subject || '', email.sender || '', email.bodyText || '')) {
      return false;
    }
    if (mode === 'full') return true;

    // Hybrid mode: invoke Gemini when rule engine is uncertain or sees custom no-reply / unknown company/role
    const isNoReplySender = /no.?reply|donotreply|do-not-reply|noreply/i.test(email.sender || '');
    if (!ruleAnalysis.isJobRelated) return true;
    if (ruleAnalysis.companyName === 'Unknown Company') return true;
    if (ruleAnalysis.jobTitle === 'Position Applied' && ruleAnalysis.targetStatus !== 'applied') return true;
    if (isNoReplySender && ruleAnalysis.confidence <= 0.85) return true;
    return false;
  }

  /**
   * Loads stored emails while auto-healing any corrupted TOAST body_text pointer
   * so one damaged row never aborts the entire agent run.
   */
  private async loadEmailsSafely(userId: string, scope: 'all' | 'unprocessed' | 'mismatches'): Promise<any[]> {
    const whereClause =
      scope === 'unprocessed'
        ? 'WHERE user_id = ? AND (parsed = FALSE OR agent_analyzed_at IS NULL)'
        : 'WHERE user_id = ?';
    try {
      return await dbAll<any>(`SELECT * FROM email_messages ${whereClause} ORDER BY COALESCE(internal_date, received_at) ASC`, [userId]);
    } catch (err: any) {
      if (!/toast|missing chunk/i.test(err?.message || '')) throw err;
      console.warn('[EmailContextAgent] Detected damaged TOAST body_text row(s); quarantining with body_damaged=1...');
      const metaRows = await dbAll<any>(
        `SELECT id, user_id, gmail_message_id, thread_id, application_id, subject, sender, received_at, internal_date, internal_date_source, auth_tier, body_tail, body_split, body_lost, parsed, agent_analysis_json, agent_analyzed_at, created_at
         FROM email_messages ${whereClause} ORDER BY COALESCE(internal_date, received_at) ASC`,
        [userId],
      );
      for (const row of metaRows) {
        try {
          const bodyRow = await dbGet<{ body_text: string | null }>('SELECT body_text FROM email_messages WHERE id = ?', [row.id]);
          row.body_text = bodyRow?.body_text || '';
        } catch {
          row.body_text = '';
          // 4.10 Quarantine without clearing body_text so Gmail refetch can repair
          await dbRun('UPDATE email_messages SET body_damaged = TRUE WHERE id = ? AND user_id = ?', [row.id, userId]).catch(() => {});
        }
      }
      return metaRows;
    }
  }

  /**
   * Reads all stored emails, applies hybrid local rules + Gemini LLM structured classification,
   * and moves applications to their accurate statuses.
   */
  public async runOnStoredEmails(
    userId: string,
    options: {
      scope?: 'all' | 'unprocessed' | 'mismatches';
      dryRun?: boolean;
      mode?: 'hybrid' | 'full';
      maxGeminiCalls?: number;
      refreshCache?: boolean;
    } = {},
  ): Promise<AgentSyncResult> {
    const scope = options.scope || 'all';
    const dryRun = !!options.dryRun;
    const mode: 'hybrid' | 'full' = options.mode || (process.env.GEMINI_MODE === 'full' ? 'full' : 'hybrid');
    const maxGeminiCalls = options.maxGeminiCalls ?? 40;
    const geminiActive = isGeminiEnabled();

    console.log(
      `[EmailContextAgent] Starting agent run for user ${userId} (scope: ${scope}, dryRun: ${dryRun}, gemini: ${geminiActive ? mode : 'disabled'})...`,
    );

    const emails = await this.loadEmailsSafely(userId, scope);
    const userApps = await dbAll<any>(
      'SELECT id, company_name, job_title, requisition_id, status FROM applications WHERE user_id = ?',
      [userId],
    );

    const result: AgentSyncResult = {
      totalAnalyzed: emails.length,
      appsMoved: 0,
      appsCreated: 0,
      datesCorrected: 0,
      titlesUpgraded: 0,
      geminiEnabled: geminiActive,
      geminiAnalyzed: 0,
      geminiCached: 0,
      breakdown: {},
      reviewQueued: 0,
      geminiDeferred: 0,
      actions: [],
    };

    const now = new Date().toISOString();
    let geminiDown = false;

    // Low-confidence verdicts are collected here; at least one per batch is sampled for audit (§6).
    const drops: Evidence[] = [];
    for (const em of emails) {
      const effectiveReceivedAt = em.internal_date || em.received_at;
      // 25 When body_lost=TRUE (missing Gmail refetch), classify from subject, sender, and any preserved portal URLs
      const assembled = em.body_lost
        ? `[body_lost] ${(em.body_text || '').match(/https?:\/\/\S+/g)?.join(' ') || ''}`.trim()
        : reassembleEmailBody(em.body_text, em.body_tail, em.body_split);
      const body = stripQuotedReply(assembled);
      if (this.isHardNonJob(em.subject || '', em.sender || '', body)) {
        if (!dryRun) await dbRun('UPDATE email_messages SET agent_analyzed_at = ? WHERE id = ? AND user_id = ?', [now, em.id, userId]);
        continue;
      }
      const ruleAnalysis = this.analyze({ subject: em.subject, sender: em.sender, bodyText: body, receivedAt: effectiveReceivedAt });

      // Cached verdict from the current prompt version, else ask the model (judgement, not keywords)
      let verdict: Verdict | null = null;
      let source: 'gemini' | 'gemini-cache' = 'gemini';
      try {
        const cached = em.agent_analysis_json ? JSON.parse(em.agent_analysis_json) : null;
        if (cached?.promptVersion === PROMPT_VERSION && !options.refreshCache) { verdict = cached; source = 'gemini-cache'; result.geminiCached++; }
      } catch { /* old or broken cache: re-classify */ }

      if (!verdict) {
        const needsModel = this.shouldUseGemini(ruleAnalysis, { subject: em.subject || '', sender: em.sender || '', bodyText: body }, mode);
        if (!needsModel) {
          // The rule-based email pipeline (parser) already handled this one
          if (!dryRun) await dbRun('UPDATE email_messages SET agent_analyzed_at = ? WHERE id = ?', [now, em.id]);
          continue;
        }
        if (!geminiActive || geminiDown || result.geminiAnalyzed >= maxGeminiCalls) {
          result.geminiDeferred++; // stays unprocessed; retried on the next run, never guessed
          continue;
        }
        const hintCompany = ruleAnalysis.companyName !== 'Unknown Company' ? ruleAnalysis.companyName.toLowerCase() : '';
        try {
          const strippedForModel = counterExtractAfterStrip(body, outcomeText(stripEmailBoilerplate(body)));
          verdict = await withBatchConcurrency(() =>
            classifyEmailEvent({
              userId,
              subject: em.subject || '',
              sender: em.sender || '',
              receivedAt: effectiveReceivedAt,
              bodyText: strippedForModel,
              bodySplit: Boolean(em.body_split),
              priority: 'batch',
              trackedApps: userApps
                .filter((a) => !hintCompany || (a.company_name || '').toLowerCase().includes(hintCompany))
                .slice(0, 8)
                .map((a) => ({ companyName: a.company_name, jobTitle: a.job_title, requisitionId: a.requisition_id, status: a.status })),
            }),
          );
        } catch (err) {
          if (err instanceof ClassifierUnavailable) {
            geminiDown = true;
            result.geminiDeferred++;
            console.warn('[EmailContextAgent] Model unavailable; remaining emails wait for the next run:', err.message);
            continue;
          }
          throw err;
        }
        result.geminiAnalyzed++;
        if (!verdict) { result.geminiDeferred++; continue; }
        if (!dryRun) {
          await dbRun('UPDATE email_messages SET agent_analysis_json = ?, agent_analyzed_at = ?, parsed = TRUE WHERE id = ? AND user_id = ?', [JSON.stringify(verdict), now, em.id, userId]);
        }
      }

      if (!verdict.isJobRelated) continue;
      result.breakdown[verdict.event] = (result.breakdown[verdict.event] || 0) + 1;
      if (dryRun) continue;

      const company = verdict.company || (ruleAnalysis.companyName !== 'Unknown Company' ? ruleAnalysis.companyName : undefined);
      const ev: Evidence = {
        source: 'agent',
        sourceId: em.id,
        event: verdict.event,
        company,
        jobTitle: verdict.jobTitle,
        requisitionId: verdict.jobId,
        threadId: em.thread_id || undefined,
        applicationId: undefined,
        occurredAt: verdict.eventDate && verdict.eventDate <= effectiveReceivedAt.slice(0, 10) ? `${verdict.eventDate}T12:00:00.000Z` : effectiveReceivedAt,
        appliedAt: verdict.appliedDate && verdict.appliedDate <= effectiveReceivedAt.slice(0, 10) ? `${verdict.appliedDate}T12:00:00.000Z` : undefined,
        confidence: verdict.confidence,
        evidence: verdict.evidence.map((e) => e.text).join(' · '),
        reason: verdict.downgraded ? `${verdict.reason} [${verdict.downgraded}]` : verdict.reason,
        modelVersion: `${verdict.model}/${verdict.promptVersion}`,
        subject: em.subject,
        internalDateSource: em.internal_date_source || 'gmail',
        authTier: em.auth_tier || undefined,
      };
      const r = await applyEvidence(userId, { ...ev, sampleDropForAudit: false });
      if (r.result === 'ignored' && verdict.confidence < REVIEW_CONFIDENCE) drops.push(ev); // the batch samples drops below

      if (r.result === 'review_required') { result.reviewQueued++; continue; }
      if (r.applicationId) {
        await dbRun('UPDATE email_messages SET application_id = COALESCE(application_id, ?) WHERE id = ?', [r.applicationId, em.id]);
        // The agent settled this email, so any open "is this an offer?" question from the rules is answered
        await dbRun(`UPDATE review_items SET status = 'resolved', resolution = 'agent', resolved_at = ? WHERE user_id = ? AND source = 'email' AND source_id = ? AND status = 'open'`, [now, userId, em.id]);
      }
      if (r.result === 'created') result.appsCreated++;
      if (r.statusChanged && r.result !== 'created') result.appsMoved++;
      if (r.result === 'created' || r.statusChanged) {
        result.actions.push({
          applicationId: r.applicationId!,
          companyName: company || '',
          jobTitle: verdict.jobTitle || 'Position Applied',
          previousStatus: r.previousStatus || 'untracked',
          newStatus: r.newStatus || '',
          reasoning: verdict.reason,
          emailSubject: em.subject,
          emailDate: em.received_at,
          source,
        });
      }
    }

    const sampleCount = drops.length ? Math.max(1, Math.ceil(0.05 * drops.length)) : 0;
    for (const ev of [...drops].sort(() => Math.random() - 0.5).slice(0, sampleCount)) {
      await applyEvidence(userId, { ...ev, sampleDropForAudit: true });
    }

    console.log(
      `[EmailContextAgent] Completed: ${result.appsMoved} moved, ${result.appsCreated} created, ${result.reviewQueued} sent to review, ${result.geminiDeferred} deferred (Gemini: ${result.geminiAnalyzed} new, ${result.geminiCached} cached).`,
    );
    return result;
  }
}

export function isCorruptedOrPlaceholderTitle(title?: string | null, companyName?: string | null): boolean {
  const t = (title || '').trim();
  if (!t) return true;
  const lower = t.toLowerCase();
  if (lower === 'position applied' || lower === 'unknown position' || lower === 'job title' || lower.includes('position applied')) return true;
  if (/,\s*[A-Z][a-zA-Z]{2,}$/.test(t)) return true; // Greeting artifact: "Siemens Gamesa Renewable Energy, Venkatvishaal"
  if (/\s+(?:we will not|after careful|our talent)\b|\s+\./i.test(t)) return true;
  const companyFirstWord = (companyName || '').trim().toLowerCase().split(/\s+/)[0];
  if (companyFirstWord && companyFirstWord.length >= 4 && lower.startsWith(companyFirstWord)) return true;
  if (/^[A-Z][a-z]{4,}\s+[A-Z](?:\s+[A-Z])?$/.test(t)) return true; // Personal initials name artifact: "Venkatvishaal T S"
  return false;
}

const STATUS_DISPLAY_NAMES: Record<TargetApplicationStatus, string> = {
  applied: 'Applied',
  screening: 'Screening',
  interview: 'Interview',
  interviewed: 'Had an interview',
  assessment: 'Assessment',
  offer: 'Offer',
  rejected: 'Rejected',
  position_filled: 'Position Filled',
};

function extractSnippetAround(text: string, pattern: RegExp, radius = 80): string {
  const m = text.match(pattern);
  if (!m || m.index === undefined) return '';
  const start = Math.max(0, m.index - 20);
  const end = Math.min(text.length, m.index + m[0].length + radius);
  return text.slice(start, end).replace(/\s+/g, ' ');
}

export const emailContextAgent = new EmailContextAgent();
