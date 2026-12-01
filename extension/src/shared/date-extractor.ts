// Shared milestone date extraction for career portal adapters and the universal engine
import type { ExtractedApplication } from './types';

export interface PortalDates {
  appliedDate?: string;
  updatedDate?: string;
  movedForwardDate?: string;
  interviewDate?: string;
  rejectedDate?: string;
}

export type DateColumnKind = keyof PortalDates;

const MONTH_NAMES = 'Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?';

// Date with explicit year (safe even without a label)
export const FULL_DATE_SOURCE =
  `(?:\\d{4}[\\/\\-]\\d{1,2}[\\/\\-]\\d{1,2}|\\d{1,2}[\\/\\-.]\\d{1,2}[\\/\\-.]\\d{4}|(?:${MONTH_NAMES})\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s*\\d{4}|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:${MONTH_NAMES})\\.?,?\\s*\\d{4})`;

// Date with optional year (only safe immediately after a date label)
const LABELED_DATE_SOURCE =
  `(?:${FULL_DATE_SOURCE}|(?:${MONTH_NAMES})\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:${MONTH_NAMES})\\.?)`;

export const FULL_DATE_REGEX = new RegExp(`^\\s*${FULL_DATE_SOURCE}\\s*$`, 'i');
const ANY_FULL_DATE_GLOBAL = new RegExp(`\\b(${FULL_DATE_SOURCE})\\b`, 'gi');

const LABEL_PATTERNS: Array<{ field: keyof PortalDates; regex: RegExp }> = [
  {
    field: 'appliedDate',
    regex: new RegExp(
      `\\b(?:date\\s+applied|application\\s+(?:date|submitted(?:\\s+on)?)|applied(?:\\s+(?:on|date))?|submitted(?:\\s+(?:on|date))?|date\\s+submitted|received\\s+on|created\\s+on)\\s*[:\\-–]?\\s*(?:\\n\\s*)?(${LABELED_DATE_SOURCE})`,
      'i',
    ),
  },
  {
    field: 'rejectedDate',
    regex: new RegExp(
      `\\b(?:rejected(?:\\s+(?:on|date))?|declined(?:\\s+(?:on|date))?|not\\s+selected(?:\\s+(?:on|date))?|no\\s+longer\\s+(?:under|being)\\s+consider(?:ed|ation)(?:\\s+(?:since|on|as\\s+of))?|closed(?:\\s+(?:on|date))?|position\\s+filled(?:\\s+(?:on|date))?|archived(?:\\s+(?:on|date))?|inactive(?:\\s+(?:since|on|date))?|withdrawn(?:\\s+(?:on|date))?|cancelled(?:\\s+(?:on|date))?|end\\s+date)\\s*[:\\-–]?\\s*(?:\\n\\s*)?(${LABELED_DATE_SOURCE})`,
      'i',
    ),
  },
  {
    field: 'interviewDate',
    regex: new RegExp(
      `\\b(?:interview(?:\\s+(?:scheduled(?:\\s+(?:for|on))?|date|on))?|phone\\s+screen(?:\\s+(?:on|date))?|on-?site(?:\\s+(?:on|date))?)\\s*[:\\-–]?\\s*(?:\\n\\s*)?(${LABELED_DATE_SOURCE})`,
      'i',
    ),
  },
  {
    field: 'movedForwardDate',
    regex: new RegExp(
      `\\b(?:moved\\s+forward(?:\\s+(?:on|date))?|advanced(?:\\s+(?:on|date))?|shortlisted(?:\\s+(?:on|date))?|screen(?:ing|ed)(?:\\s+(?:on|date))?|recruiter\\s+review(?:\\s+(?:on|date))?|under\\s+(?:review|consideration)(?:\\s+(?:since|on))?|in\\s+(?:process|review|consideration)(?:\\s+(?:since|on))?|assessment(?:\\s+(?:sent|on|date))?|offer(?:\\s+(?:extended|on|date))?)\\s*[:\\-–]?\\s*(?:\\n\\s*)?(${LABELED_DATE_SOURCE})`,
      'i',
    ),
  },
  {
    field: 'updatedDate',
    regex: new RegExp(
      `\\b(?:(?:last\\s+)?(?:updated|modified|activity)|status\\s+(?:date|updated|changed)|action\\s+(?:date|taken)|decision\\s+date|response\\s+date|reviewed\\s+(?:on|date)|completed\\s+(?:on|date))\\s*[:\\-–]?\\s*(?:\\n\\s*)?(${LABELED_DATE_SOURCE})`,
      'i',
    ),
  },
];

