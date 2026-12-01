// Labelled examples that teach the classifier the hard distinctions (PRD 13). Paired on purpose:
// each positive has a look-alike negative. Anonymised; no real personal data.
// A few relevant ones are put into every prompt (few-shot). The frozen test set lives in eval-set.ts
// and must never be copied here, or the evaluation measures memory instead of judgement.
import type { EventType } from '../domain/status';

export interface LabelledExample {
  kind: 'email' | 'portal';
  text: string;
  event: EventType;
  jobRelated: boolean;
  evidence: string;
  why: string;
}

export const EXAMPLES: LabelledExample[] = [
  // Offers vs promotions, buttons and disclaimers
  { kind: 'portal', text: 'Card: "Data Analyst Intern – Req 4471 – Status: In Process". Button: "Claim offer"',
    event: 'APPLICATION_UNDER_REVIEW', jobRelated: true, evidence: 'Status: In Process',
    why: '"Claim offer" is a button/promotion on the page, not the application status. The status field says In Process.' },
  { kind: 'email', text: 'Subject: Claim your offer before Sunday! Body: Get 40% off premium interview prep. Claim offer now.',
    event: 'STATUS_UNCLEAR', jobRelated: false, evidence: 'Get 40% off premium interview prep',
    why: 'Marketing promotion. "Claim your offer" is a discount, not a job offer.' },
  { kind: 'email', text: 'Subject: Offer Letter – Software Engineer Intern. Body: We are pleased to offer you the position of Software Engineer Intern starting June 2027. Please review the attached offer letter.',
    event: 'OFFER_RECEIVED', jobRelated: true, evidence: 'We are pleased to offer you the position of Software Engineer Intern',
    why: 'An explicit employment offer made to the candidate for a named role.' },
  { kind: 'email', text: 'Subject: Your application. Body: Thank you for applying. Please note that no job offer is final unless a formal offer letter is extended by HR. Beware of fraudulent offers.',
    event: 'APPLICATION_ACKNOWLEDGED', jobRelated: true, evidence: 'Thank you for applying',
    why: 'The offer words are a legal disclaimer and fraud warning, not an offer.' },
  { kind: 'portal', text: 'Card: "Analyst – Status: Offer Extended – Updated 12/03/2026". Buttons: "View offer", "Decline offer"',
    event: 'OFFER_RECEIVED', jobRelated: true, evidence: 'Status: Offer Extended',
    why: 'The status field itself says Offer Extended; the buttons only confirm it.' },

  // Submission vs reminder vs invitation
  { kind: 'email', text: 'Subject: Application submitted successfully. Body: Your application for Backend Engineer (Req R-2231) has been submitted.',
    event: 'APPLICATION_SUBMITTED', jobRelated: true, evidence: 'Your application for Backend Engineer (Req R-2231) has been submitted',
    why: 'Explicit submission confirmation.' },
  { kind: 'email', text: 'Subject: You left something behind. Body: Your application for Backend Engineer is incomplete. Complete your application to be considered.',
    event: 'APPLICATION_STARTED', jobRelated: true, evidence: 'Your application for Backend Engineer is incomplete',
    why: 'A reminder about an unfinished application. Nothing was submitted.' },
  { kind: 'email', text: 'Subject: 25 new jobs for you. Body: Software Engineer at Acme, Data Analyst at Globex … Apply now.',
    event: 'STATUS_UNCLEAR', jobRelated: false, evidence: '25 new jobs for you',
    why: 'Job alert. Mentioning companies and roles is not an application.' },
  { kind: 'email', text: 'Subject: Thank you for applying to Acme. Body: We have received your application for Product Analyst and will review it.',
    event: 'APPLICATION_ACKNOWLEDGED', jobRelated: true, evidence: 'We have received your application for Product Analyst',
    why: 'Acknowledgement of a submitted application.' },
  { kind: 'email', text: 'Subject: Thanks for registering! Body: Thank you for registering for our Cloud Careers webinar on Friday.',
    event: 'STATUS_UNCLEAR', jobRelated: false, evidence: 'registering for our Cloud Careers webinar',
    why: 'Event registration, not a job application.' },

  // Review vs progression vs stage
  { kind: 'email', text: 'Subject: Application update. Body: Your profile is under consideration by the hiring team.',
    event: 'APPLICATION_UNDER_REVIEW', jobRelated: true, evidence: 'Your profile is under consideration',
    why: 'Being reviewed is not passing a stage.' },
  { kind: 'email', text: 'Subject: Next steps. Body: Congratulations, you have been shortlisted for the next round for the Data Engineer role.',
    event: 'STAGE_ADVANCED', jobRelated: true, evidence: 'you have been shortlisted for the next round',
    why: 'Explicit progression; the exact stage is not named.' },
  { kind: 'email', text: 'Subject: You are shortlisted for HackVega 2.0! Body: Round 2 of the hackathon starts Monday.',
    event: 'STATUS_UNCLEAR', jobRelated: false, evidence: 'shortlisted for HackVega 2.0',
    why: 'A hackathon/contest shortlist, not a job application stage.' },
  { kind: 'email', text: 'Subject: Online assessment invitation. Body: Please complete the HackerRank coding test within 5 days.',
    event: 'ASSESSMENT_INVITED', jobRelated: true, evidence: 'Please complete the HackerRank coding test',
    why: 'Assessment invitation.' },
  { kind: 'email', text: 'Subject: Interview availability. Body: Please select an interview slot for your technical interview using the link below.',
    event: 'INTERVIEW_INVITED', jobRelated: true, evidence: 'Please select an interview slot',
    why: 'Interview invitation.' },
  { kind: 'email', text: 'Subject: Thanks for interviewing with us. Body: Thank you for taking the time to interview yesterday. We will get back to you soon.',
    event: 'INTERVIEW_COMPLETED', jobRelated: true, evidence: 'Thank you for taking the time to interview yesterday',
    why: 'The interview already happened.' },

  // Rejection vs role closed vs on hold
  { kind: 'email', text: 'Subject: Update on your application. Body: After careful consideration we will not be moving forward with your application.',
    event: 'REJECTION_RECEIVED', jobRelated: true, evidence: 'we will not be moving forward with your application',
    why: 'Explicit decision about the candidate.' },
  { kind: 'email', text: 'Subject: Requisition update. Body: The position you applied for has been cancelled and is no longer open.',
    event: 'ROLE_CLOSED', jobRelated: true, evidence: 'The position you applied for has been cancelled',
    why: 'The role closed; nothing says the candidate was rejected.' },
  { kind: 'email', text: 'Subject: Hiring update. Body: The hiring process for this role is currently on hold. We will reach out when it resumes.',
    event: 'PROCESS_ON_HOLD', jobRelated: true, evidence: 'The hiring process for this role is currently on hold',
    why: 'Paused, not closed or rejected.' },

  // Threads and same-company roles
  { kind: 'email', text: 'Subject: Re: Interview schedule. Body: Tuesday 3pm works for me, thanks! > On Mon, Recruiter wrote: Unfortunately the earlier role was filled.',
    event: 'INTERVIEW_SCHEDULED', jobRelated: true, evidence: 'Tuesday 3pm works for me',
    why: 'Only the newest message counts. The quoted text is old history.' },
  { kind: 'email', text: 'Subject: Google Forms: Thanks for filling in Cloud Security Training – Registration Form',
    event: 'STATUS_UNCLEAR', jobRelated: false, evidence: 'Cloud Security Training – Registration Form',
    why: 'A training registration form, not a hiring form.' },
];

const words = (s: string) => new Set(s.toLowerCase().match(/[a-z]{4,}/g) || []);

/** The `n` examples sharing the most words with `text` (cheap relevance; always keeps the offer pair). */
export function pickExamples(text: string, kind: 'email' | 'portal', n = 5): LabelledExample[] {
  const w = words(text);
  const scored = EXAMPLES.map((e) => {
    let score = e.kind === kind ? 1 : 0;
    for (const x of words(e.text)) if (w.has(x)) score++;
    return { e, score };
  }).sort((a, b) => b.score - a.score);
  const picked = scored.slice(0, n).map((x) => x.e);
  // The offer-vs-promotion distinction is the costliest mistake; always show it when "offer" appears
  if (/\boffer/i.test(text)) for (const e of EXAMPLES.slice(0, 3)) if (!picked.includes(e)) picked.push(e);
  return picked;
}
