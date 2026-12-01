// SmartRecruiters adapter — extracts from jobs.smartrecruiters.com/my-applications
import type { ExtractedApplication } from '../../shared/types';
import { extractDatesFromContainer } from '../../shared/date-extractor';

export const SMARTRECRUITERS_PATTERNS = [
  /jobs\.smartrecruiters\.com/i,
  /smartrecruiters\.com\/my-applications/i,
];

export function isSmartRecruitersPortal(url: string): boolean {
  return SMARTRECRUITERS_PATTERNS.some(p => p.test(url));
}

export function extractSmartRecruitersApplications(doc: Document): ExtractedApplication[] {
  const apps: ExtractedApplication[] = [];

  const cards = doc.querySelectorAll(
    '.application-card, [class*="ApplicationCard"], li[class*="application"], .openings-list__item',
  );
  if (cards.length > 0) {
    cards.forEach(card => {
      const titleEl = card.querySelector('h3, h4, .job-title, a[class*="title"]');
      const statusEl = card.querySelector('.status, [class*="status"], .badge');
      const dateEl = card.querySelector('.date, time, [class*="date"]');

      if (titleEl) {
        const cardText = (card as HTMLElement).innerText || card.textContent || '';
        const dates = extractDatesFromContainer(cardText, card);
        apps.push({
          jobTitle: titleEl.textContent?.trim() || 'Unknown Position',
          statusRaw: statusEl?.textContent?.trim() || 'Submitted',
          ...dates,
          appliedDate: dates.appliedDate || dateEl?.textContent?.trim(),
        });
      }
    });
  }

  // Fallback
  if (apps.length === 0) {
    const text = doc.body?.innerText || doc.body?.textContent || '';
    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
    let title = '';
    for (const line of lines) {
      if (title && /submitted|rejected|closed|interview|withdrawn|in progress|reviewing|offer/i.test(line)) {
        apps.push({ jobTitle: title, statusRaw: line });
        title = '';
      } else if (line.length > 5 && line.length < 100 && /^[A-Z]/.test(line)) {
        title = line;
      }
    }
  }

  return apps;
}