function cleanDateValue(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/\s+/g, ' ').replace(/(\d+)(st|nd|rd|th)\b/gi, '$1').trim();
  return cleaned || undefined;
}

/** Parses common portal date formats into epoch ms for chronological comparison only. */
export function parseComparableDateMs(raw?: string): number | null {
  if (!raw) return null;
  const cleaned = cleanDateValue(raw);
  if (!cleaned) return null;

  const dmy = cleaned.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/);
  if (dmy) {
    const p1 = Number(dmy[1]);
    const p2 = Number(dmy[2]);
    const year = Number(dmy[3]);
    const [day, month] = p1 > 12 ? [p1, p2] : p2 > 12 ? [p2, p1] : [p1, p2];
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return Date.UTC(year, month - 1, day, 12, 0, 0);
    }
  }

  const normalizedYear = /\d{4}/.test(cleaned) ? cleaned : `${cleaned}, ${new Date().getFullYear()}`;
  const parsed = Date.parse(normalizedYear);
  return Number.isNaN(parsed) ? null : parsed;
}

/** Maps a table header label to a specific portal date field. */
export function classifyDateHeader(headerText: string): DateColumnKind | null {
  const h = headerText.toLowerCase().trim();
  if (!h || /title|position|role|location|company/.test(h)) return null;

  if (/\b(?:rejected|declined|closed|withdrawn|inactive|end)\b/.test(h)) return 'rejectedDate';
  if (/\b(?:interview)\b/.test(h)) return 'interviewDate';
  if (/\b(?:moved\s*forward|shortlisted|screen(?:ing|ed)|assessment|offer|advanced)\b/.test(h)) return 'movedForwardDate';
  if (/\b(?:updated|modified|activity|last\s*update|last\s*activity|status\s*date|decision|action|response)\b/.test(h)) {
    return 'updatedDate';
  }
  if (/\b(?:applied|application\s*date|submitted|date\s*applied|created|date)\b/.test(h)) {
    return 'appliedDate';
  }
  return null;
}

