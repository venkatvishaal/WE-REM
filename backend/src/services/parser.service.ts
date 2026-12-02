import { RawGmailMessage } from './gmail.service';
import {
  isAtsSender,
  isJobApplicationRelated,
  SUBJECT_PATTERNS,
  COMPANY_EXTRACTION_PATTERNS,
  JOB_TITLE_PATTERNS,
  REQUISITION_ID_PATTERNS,
  extractPortalInfo,
  candidatePortalUrl,
  formatTenantName,
  knownTenant,
  REJECTION_BODY_PATTERN,
  INTERVIEW_BODY_PATTERN,
  POSITION_FILLED_BODY_PATTERN,
  extractExplicitAppliedDate,
  outcomeText,
} from '../utils/workday-patterns';
import { dbRun, dbGet, dbAll } from '../db/database';
import { applyEvidence, EvidenceResult, GENERIC_TITLE } from './evidence.service';
import { EventType } from '../domain/status';
import type { MailAuthTier } from './mail-auth.service';

export interface ParsedApplication {
  companyName: string;
  jobTitle: string;
  requisitionId?: string;
  portalUrl?: string;
  portalTenant?: string;
  status: string;
  statusHint?: string;
  eventType: string;
  appliedAt: string;
  rawEmailId: string;
  subject?: string;
  /** Canonical evidence event for this email (see emailEvent). */
  event: EventType;
  /** True for updates that only add a timeline note (no status, never create). */
  recordOnly?: boolean;
  receivedAt: string;
  /** Applied date stated in the email itself ("you applied on …"). */
  explicitAppliedAt?: string;
}

