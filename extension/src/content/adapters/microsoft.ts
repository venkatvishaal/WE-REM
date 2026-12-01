// Microsoft Careers adapter — extracts from jobs.careers.microsoft.com
import type { ExtractedApplication } from '../../shared/types';
import { extractDatesFromContainer } from '../../shared/date-extractor';

export const MICROSOFT_PATTERNS = [
  /jobs\.careers\.microsoft\.com/i,
  /careers\.microsoft\.com/i,
];

export function isMicrosoftPortal(url: string): boolean {
  return MICROSOFT_PATTERNS.some(p => p.test(url));
}

export function extractMicrosoftApplications(doc: Document): ExtractedApplication[] {
  const apps: ExtractedApplication[] = [];

  // Microsoft Action Center cards
  const cards = doc.querySelectorAll(
    '.job-application-card, [data-testid="application-card"], .ms-Stack [role="listitem"], tr[class*="application"]',
  );
  if (cards.length > 0) {
    cards.forEach(card => {
      const titleEl = card.querySelector('h3, h4, .job-title, [data-testid="job-title"], a[href*="/job/"]');
      const statusEl = card.querySelector('.status, [data-testid="status"], .badge, [class*="status"]');
      const idEl = card.querySelector('[data-testid="job-id"], .job-id, .req-id');
      const dateEl = card.querySelector('[data-testid="date-applied"], .date, time');

      if (titleEl) {
        const cardText = (card as HTMLElement).innerText || card.textContent || '';
        const dates = extractDatesFromContainer(cardText, card);
        apps.push({
          jobTitle: titleEl.textContent?.trim() || 'Unknown Position',
          statusRaw: statusEl?.textContent?.trim() || 'Unknown',
          requisitionId: idEl?.textContent?.trim(),
          ...dates,
          appliedDate: dates.appliedDate || dateEl?.textContent?.trim() || dateEl?.getAttribute('datetime') || undefined,
        });
      }
    });
  }

  // Fallback: text-based
  if (apps.length === 0) {
    const text = doc.body?.innerText || doc.body?.textContent || '';
    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
    let title = '';
    for (const line of lines) {
      if (title && /inactive|active|not proceeding|pending|submitted|under review|interview|offer/i.test(line)) {
        apps.push({ jobTitle: title, statusRaw: line });
        title = '';
      } else if (/engineer|manager|scientist|researcher|designer|program|principal|senior|staff/i.test(line) && line.length < 120) {
        title = line;
      }
    }
  }

  return apps;
}
