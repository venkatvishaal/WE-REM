// Amazon Jobs adapter — robustly extracts all active and archived applications from amazon.jobs
import type { ExtractedApplication } from '../../shared/types';

export const AMAZON_PATTERNS = [
  /amazon\.jobs/i,
  /hiring\.amazon\.com/i,
];

export function isAmazonPortal(url: string): boolean {
  return AMAZON_PATTERNS.some(p => p.test(url));
}

// Clean helper to test if a string is a valid job title (not a button, notice, or UI prompt)
function isValidJobTitle(str?: string | null): boolean {
  if (!str) return false;
  const s = str.trim();
  if (s.length < 3 || s.length > 150) return false;

  // Reject questions and interactive prompts
  if (s.includes('?') || s.endsWith('?')) return false;

  // Reject UI actions, notices and buttons
  if (/^(?:Job ID|Applied|Location|Role details|Withdraw|Application submitted|Under consideration|No longer under|Withdrawn|Showing|Active|Archived|We're not taking)/i.test(s)) return false;
  if (/interested in this position|withdraw application|read description|taking new applications|ask hiring assistant/i.test(s)) return false;
  if (/^role details\s*\|\s*withdraw/i.test(s)) return false;

  return true;
}

function extractStatusFromCard(cardText: string, cardEl?: HTMLElement): string {
  // Check designated badge/status elements first if present
  if (cardEl) {
    const statusBadges = cardEl.querySelectorAll('[class*="status"], [class*="badge"], [class*="pill"], [class*="state"], [class*="tag"]');
    for (const badge of statusBadges) {
      const bText = (badge.textContent || '').trim();
      if (/no longer (?:under |being )?consideration/i.test(bText)) return 'No longer under consideration';
      if (/under consideration/i.test(bText)) return 'Under consideration';
      if (/application submitted/i.test(bText)) return 'Application submitted';
      if (/\bwithdrawn\b/i.test(bText) && !/\bwithdraw\b$/i.test(bText)) return 'Withdrawn';
      if (/offer extended|\boffer\b/i.test(bText)) return 'Offer extended';
      if (/interview scheduled|\binterview\b/i.test(bText)) return 'Interview scheduled';
    }
  }

  // Precedence order across card text
  if (/no longer (?:under |being )?consideration/i.test(cardText)) {
    return 'No longer under consideration';
  }
  if (/under consideration/i.test(cardText)) {
    return 'Under consideration';
  }
  // Standalone "Withdrawn" (distinguish from "Withdraw" button)
  if (/\bwithdrawn\b/i.test(cardText) && !/withdraw application/i.test(cardText)) {
    return 'Withdrawn';
  }
  if (/offer extended/i.test(cardText)) {
    return 'Offer extended';
  }
  if (/interview scheduled/i.test(cardText)) {
    return 'Interview scheduled';
  }
  if (/application submitted/i.test(cardText)) {
    return 'Application submitted';
  }

  return 'Application submitted';
}

export function extractAmazonApplications(doc: Document): ExtractedApplication[] {
  const apps: ExtractedApplication[] = [];
  const seenIds = new Set<string>();

  // ── Strategy 1: Find elements containing "Job ID: <number>" anywhere in DOM ──
  const allElements = doc.querySelectorAll('div, li, article, section, [data-test-id*="application"], [class*="application"]');
  const cardElements: HTMLElement[] = [];

  allElements.forEach(el => {
    const htmlEl = el as HTMLElement;
    const text = htmlEl.textContent || '';
    if (/Job ID\s*:\s*\d+/i.test(text)) {
      // Must contain only ONE Job ID to be an individual card
      const count = (text.match(/Job ID\s*:\s*\d+/gi) || []).length;
      if (count === 1) {
        cardElements.push(htmlEl);
      }
    }
  });

  // Keep the outermost container element for each unique Job ID
  const cardByReqId = new Map<string, HTMLElement>();
  for (const card of cardElements) {
    const m = (card.textContent || '').match(/Job ID\s*:\s*(\d+)/i);
    if (!m) continue;
    const reqId = m[1];
    const existing = cardByReqId.get(reqId);
    if (!existing) {
      cardByReqId.set(reqId, card);
    } else {
      // Prefer the container that contains heading/link and location
      if (!existing.contains(card)) {
        // card is an ancestor or larger container
        if (card.contains(existing)) {
          cardByReqId.set(reqId, card);
        }
      }
    }
  }

  cardByReqId.forEach((card, reqId) => {
    if (seenIds.has(reqId)) return;

    const cardText = card.innerText || card.textContent || '';

    // Applied date (e.g. "Applied: Nov 21, 2026" or "Applied: Jul 8, 2026")
    let appliedDate: string | undefined;
    const dateMatch = cardText.match(/Applied\s*:\s*([A-Za-z]+ \d{1,2}, \d{4}|\d{4}-\d{2}-\d{2})/i);
    if (dateMatch) appliedDate = dateMatch[1];

    // Status
    const statusRaw = extractStatusFromCard(cardText, card);

    // Job Title: Look for links or headings first
    let jobTitle = '';
    const titleCandidates = card.querySelectorAll('h1, h2, h3, h4, h5, a[href*="/jobs/"], a[href*="application"], [class*="title"], [class*="header"], [class*="role"]');
    for (const el of titleCandidates) {
      const text = (el.textContent || '').trim();
      if (isValidJobTitle(text)) {
        jobTitle = text;
        break;
      }
    }

    // Fallback: check general <a> links inside card
    if (!jobTitle) {
      const links = card.querySelectorAll('a');
      for (const el of links) {
        const text = (el.textContent || '').trim();
        if (isValidJobTitle(text)) {
          jobTitle = text;
          break;
        }
      }
    }

    // Fallback: check text line immediately before "Job ID:"
    if (!jobTitle) {
      const lines = cardText.split('\n').map(l => l.trim()).filter(Boolean);
      const idIdx = lines.findIndex(l => /Job ID\s*:\s*\d+/i.test(l));
      if (idIdx > 0) {
        for (let j = idIdx - 1; j >= 0; j--) {
          if (isValidJobTitle(lines[j])) {
            jobTitle = lines[j];
            break;
          }
        }
      }
    }

    // Location
    let location: string | undefined;
    const locMatch = cardText.match(/Location\s*\n\s*([^\n]+)/i) || cardText.match(/([A-Z]{2},\s*[A-Z]{2},\s*[A-Za-z\s]+)/);
    if (locMatch) location = (locMatch[1] || locMatch[0]).trim();

    if (jobTitle && isValidJobTitle(jobTitle)) {
      seenIds.add(reqId);
      apps.push({
        jobTitle: jobTitle.replace(/\s+/g, ' ').trim(),
        statusRaw,
        requisitionId: reqId,
        appliedDate,
        location,
      });
    }
  });

  // ── Strategy 2: Text block parser fallback (if DOM containers were completely virtualized) ──
  if (apps.length === 0) {
    const fullText = doc.body.innerText || doc.body.textContent || '';
    const lines = fullText.split('\n').map(l => l.trim()).filter(Boolean);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const idMatch = line.match(/Job ID\s*:\s*(\d+)/i);
      if (idMatch) {
        const reqId = idMatch[1];
        if (seenIds.has(reqId)) continue;

        const dateMatch = line.match(/Applied\s*:\s*([A-Za-z]+ \d{1,2}, \d{4}|\d{4}-\d{2}-\d{2})/i);
        const appliedDate = dateMatch ? dateMatch[1] : undefined;

        // Context window around this line
        const windowLines = lines.slice(Math.max(0, i - 6), i + 6);
        const windowText = windowLines.join('\n');
        const statusRaw = extractStatusFromCard(windowText);

        let jobTitle = '';
        for (let j = i - 1; j >= Math.max(0, i - 6); j--) {
          if (isValidJobTitle(lines[j])) {
            jobTitle = lines[j];
            break;
          }
        }

        if (jobTitle && isValidJobTitle(jobTitle)) {
          seenIds.add(reqId);
          apps.push({
            jobTitle: jobTitle.replace(/\s+/g, ' ').trim(),
            statusRaw,
            requisitionId: reqId,
            appliedDate,
          });
        }
      }
    }
  }

  return apps;
}