// ── Text extraction helpers ────────────────────────────────────
export function stripHtml(html: string): string {
  return html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function extractFirstMatch(text: string, patterns: RegExp[]): string | undefined {
  for (const p of patterns) {
    const m = text.match(p);
    if (m?.[1]) return m[1].trim();
  }
  return undefined;
}

function isNonApplicationEmail(subject: string, sender: string, bodyText = ''): boolean {
  if (
    /verification code|one-time passcode|security code|verify your email|reset your password|password reset|login verification|account verification|\botp\b/i.test(subject) ||
    /job alert|jobs matching your preferences|new jobs posted|recommended jobs|jobs you may be interested in|daily job alert/i.test(subject) ||
    /submit your projects by|new jobs in|practice could lead to/i.test(subject) ||
    /we have new opportunities you may be interested in|new job opportunities at|career postings alert|\b\d+\+\s*new job\(s\)|immediate requirement for/i.test(subject) ||
    /confirm your (?:email address|.*career profile email address)|two-step verification|security alert|security notice|pricing update/i.test(subject) ||
    /verify your candidate account|continue to apply for the job/i.test(subject) ||
    (/create your candidate home/i.test(subject) && !/complete your application for the position of/i.test(bodyText)) ||
    /\bapply now\b/i.test(subject) ||
    /we saved a draft of your job application/i.test(bodyText)
  ) {
    return true;
  }
  // Promotional / job-board digest no-reply senders
  if (/jobalerts-noreply@linkedin\.com|newsletters-noreply@linkedin\.com|recommendationnc@naukri\.com|noreply@njoyn\.com|jobs2web\.com|match\.indeed\.com/i.test(sender)) {
    return true;
  }
  // The user's own replies/forwards from a personal mailbox
  if (/^(?:re|fwd?|fw):/i.test(subject) && /@(?:gmail|yahoo|outlook|hotmail)\./i.test(sender)) {
    return true;
  }
  return false;
}

// ── Classify event from subject/body ──────────────────────────
export interface ClassifiedEvent {
  eventType: string;
  statusHint?: string;
}

export function classifyEmail(subject: string, body: string): ClassifiedEvent {
  const outcome = outcomeText(body);
  if (POSITION_FILLED_BODY_PATTERN.test(outcome)) return { eventType: 'position_filled', statusHint: 'position_filled' };
  if (REJECTION_BODY_PATTERN.test(outcome)) return { eventType: 'rejected', statusHint: 'rejected' };

  const fromSubject = SUBJECT_PATTERNS.find(({ pattern }) => pattern.test(subject));
  // An interview mentioned in the body beats a plain "Thanks for applying" subject
  if (fromSubject?.statusHint && fromSubject.statusHint !== 'applied') return fromSubject;
  if (INTERVIEW_BODY_PATTERN.test(outcome)) return { eventType: 'interview', statusHint: 'interview' };
  if (fromSubject?.statusHint) return fromSubject;
  // Generic subjects ("Update on your application") carry no status; the body decides
  const head = body.slice(0, 3000);
  const fromBody = SUBJECT_PATTERNS.find(({ pattern, statusHint }) => statusHint && pattern.test(head));
  if (fromBody) return fromBody;
  return fromSubject || { eventType: 'status_change', statusHint: undefined };
}

// ── Smart Company Extraction ──────────────────────────────────
const INVALID_COMPANIES = new Set([
  'our', 'a', 'an', 'the', 'this', 'us', 'you', 'your', 'my', 'their',
  'position', 'role', 'job', 'application', 'candidate', 'home',
  'recruiting', 'careers', 'talent', 'team', 'workday', 'greenhouse',
  'lever', 'smartrecruiters', 'ashby', 'icims', 'jobvite', 'system',
  'admin', 'notifications', 'no reply', 'noreply', 'donotreply',
]);

function cleanCompanyName(raw: string): string {
  let cleaned = raw
    .replace(/^["'\s]+|["'\s]+$/g, '')
    .replace(/^(?:no.?reply|info|admin|hello)\s*[-–:|]?\s+/i, '')
    .replace(/^(?:sincerely|warm regards|best regards|regards|from|the|at|with)\s*,?\s*/i, '')
    .replace(/\s*\b(?:careers?|recruiting|recruitment|resourcing|talent acquisition|talent team|talent|people team|people services|human resources|hr|hiring team|team|global|notifications?|system|support)\b.*/gi, '')
    .replace(/[^A-Za-z0-9\s&,\.\-]/g, '')
    .replace(/\s+icims$/i, '')
    .replace(/(?:[\s,]+(?:private|pvt\.?|limited|ltd\.?|llc\.?|inc\.?|corp\.?|corporation|gmbh|co\.?))+\.?$/i, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  // Remove common trailing words
  cleaned = cleaned.replace(/\s+(?:via\s+[A-Za-z0-9]+)$/i, '').trim();

  if (cleaned.length < 2 || INVALID_COMPANIES.has(cleaned.toLowerCase())) return '';
  if (/\b(?:our|your|joining)\b/i.test(cleaned)) return ''; // sentence fragments
  return cleaned;
}

// "redhat" -> "Red Hat", "mongodb" -> "MongoDB" when the email spells it that way.
function nameFromSlug(slug: string, text: string): string {
  const known = knownTenant(slug);
  if (known) return known;
  const letters = slug.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (letters.length >= 2) {
    const re = new RegExp(`\\b${letters.split('').join('[\\s.&-]?')}\\b`, 'i');
    const m = text.match(re);
    if (m && /[A-Z]/.test(m[0])) return m[0].trim();
  }
  return formatTenantName(slug);
}

// "Tania Goyal <tania.goyal@shl.com>": a recruiter's own name, not the company.
function looksLikePersonName(display: string, email: string): boolean {
  if (!/^[A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,2}$/.test(display)) return false;
  const local = email.split('@')[0];
  return display.toLowerCase().split(/\s+/).some((w) => w.length >= 3 && local.includes(w));
}

function extractCompanyFromSender(sender: string, text = ''): string | undefined {
  // Extract display name and email address
  const email = (sender.match(/<([^>]+)>/)?.[1] || sender).trim().toLowerCase();
  let display = sender.match(/^"?([^"<]+?)"?\s*</)?.[1]?.trim() || '';

  // "Ruth Moniz from The Nielsen Company"
  const fromMatch = display.match(/\bfrom\s+(.+)$/i);
  if (fromMatch) display = fromMatch[1];

  // Check display name for Workday/system generic words
  const isGenericDisplay = !display || /workday|system|do-not-reply|donotreply|^no.?reply$|support|notifications|^human resources$|^hr$|^careers?$|^recruiting$|^talent acquisition$|interview.?schedul/i.test(display);

  // 1. If sender email is Workday: tenant@myworkday.com or tenant@otp.workday.com
  const workdayEmailMatch = email.match(/^([a-z0-9\-_]+)@(?:[a-z0-9\-]+\.)?(?:my)?workday\.com$/i);
  if (workdayEmailMatch) {
    const tenant = workdayEmailMatch[1].toLowerCase();
    if (!INVALID_COMPANIES.has(tenant)) {
      return nameFromSlug(tenant, text);
    }
  }

  // iCIMS: hyland+email+...@talent.icims.com
  // The display name is often a recruiter, so trust it only if it agrees with the slug.
  const icimsMatch = email.match(/^([a-z0-9]+)\+[^@]*@(?:[a-z0-9\-]+\.)*icims\.com$/i);
  if (icimsMatch) {
    const slug = icimsMatch[1].toLowerCase();
    const firstWord = display.split(/\s+/)[0]?.toLowerCase() || '';
    const fromDisplay = firstWord.length >= 3 && slug.includes(firstWord) ? cleanCompanyName(display) : '';
    return fromDisplay || nameFromSlug(slug, text);
  }

  // 2. "Company via ATS" or "Company Recruiting" in display name
  if (display && !isGenericDisplay && (fromMatch || !looksLikePersonName(display, email))) {
    const viaMatch = display.match(/^(.+?)\s+via\s+(?:Greenhouse|Lever|SmartRecruiters|Workday|Ashby|Workable)/i);
    if (viaMatch) {
      const c = cleanCompanyName(viaMatch[1]);
      if (c) return c;
    }

    const cleaned = cleanCompanyName(display);
    if (cleaned) return cleaned;
  }

  // 3. Sender email domain for direct company emails (e.g. careers@stripe.com, pgworkdaysystem.im@pg.com)
  const domainMatch = email.match(/@(?:[^@]+\.)?([a-z0-9\-]+)\.(?:com|org|io|net|co|in|edu|de|uk|fr|ai|global|jobs)$/i);
  if (domainMatch) {
    const sld = domainMatch[1].toLowerCase();
    if (sld === 'pg') return 'Procter & Gamble (P&G)';
    // ATS domains (greenhouse-mail.io, ashbyhq.com, ...) are never the employer
    if (isAtsSender(email)) return undefined;
    if (!INVALID_COMPANIES.has(sld) && !/^(?:gmail|yahoo|outlook|hotmail|workday|greenhouse|lever|smartrecruiters|ashby|icims|jobvite|taleo|bamboohr|workable)$/i.test(sld)) {
      return nameFromSlug(sld, text);
    }
  }

  return undefined;
}

// ── Smart Job Title Extraction ─────────────────────────────────
const INVALID_TITLE_PHRASES = [
  'time and energy',
  'matches your qualifications',
  'becomes available',
  'thank you',
  'sincerely',
  'invested in your application',
  'submitted application',
  'reviewing your',
  'pleased to',
  'welcome to',
  'received your',
  'candidate home',
  'online assessment',
  'job title',
];

function cleanJobTitle(title: string, companyName?: string, candidateName?: string): string {
  let cleaned = title
    .replace(/^["'\s]+|["'\s]+$/g, '')
    .replace(/^(?:the|a|an)\s+/i, '')
    .replace(/\s*\(Open\)/i, '')
    .replace(/\s*\(Closed\)/i, '')
    .replace(/\s*\(req(?:uisition)?\s*#?.*?\)/i, '')
    .replace(/\s*\([A-Z0-9\-_]{4,}\)/i, '')
    .replace(/\s+(?:at|with)\s+[A-Z].*$/i, '')
    .replace(/\s*(?:\.\s+|\s+(?:We will not|After careful|Unfortunately|Our Talent|Our recruiting|Thank you for)).*$/i, '')
    .replace(/[,;:\.\-–]\s*$/, '')
    .trim();

  // Strip leading requisition IDs like "R5033608 Intern-Cybersecurity" -> "Intern-Cybersecurity"
  cleaned = cleaned.replace(/^(?:R-?\d{5,}|JR-?\d{4,}|REQ-?\d{4,})\s*[-–:]?\s*/i, '').trim();

  // Strip trailing requisition codes like "Intern - R00244571" -> "Intern" or "Software Engineer - #71849" -> "Software Engineer"
  cleaned = cleaned.replace(/\s*[-–]\s*(?:R-?|JR-?|REQ-?)?#?\d+\s*$/i, '').trim();

  // Real titles start with a capital or digit; "this", "following", "fer" are sentence fragments
  if (/^[a-z]/.test(cleaned)) return GENERIC_TITLE;

  const lower = cleaned.toLowerCase();
  for (const phrase of INVALID_TITLE_PHRASES) {
    if (lower.includes(phrase)) {
      return 'Position Applied';
    }
  }

  // Reject candidate greeting names (e.g. "Venkatvishaal T S" or "Siemens Gamesa Renewable Energy, Venkatvishaal")
  if (candidateName) {
    const firstWord = candidateName.trim().split(/\s+/)[0]?.toLowerCase();
    if (firstWord && firstWord.length >= 3 && (lower === candidateName.toLowerCase() || lower.endsWith(`, ${firstWord}`) || lower.includes(firstWord))) {
      return 'Position Applied';
    }
  }

  const companyFirstWord = companyName?.trim().toLowerCase().split(/\s+/)[0];
  if (
    cleaned.length < 2 ||
    cleaned.length > 85 ||
    /^(?:the|a|an|position|role|job|opportunity|candidate|application|openings|update)$/i.test(cleaned) ||
    (companyName && (lower === companyName.toLowerCase() || (companyFirstWord && companyFirstWord.length >= 4 && lower.startsWith(companyFirstWord))))
  ) {
    return 'Position Applied';
  }

  return cleaned;
}

// ── Google Forms receipts ("Send me a copy of my responses") ──
const GOOGLE_FORMS_SENDER = /forms-receipts-noreply@google\.com/i;
const FORM_JOB_WORDS = /\b(hiring|recruit\w*|internships?|interns?|jobs?|careers?|campus|placements?|off-campus|vacanc\w*|openings?|graduates?|freshers?|prescreening)\b/i;
const FORM_NOT_JOB_WORDS = /\b(training|workshop|webinar|feedback|scholarship|course|bootcamp|hackathon|event|whatsapp|seminar|quiz|survey|selection)\b/i;
// Words that end the company part of a form title ("Deloitte - Campus Hiring", "TCS 2027 batch hiring")
const FORM_TITLE_STOP = /^(?:x|only|regular|campus|off-campus|intern|interns|internship|hiring|graduate|batch|recruitment|drive|job|jobs|careers?|for|registration|application|freshers?|\d{4})$/i;

/** Company and role from a job-application Google Form receipt; null for trainings, workshops and other forms. */
export function googleFormApplication(subject: string, bodyText = ''): { companyName: string; jobTitle: string } | null {
  // Newer: "Thanks for filling out this form: <title>"; older: subject is the title, body says "Thanks for filling in <title>"
  const fromSubject = subject.match(/^thanks for filling (?:out|in) (?:this form:)?\s*(.+)$/i)?.[1];
  const fromBody = bodyText.match(/thanks for filling (?:out|in) (?:this form:)?\s*(.+?)(?:\s+here's what was received|\s+you're receiving|\n|$)/i)?.[1];
  const title = (fromSubject || fromBody || subject)
    .replace(/[^\p{L}\p{N}\s&.,'()\/|:–-]/gu, ' ') // emojis and symbols
    .replace(/\s+/g, ' ')
    .trim();
  if (!FORM_JOB_WORDS.test(title) || FORM_NOT_JOB_WORDS.test(title)) return null;

  const words = title.split(' ');
  const companyWords: string[] = [];
  for (const w of words) {
    if (/^[-–|:]$/.test(w) || FORM_TITLE_STOP.test(w)) break;
    companyWords.push(w.replace(/[-–|:,]+$/, ''));
    if (/[-–|:,]$/.test(w)) break;
  }
  // Not cleanCompanyName: the title is already cut at the company, and that would drop words like "Global"
  const companyName = companyWords.join(' ').trim();
  if (companyName.length < 2 || INVALID_COMPANIES.has(companyName.toLowerCase())) return null;
  const rest = title.slice(title.indexOf(companyWords[companyWords.length - 1]) + companyWords[companyWords.length - 1].length)
    .replace(/^[\s\-–|:,]+/, '')
    .replace(/^(?:only|x\s+\S+)\s+/i, '') // "Insight Global only Intern…", "IncuBrix x SASTRA 2027…"
    .trim();
  return { companyName, jobTitle: rest ? rest.slice(0, 80) : GENERIC_TITLE };
}

export function extractEmailMetadata(subject: string, sender: string, bodyText: string): {
  companyName: string;
  jobTitle: string;
  requisitionId?: string;
} {
  const fullText = `${subject}\n${bodyText}`;
  const portalInfo = extractPortalInfo(fullText);
  const requisitionId = extractFirstMatch(fullText, REQUISITION_ID_PATTERNS);

  let companyName = extractCompanyFromSender(sender, fullText) || '';

  if (!companyName || INVALID_COMPANIES.has(companyName.toLowerCase())) {
    const fromSubject = extractFirstMatch(subject, COMPANY_EXTRACTION_PATTERNS);
    if (fromSubject) companyName = cleanCompanyName(fromSubject);
  }

  if ((!companyName || INVALID_COMPANIES.has(companyName.toLowerCase())) && portalInfo?.tenant) {
    companyName = formatTenantName(portalInfo.tenant);
  }

  if (!companyName || companyName.length < 2 || INVALID_COMPANIES.has(companyName.toLowerCase())) {
    const fromBody = extractFirstMatch(bodyText, COMPANY_EXTRACTION_PATTERNS);
    if (fromBody) companyName = cleanCompanyName(fromBody);
  }

  if (!companyName || companyName.length < 2 || INVALID_COMPANIES.has(companyName.toLowerCase())) {
    companyName = 'Unknown Company';
  }

  const greetingName =
    bodyText.match(/^(?:\s|\d+\s+)*(?:hi|hello|dear)\s+([A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z.]*){0,3})\s*[,!]/im)?.[1]?.trim();

  const subjectCandidate = extractFirstMatch(subject, [
    /your application\s*\|\s*([A-Za-z0-9\s\-–—_/&,]+?)(?:\s+[A-Z0-9]{5,}|\s+at|\s*$)/i,
    /update on your application for\s+([A-Za-z0-9\s\-–—_/&,]+?)(?:\s+at|\s*\(|\.|\s*$)/i,
    /application for (?:our\s+|the\s+)?([A-Za-z0-9\s\-–—_/&,\(\)]+?)(?:\s+(?:role|position|opening)|\s*[-–]\s*thank you|\s*\(|\.|\s*$)/i,
    /application (?:received|submitted)\s+for\s+(?:[A-Z0-9\-_]+\s+)?([A-Za-z0-9\s\-–—_/&,]+?)(?:\s*\(|\s*$)/i,
    /recent job application for\s+([A-Za-z0-9\s\-–—_/&,]+?)(?:\s*[-–]\s*#?\d+|\s*$)/i,
    /job application to [^:]+:\s*([A-Za-z0-9\s\-–—_/&,]+)/i,
    /job application to [^-–]+[-–]\s*([A-Za-z0-9\s\-–—_/&,]+)/i,
    /job application update:\s*(?:[A-Z0-9\-_]+\s+)?([A-Za-z0-9\s\-–—_/&,]+?)(?:\s*\(|\s*$)/i,
    /thanks for applying to (?:the\s+)?([A-Za-z0-9\s\-–—_/&,]+?)(?:\s*[-–]\s*[A-Z0-9\-_]+)?\s+at\s+/i,
    /application status update for\s+([A-Za-z0-9\s\-–—_/&,]+?)(?:[-–]|\(|$)/i,
    /thank you for applying to\s+([A-Za-z0-9\s\-–—_/&,]+?)(?:\s+(?:at|with|-|–)\s+[A-Z]|\s*\(|\s*$)/i,
    /interview (?:for|regarding)\s+(?:the\s+)?([A-Za-z0-9\s\-–—_/&,]+?)(?:\s+position|\s+role|\s+at|\s*$)/i,
  ]);

  const titleCandidates: Array<string | undefined> = [subjectCandidate];
  for (const p of JOB_TITLE_PATTERNS) {
    const m = subject.match(p);
    if (m?.[1]) titleCandidates.push(m[1].trim());
  }
  for (const p of JOB_TITLE_PATTERNS) {
    const m = bodyText.match(p);
    if (m?.[1]) titleCandidates.push(m[1].trim());
  }

  let resolvedJobTitle = 'Position Applied';
  for (const cand of titleCandidates) {
    if (!cand) continue;
    const cleaned = cleanJobTitle(cand, companyName, greetingName);
    if (cleaned !== 'Position Applied') {
      resolvedJobTitle = cleaned;
      break;
    }
  }

  return {
    companyName,
    jobTitle: resolvedJobTitle,
    requisitionId,
  };
}

/** Drops quoted reply history ("On … wrote:", "> …", forwarded headers) so old text isn't read as a new event. */
export function stripQuotedReply(text: string): string {
  const cut = text.search(/^(?:On .{4,200}wrote:\s*$|-{2,}\s*Original Message\s*-{2,}|From: .+\n(?:Sent|Date): .+)/im);
  const head = cut > 40 ? text.slice(0, cut) : text;
  return head.split('\n').filter((line) => !/^\s*>/.test(line)).join('\n');
}

// Offers: only an explicit sentence is certain; any other "offer" wording needs the agent's judgement
const EXPLICIT_OFFER = /\b(?:we are|we're|i am|i'm|we're very)\s+(?:pleased|delighted|happy|thrilled|excited)\s+to\s+(?:extend\s+(?:to\s+you\s+)?(?:you\s+)?(?:an?\s+|the\s+)?(?:formal\s+|written\s+)?offer|offer\s+you\s+(?:the|a|an)\s+(?:position|role|internship|job|opportunity))/i;
const INTERVIEW_DONE = /interview (?:is )?complete|thanks? (?:you )?for (?:taking|completing|attending)\b.{0,80}\binterview|finish(?:ed|ing) (?:the|your) (?:ai )?interview/i;

/** Maps the rule classification to a canonical evidence event. */
export function emailEvent(eventType: string, statusHint: string | undefined, text: string): { event: EventType; recordOnly?: boolean } {
  switch (eventType) {
    case 'acknowledged': return { event: 'APPLICATION_ACKNOWLEDGED' };
    case 'rejected': return { event: 'REJECTION_RECEIVED' };
    case 'position_filled': return { event: 'ROLE_CLOSED' };
    case 'assessment': return { event: 'ASSESSMENT_INVITED' };
    case 'interview':
      if (statusHint === 'screening') return { event: 'STAGE_ADVANCED' };
      return { event: INTERVIEW_DONE.test(text) ? 'INTERVIEW_COMPLETED' : 'INTERVIEW_INVITED' };
    case 'offer': return { event: EXPLICIT_OFFER.test(text) ? 'OFFER_RECEIVED' : 'STATUS_UNCLEAR' };
    case 'status_change':
      if (statusHint === 'under_review') return { event: 'APPLICATION_UNDER_REVIEW' };
      return { event: 'STATUS_UNCLEAR', recordOnly: true };
    default: return { event: 'STATUS_UNCLEAR', recordOnly: true }; // document requests and other notes
  }
}

// ── Main parse function ────────────────────────────────────────
export function parseEmail(msg: RawGmailMessage): ParsedApplication | null {
  const bodyText = stripQuotedReply(msg.bodyText || stripHtml(msg.bodyHtml || ''));

  if (GOOGLE_FORMS_SENDER.test(msg.sender)) {
    const form = googleFormApplication(msg.subject, bodyText);
    if (!form) return null;
    return {
      ...form,
      status: 'applied',
      eventType: 'acknowledged',
      event: 'APPLICATION_SUBMITTED', // the receipt is a copy of the submitted form
      appliedAt: msg.receivedAt,
      receivedAt: msg.receivedAt,
      rawEmailId: msg.id,
      subject: msg.subject,
    };
  }

  // Filter out OTP, verification codes, and job alert emails
  if (isNonApplicationEmail(msg.subject, msg.sender, bodyText)) {
    return null;
  }

  // Must be job application related
  if (!isJobApplicationRelated(msg.subject, bodyText, msg.sender)) {
    return null;
  }

  const fullText = `${msg.subject}\n${bodyText}`;
  const portalInfo = extractPortalInfo(fullText);
  const { eventType, statusHint } = classifyEmail(msg.subject, bodyText);

  const { companyName, jobTitle, requisitionId } = extractEmailMetadata(msg.subject, msg.sender, bodyText);

  // Format portal tenant display
  let portalTenant = portalInfo?.tenant;
  if (portalInfo) {
    if (portalInfo.platform === 'Workday') {
      portalTenant = portalInfo.tenant;
    } else {
      portalTenant = `${portalInfo.platform}${portalInfo.tenant ? ` (${portalInfo.tenant})` : ''}`;
    }
  }

  const explicitAppliedAt = extractExplicitAppliedDate(`${msg.subject}\n${bodyText}`, msg.receivedAt);
  const { event, recordOnly } = emailEvent(eventType, statusHint, `${msg.subject}\n${outcomeText(bodyText)}`);

  return {
    companyName,
    jobTitle,
    requisitionId,
    // Links often exist only in the HTML part (plain-text copies drop the hrefs)
    portalUrl: candidatePortalUrl(`${fullText}
${msg.bodyHtml || ''}`) || portalInfo?.url,
    portalTenant,
    status: statusHint || 'applied',
    statusHint,
    eventType,
    event,
    recordOnly,
    appliedAt: explicitAppliedAt || msg.receivedAt,
    receivedAt: msg.receivedAt,
    explicitAppliedAt: explicitAppliedAt || undefined,
    rawEmailId: msg.id,
    subject: msg.subject,
  };
}

// ── Email → evidence ───────────────────────────────────────────
export interface UpsertResult {
  applicationId?: string;
  isNew: boolean;
  statusChanged: boolean;
  previousStatus?: string;
  newStatus?: string;
  result: EvidenceResult['result'];
}

export { GENERIC_TITLE };

/** Sends one parsed email to the evidence pipeline (the only writer of status and dates). */
export async function upsertApplication(
  userId: string,
  parsed: ParsedApplication,
  emailMessageId: string,
  threadId?: string,
  opts: { internalDateSource?: 'gmail' | 'imap' | 'ingest'; authTier?: MailAuthTier } = {},
): Promise<UpsertResult> {
  const r = await applyEvidence(userId, {
    source: 'email',
    sourceId: emailMessageId,
    event: parsed.event,
    recordOnly: parsed.recordOnly,
    company: parsed.companyName,
    jobTitle: parsed.jobTitle,
    requisitionId: parsed.requisitionId,
    portalUrl: parsed.portalUrl,
    portalTenant: parsed.portalTenant,
    threadId: threadId || undefined,
    occurredAt: parsed.receivedAt || parsed.appliedAt,
    appliedAt: parsed.explicitAppliedAt,
    subject: parsed.subject,
    rawStatus: parsed.statusHint,
    evidence: parsed.subject,
    internalDateSource: opts.internalDateSource,
    authTier: opts.authTier,
  });
  return {
    applicationId: r.applicationId,
    isNew: r.result === 'created',
    statusChanged: r.statusChanged && r.result !== 'created',
    previousStatus: r.previousStatus,
    newStatus: r.newStatus,
    result: r.result,
  };
}

// ── Reparse one user's stored emails ───────────────────────────
export async function reparseStoredEmails(userId: string, onlyUnparsed = false): Promise<{ total: number; parsed: number; appsCreated: number; appsUpdated: number }> {
  const emails = await dbAll<any>(
    `SELECT * FROM email_messages WHERE user_id = ? ${onlyUnparsed ? 'AND parsed = FALSE' : ''} ORDER BY COALESCE(internal_date, received_at) ASC`,
    [userId],
  );
  let parsedCount = 0;
  let appsCreated = 0;
  let appsUpdated = 0;

  for (const email of emails) {
    const assembledBody = email.body_split && email.body_tail
      ? `${email.body_text || ''}\n⟦TRUNCATED⟧\n${email.body_tail}`
      : (email.body_text || '');
    const rawMsg: RawGmailMessage = {
      id: email.gmail_message_id,
      threadId: email.thread_id || '',
      subject: email.subject,
      sender: email.sender,
      receivedAt: email.internal_date || email.received_at,
      internalDate: email.internal_date || email.received_at,
      bodyText: assembledBody,
      bodyHtml: '',
      labelIds: [],
    };

    const parsed = parseEmail(rawMsg);
    if (parsed) {
      parsedCount++;
      const result = await upsertApplication(userId, parsed, email.id, email.thread_id, {
        internalDateSource: email.internal_date_source || 'gmail',
        authTier: email.auth_tier || undefined,
      });
      if (result.isNew) appsCreated++;
      else if (result.applicationId) appsUpdated++;

      await dbRun('UPDATE email_messages SET parsed = TRUE, application_id = COALESCE(?, application_id) WHERE id = ? AND user_id = ?', [result.applicationId || null, email.id, userId]);
    } else {
      // parsed = TRUE means "processed"; non-application emails are not retried every sync
      await dbRun('UPDATE email_messages SET parsed = TRUE WHERE id = ? AND user_id = ?', [email.id, userId]);
    }
  }

  // Many emails carry no portal link; reuse one from another email of the same company
  await dbRun(
    `UPDATE applications SET portal_url = (
       SELECT b.portal_url FROM applications b
       WHERE b.user_id = applications.user_id AND b.company_name = applications.company_name AND b.portal_url LIKE '%/userHome' LIMIT 1)
     WHERE user_id = ? AND (portal_url IS NULL OR portal_url NOT LIKE '%/userHome')
       AND EXISTS (SELECT 1 FROM applications b WHERE b.user_id = applications.user_id AND b.company_name = applications.company_name AND b.portal_url LIKE '%/userHome')`,
    [userId],
  );

  return { total: emails.length, parsed: parsedCount, appsCreated, appsUpdated };
}

// ── Rebuild one user's email-derived applications from stored emails ──
// Keeps applications that have a manual timeline event (added or edited by hand).
export async function rebuildFromEmails(userId: string) {
  // Only email-derived data is rebuilt. Applications with any other evidence (you, the portal/extension,
  // the AI agent) are kept and re-receive their email events; email-only applications are recreated.
  await dbRun(`DELETE FROM timeline_events WHERE source = 'email' AND application_id IN (SELECT id FROM applications WHERE user_id = ?)`, [userId]);
  await dbRun(
    `DELETE FROM applications WHERE user_id = ? AND id NOT IN
       (SELECT application_id FROM timeline_events WHERE source <> 'email')`,
    [userId],
  );
  await dbRun(`DELETE FROM review_items WHERE user_id = ? AND source = 'email' AND status = 'open'`, [userId]);
  await dbRun(`UPDATE applications SET first_response_at = NULL, last_response_type = NULL, last_response_at = NULL WHERE user_id = ?`, [userId]);
  await dbRun(`UPDATE email_messages SET parsed = FALSE, application_id = NULL WHERE user_id = ?`, [userId]);
  return reparseStoredEmails(userId);
}
