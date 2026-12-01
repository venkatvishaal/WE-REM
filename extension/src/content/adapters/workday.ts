// Workday adapter — extracts applications from *.myworkdayjobs.com/*/userHome
import type { ExtractedApplication } from '../../shared/types';
import { extractDatesFromContainer } from '../../shared/date-extractor';

export const WORKDAY_PATTERNS = [
  /\.wd\d+\.myworkdayjobs\.com/i,
  /\.myworkdayjobs\.com/i,
  /myworkday\.com/i,
];

export function isWorkdayPortal(url: string): boolean {
  return WORKDAY_PATTERNS.some(p => p.test(url));
}

export function extractWorkdayCompany(hostname: string): string {
  // company.wd5.myworkdayjobs.com -> company
  const parts = hostname.split('.');
  const name = parts[0];
  return name.charAt(0).toUpperCase() + name.slice(1);
}

export function extractWorkdayApplications(doc: Document): ExtractedApplication[] {
  const apps: ExtractedApplication[] = [];

  // Try structured data-automation-id selectors first (Workday's React app)
  const cards = doc.querySelectorAll(
    '[data-automation-id="applicationCard"], [data-automation-id="jobItem"], .css-1q2dra3, .WMMM, .WM2',
  );
  if (cards.length > 0) {
    cards.forEach(card => {
      const titleEl = card.querySelector(
        '[data-automation-id="jobTitle"], a[href*="/job/"], h3, .css-19uc56f',
      );
      const statusEl = card.querySelector(
        '[data-automation-id="applicationStatus"], [data-automation-id="processLabel"], .css-raavv0',
      );
      const reqIdEl = card.querySelector(
        '[data-automation-id="requisitionId"], [data-automation-id="jobReqId"]',
      );
      const dateEl = card.querySelector(
        '[data-automation-id="applicationDate"], [data-automation-id="dateApplied"]',
      );

      if (titleEl) {
        const cardText = (card as HTMLElement).innerText || card.textContent || '';
        const dates = extractDatesFromContainer(cardText, card);
        apps.push({
          jobTitle: titleEl.textContent?.trim() || 'Unknown Position',
          statusRaw: statusEl?.textContent?.trim() || 'Unknown',
          requisitionId: reqIdEl?.textContent?.trim()?.replace(/^(Req|Job)\s*#?:?\s*/i, ''),
          ...dates,
          appliedDate: dates.appliedDate || dateEl?.textContent?.trim(),
        });
      }
    });
  }

  // Fallback: parse raw text using line-by-line heuristics
  if (apps.length === 0) {
    const pageText = doc.body?.innerText || doc.body?.textContent || '';
    const lines = pageText.split('\n').map(l => l.trim()).filter(Boolean);
    let currentTitle = '';
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // Job titles are typically 3+ words, mixed case
      if (/^[A-Z][a-zA-Z0-9\s,\-\/&()]+$/.test(line) && line.split(/\s+/).length >= 2 && line.length < 120) {
        currentTitle = line;
      }
      // Status lines
      if (currentTitle && /applied|submitted|inactive|rejected|interview|offer|under review|in review|closed|archived|not selected|screening/i.test(line)) {
        const existing = apps.find(a => a.jobTitle === currentTitle);
        if (!existing) {
          const contextText = lines.slice(Math.max(0, i - 3), i + 4).join('\n');
          const reqMatch = contextText.match(/(?:Req|Job|Ref|ID)\s*#?:?\s*([A-Z0-9\-]{3,})/i);
          const dates = extractDatesFromContainer(contextText);
          apps.push({
            jobTitle: currentTitle,
            statusRaw: line,
            requisitionId: reqMatch?.[1],
            ...dates,
          });
        }
        currentTitle = '';
      }
    }
  }

  return apps;
}
