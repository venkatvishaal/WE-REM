// Google Careers adapter — extracts from google.com/about/careers/applications
import type { ExtractedApplication } from '../../shared/types';
import { extractDatesFromContainer } from '../../shared/date-extractor';

export const GOOGLE_PATTERNS = [
  /google\.com\/about\/careers/i,
  /careers\.google\.com/i,
];

export function isGooglePortal(url: string): boolean {
  return GOOGLE_PATTERNS.some(p => p.test(url));
}

export function extractGoogleApplications(doc: Document): ExtractedApplication[] {
  const apps: ExtractedApplication[] = [];

  // Google uses material design cards
  const cards = doc.querySelectorAll(
    '.application-card, [data-application-id], mat-card, .gc-card, li[class*="application"]',
  );
  if (cards.length > 0) {
    cards.forEach(card => {
      const titleEl = card.querySelector('h2, h3, .title, [class*="job-title"], [class*="role-name"]');
      const statusEl = card.querySelector('[class*="status"], .chip, .badge, [class*="state"]');
      const locationEl = card.querySelector('[class*="location"], [class*="office"]');

      if (titleEl) {
        const cardText = (card as HTMLElement).innerText || card.textContent || '';
        const dates = extractDatesFromContainer(cardText, card);
        apps.push({
          jobTitle: titleEl.textContent?.trim() || 'Unknown Position',
          statusRaw: statusEl?.textContent?.trim() || 'Submitted',
          ...dates,
          location: locationEl?.textContent?.trim(),
        });
      }
    });
  }

  // Fallback: text parsing
  if (apps.length === 0) {
    const text = doc.body?.innerText || doc.body?.textContent || '';
    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
    let title = '';
    for (const line of lines) {
      if (/not selected|submitted|interview|rejected|offer|under review/i.test(line) && title) {
        apps.push({ jobTitle: title, statusRaw: line });
        title = '';
      } else if (/^[A-Z]/.test(line) && line.length > 10 && line.length < 100 && !line.includes('Google')) {
        title = line;
      }
    }
  }

  return apps;
}
