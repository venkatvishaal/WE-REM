// LinkedIn adapter — extracts from linkedin.com/my-items/saved-jobs and applications
import type { ExtractedApplication } from '../../shared/types';
import { extractDatesFromContainer } from '../../shared/date-extractor';

export const LINKEDIN_PATTERNS = [
  /linkedin\.com\/my-items/i,
  /linkedin\.com\/jobs\/tracker/i,
];

export function isLinkedInPortal(url: string): boolean {
  return LINKEDIN_PATTERNS.some(p => p.test(url));
}

export function extractLinkedInApplications(doc: Document): ExtractedApplication[] {
  const apps: ExtractedApplication[] = [];

  // LinkedIn's job tracker cards
  const cards = doc.querySelectorAll(
    '.job-card-container, [data-view-name="job-card"], li[class*="jobs-tracker"], .artdeco-entity-lockup',
  );
  cards.forEach(card => {
    const titleEl = card.querySelector(
      '.job-card-list__title, [class*="job-title"], a[class*="title"], .artdeco-entity-lockup__title',
    );
    const statusEl = card.querySelector(
      '[class*="status"], [class*="state"], .job-card-container__footer-item',
    );
    const dateEl = card.querySelector('time, [class*="date"], [class*="time"]');

    if (titleEl) {
      const cardText = (card as HTMLElement).innerText || card.textContent || '';
      const dates = extractDatesFromContainer(cardText, card);
      apps.push({
        jobTitle: titleEl.textContent?.trim() || 'Unknown Position',
        statusRaw: statusEl?.textContent?.trim() || 'Applied',
        ...dates,
        appliedDate: dates.appliedDate || dateEl?.getAttribute('datetime') || dateEl?.textContent?.trim(),
      });
    }
  });

  return apps;
}
