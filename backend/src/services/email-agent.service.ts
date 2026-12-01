import { dbAll, dbRun, dbGet } from '../db/database';
import { generateId } from '../utils/crypto';
import {
  extractPortalInfo,
  formatTenantName,
  canTransitionStatus,
  outcomeText,
  REJECTION_BODY_PATTERN,
  POSITION_FILLED_BODY_PATTERN,
  INTERVIEW_BODY_PATTERN,
} from '../utils/workday-patterns';
import { parseEmail, extractEmailMetadata, stripHtml } from './parser.service';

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
  titlesUpgraded: number;
  breakdown: Record<TargetApplicationStatus, number>;
  actions: Array<{
    applicationId: string;
    companyName: string;
    jobTitle: string;
    previousStatus: string;
    newStatus: TargetApplicationStatus;
    reasoning: string;
    emailSubject: string;
    emailDate: string;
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
  /^(?:re|fwd?|fw):.*@(?:gmail|yahoo|outlook|hotmail)\./i,
  /jobalerts-noreply@linkedin\.com|newsletters-noreply@linkedin\.com|recommendationnc@naukri\.com|noreply@njoyn\.com|jobs2web\.com|match\.indeed\.com/i,
  /donotreply@tryhackme|info\.paperpal|e\.udemymail\.com|noreply@leetcode\.com|no-reply@lablab\.build|noreply@medium\.com|noreply@glassdoor\.com|noreply@unstop\.news|noreply@wfglobal\.org|no-reply@render\.com|accounts\.google\.com|CloudPlatform-noreply@google\.com|noreply@github\.com|welcome@supabase\.com|streaks@chess\.com|noreply@codingame\.com|DoNotReply@acciojob\.com|kickresume\.com|coursecareers\.com|comptia\.org|pinterest\.com|devinterview\.ai|codecademy\.com/i,
];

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
      targetStatus,
      confidence,
      reasoning,
      keySnippet: keySnippet.slice(0, 200).trim(),
      actionRequired,
      nextStep,
    };
  }

  /**
   * Reads all stored emails, deeply understands context, and moves applications
   * to their correct status in the user's dropdown.
   */
  public async runOnStoredEmails(
    userId: string,
    options: { scope?: 'all' | 'unprocessed' | 'mismatches'; dryRun?: boolean } = {},
  ): Promise<AgentSyncResult> {
    const scope = options.scope || 'all';
    const dryRun = !!options.dryRun;

    console.log(`[EmailContextAgent] Starting agent run for user ${userId} (scope: ${scope}, dryRun: ${dryRun})...`);

    let query = 'SELECT * FROM email_messages WHERE user_id = ? ORDER BY received_at ASC';
    if (scope === 'unprocessed') {
      query = 'SELECT * FROM email_messages WHERE user_id = ? AND parsed = 0 ORDER BY received_at ASC';
    }

    const emails = await dbAll<any>(query, [userId]);
    const result: AgentSyncResult = {
      totalAnalyzed: emails.length,
      appsMoved: 0,
      titlesUpgraded: 0,
      breakdown: {
        applied: 0,
        screening: 0,
        interview: 0,
        interviewed: 0,
        assessment: 0,
        offer: 0,
        rejected: 0,
        position_filled: 0,
      },
      actions: [],
    };

    const now = new Date().toISOString();

    for (const em of emails) {
      const analysis = this.analyze({
        subject: em.subject,
        sender: em.sender,
        bodyText: em.body_text || '',
        receivedAt: em.received_at,
      });

      if (!analysis.isJobRelated) continue;

      result.breakdown[analysis.targetStatus] = (result.breakdown[analysis.targetStatus] || 0) + 1;

      // Find matching application
      let appId = em.application_id;
      let app: any = null;

      if (appId) {
        app = await dbGet<any>('SELECT * FROM applications WHERE id = ? AND user_id = ?', [appId, userId]);
      }

      // If not linked or application missing, find by requisition ID or company
      if (!app) {
        if (analysis.requisitionId) {
          app = await dbGet<any>(
            'SELECT * FROM applications WHERE user_id = ? AND requisition_id = ? LIMIT 1',
            [userId, analysis.requisitionId],
          );
        }
        if (!app && analysis.companyName && analysis.companyName !== 'Unknown Company') {
          const candidateApps = await dbAll<any>(
            'SELECT * FROM applications WHERE user_id = ? AND LOWER(company_name) = LOWER(?) ORDER BY applied_at ASC',
            [userId, analysis.companyName],
          );
          if (candidateApps.length === 1) {
            app = candidateApps[0];
          } else if (candidateApps.length > 1) {
            // A. Try matching by job title similarity
            if (analysis.jobTitle && analysis.jobTitle !== 'Position Applied') {
              const normSearch = analysis.jobTitle.toLowerCase().replace(/[^a-z0-9]/g, '');
              const titleMatch = candidateApps.find((a) => {
                const normApp = (a.job_title || '').toLowerCase().replace(/[^a-z0-9]/g, '');
                return normApp && (normApp.includes(normSearch) || normSearch.includes(normApp));
              });
              if (titleMatch) {
                app = titleMatch;
              }
            }
            // B. If no title match, match chronologically (application active on or before this email date)
            if (!app) {
              const emailTime = new Date(em.received_at).getTime();
              const validByDate = candidateApps.filter((a) => {
                const appTime = new Date(a.applied_at).getTime();
                return appTime <= emailTime + 2 * 24 * 60 * 60 * 1000;
              });
              if (validByDate.length > 0) {
                app = validByDate[validByDate.length - 1];
              } else {
                app = candidateApps[0];
              }
            }
          }
        }
        if (app && !dryRun) {
          await dbRun('UPDATE email_messages SET application_id = ? WHERE id = ?', [app.id, em.id]);
        }
      }

      if (!app) continue;

      const prevStatus = app.status;
      const newStatus = analysis.targetStatus;
      const stageRank: Record<string, number> = {
        applied: 1,
        acknowledged: 1,
        under_review: 2,
        screening: 2,
        assessment: 3,
        interview: 4,
        interviewed: 5,
        offer: 6,
        rejected: 7,
        position_filled: 7,
        withdrawn: 7,
      };
      const prevRank = stageRank[prevStatus] ?? 0;
      const nextRank = stageRank[newStatus] ?? 0;
      const isTerminalStatus = ['rejected', 'position_filled', 'withdrawn', 'offer'].includes(prevStatus);
      const isStrictlyNewerThanActivity =
        Date.parse(em.received_at) > Date.parse(app.last_activity_at || app.applied_at || '1970-01-01') + 60_000;
      // Move forward monotonically; only allow lateral/round-2 interview moves for genuinely newer emails
      const statusNeedsUpdate = prevStatus !== newStatus && !isTerminalStatus && (
        nextRank > prevRank ||
        (isStrictlyNewerThanActivity && canTransitionStatus(prevStatus, newStatus))
      );

      // Check if job title can be upgraded
      const isPlaceholderTitle = !app.job_title || app.job_title === 'Position Applied' || app.job_title.toLowerCase().includes('position applied');
      const hasSpecificTitle = analysis.jobTitle && analysis.jobTitle !== 'Position Applied';
      const titleNeedsUpdate = isPlaceholderTitle && hasSpecificTitle;

      if (statusNeedsUpdate || titleNeedsUpdate) {
        if (!dryRun) {
          const updatedTitle = titleNeedsUpdate ? analysis.jobTitle : app.job_title;
          const updatedReq = app.requisition_id || analysis.requisitionId || null;
          const responseType =
            newStatus === 'offer' ? 'accepted' :
            newStatus === 'interview' || newStatus === 'interviewed' ? 'interview' :
            newStatus === 'assessment' || newStatus === 'screening' ? 'moved_forward' :
            newStatus === 'rejected' || newStatus === 'position_filled' ? 'rejected' :
            app.last_response_type || null;

          await dbRun(
            `UPDATE applications
             SET status = ?,
                 job_title = ?,
                 requisition_id = ?,
                 last_activity_at = GREATEST(last_activity_at, ?),
                 last_response_type = ?,
                 last_response_at = COALESCE(?, last_response_at),
                 updated_at = ?
             WHERE id = ?`,
            [
              newStatus,
              updatedTitle,
              updatedReq,
              em.received_at,
              responseType,
              responseType ? em.received_at : null,
              now,
              app.id,
            ],
          );

          // Add timeline event
          await dbRun(
            `INSERT INTO timeline_events (id, application_id, event_type, source, title, description, occurred_at)
             VALUES (?, ?, ?, 'agent', ?, ?, ?)`,
            [
              generateId(),
              app.id,
              newStatus === 'interviewed' ? 'interview' : newStatus,
              `Agent Moved: ${STATUS_DISPLAY_NAMES[newStatus] || newStatus}`,
              `${analysis.reasoning} (${em.subject})`,
              em.received_at,
            ],
          );
        }

        if (statusNeedsUpdate) result.appsMoved++;
        if (titleNeedsUpdate) result.titlesUpgraded++;

        result.actions.push({
          applicationId: app.id,
          companyName: app.company_name,
          jobTitle: titleNeedsUpdate ? analysis.jobTitle : app.job_title,
          previousStatus: prevStatus,
          newStatus,
          reasoning: analysis.reasoning,
          emailSubject: em.subject,
          emailDate: em.received_at,
        });

        // Update local app reference
        app.status = newStatus;
        if (titleNeedsUpdate) app.job_title = analysis.jobTitle;
      }
    }

    console.log(`[EmailContextAgent] Completed: ${result.appsMoved} applications moved, ${result.titlesUpgraded} titles upgraded.`);
    return result;
  }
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