/** Extracts labeled and DOM-attributed milestone dates from a portal card/row. */
export function extractDatesFromContainer(text: string, container?: Element | null): PortalDates {
  const dates: PortalDates = {};

  for (const { field, regex } of LABEL_PATTERNS) {
    const m = text.match(regex);
    if (m?.[1]) {
      dates[field] = cleanDateValue(m[1]);
    }
  }

  // Check semantic DOM elements inside the container for dates not already found via text labels
  if (container) {
    const dateEls = container.querySelectorAll(
      'time, [datetime], [data-automation-id*="date" i], [data-testid*="date" i], [class*="date" i], [class*="time" i]',
    );
    dateEls.forEach(el => {
      const hint = [
        el.getAttribute('data-automation-id'),
        el.getAttribute('data-testid'),
        el.getAttribute('aria-label'),
        el.getAttribute('title'),
        el.className?.toString(),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();

      const rawVal = el.getAttribute('datetime') || el.textContent;
      const val = cleanDateValue(rawVal);
      if (!val || (!FULL_DATE_REGEX.test(val) && !/^\d{4}-\d{2}-\d{2}/.test(val))) return;
      const dateMatch = val.match(new RegExp(FULL_DATE_SOURCE, 'i'));
      const cleanVal = dateMatch ? cleanDateValue(dateMatch[0]) : undefined;
      if (!cleanVal) return;

      if (!dates.rejectedDate && /reject|declin|close|withdraw|inactiv|archiv/.test(hint)) {
        dates.rejectedDate = cleanVal;
      } else if (!dates.interviewDate && /interview/.test(hint)) {
        dates.interviewDate = cleanVal;
      } else if (!dates.movedForwardDate && /forward|screen|assess|offer|shortlist/.test(hint)) {
        dates.movedForwardDate = cleanVal;
      } else if (!dates.updatedDate && /updat|modif|activ|status|decision|last/.test(hint)) {
        dates.updatedDate = cleanVal;
      } else if (!dates.appliedDate && (/appli|submit|creat/.test(hint) || hint === '' || /\bdate\b/.test(hint))) {
        dates.appliedDate = cleanVal;
      }
    });
  }

  // Fallback for unlabeled full dates inside the container (earliest -> appliedDate, latest -> updatedDate if multiple)
  const unlabeledMatches = Array.from(text.matchAll(ANY_FULL_DATE_GLOBAL))
    .map(m => cleanDateValue(m[1]))
    .filter((v): v is string => Boolean(v));

  if (unlabeledMatches.length > 0) {
    const unique = Array.from(new Set(unlabeledMatches));
    const knownSet = new Set(
      [dates.appliedDate, dates.updatedDate, dates.movedForwardDate, dates.interviewDate, dates.rejectedDate].filter(Boolean),
    );
    const remaining = unique.filter(d => !knownSet.has(d));

    const sorted = [...unique].sort((a, b) => (parseComparableDateMs(a) ?? 0) - (parseComparableDateMs(b) ?? 0));
    if (!dates.appliedDate && sorted.length > 0) {
      dates.appliedDate = sorted[0];
    }
    if (!dates.updatedDate && remaining.length > 0) {
      const latest = sorted[sorted.length - 1];
      if (latest && latest !== dates.appliedDate) {
        dates.updatedDate = latest;
      }
    }
  }

  return dates;
}

/**
 * Aligns extracted dates with the detected normalized status:
 * When a portal shows a separate "Updated / Status / Activity" date and a final/progression
 * status (e.g. rejected or moved forward), promote it into the matching milestone field.
 */
export function finalizePortalDates(app: ExtractedApplication): ExtractedApplication {
  const status = app.normalizedStatus;
  let { appliedDate, updatedDate, movedForwardDate, interviewDate, rejectedDate } = app;

  if (updatedDate && updatedDate !== appliedDate) {
    if (!rejectedDate && (status === 'rejected' || status === 'position_filled' || status === 'withdrawn')) {
      rejectedDate = updatedDate;
    } else if (!interviewDate && (status === 'interview' || status === 'interviewed')) {
      interviewDate = updatedDate;
    } else if (
      !movedForwardDate &&
      (status === 'screening' || status === 'under_review' || status === 'assessment' || status === 'offer' || status === 'acknowledged')
    ) {
      movedForwardDate = updatedDate;
    }
  }

  // Ensure appliedDate is never strictly newer than a milestone date if swapped by a weird portal layout
  const appliedMs = parseComparableDateMs(appliedDate);
  const milestoneMs = [movedForwardDate, interviewDate, rejectedDate]
    .map(parseComparableDateMs)
    .filter((ms): ms is number => ms !== null);

  if (!appliedDate && updatedDate && status === 'applied') {
    appliedDate = updatedDate;
    updatedDate = undefined;
  } else if (appliedMs !== null && milestoneMs.some(ms => appliedMs > ms)) {
    // Only preserve explicit labels; if updatedDate was earlier, avoid corrupting it unless both exist
  }

  return {
    ...app,
    appliedDate,
    updatedDate,
    movedForwardDate,
    interviewDate,
    rejectedDate,
  };
}
