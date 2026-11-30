// Amazon Jobs adapter — extracts all active and archived applications from amazon.jobs
import type { ExtractedApplication } from '../../shared/types';

export const AMAZON_PATTERNS = [
  /amazon\.jobs/i,
  /hiring\.amazon\.com/i,
];

export function isAmazonPortal(url: string): boolean {
  return AMAZON_PATTERNS.some(p => p.test(url));
}

// Clean helper to test if a string is a valid job title (not a UI button or question)
function isValidJobTitle(str?: string | null): boolean {
  if (!str) return false;
  const s = str.trim();
  if (s.length < 3 || s.length > 150) return false;
  if (s.endsWith('?') || s.includes('?')) return false; // "No longer interested in this position?"
  if (/^(Job ID|Applied|Location|Role details|Withdraw|Application submitted|Under consideration|No longer under|Withdrawn|Showing|Active|Archived|We're not taking)/i.test(s)) return false;
  if (/interested in this position|read description|taking new applications/i.test(s)) return false;
  return true;
}

export function extractAmazonApplications(doc: Document): ExtractedApplication[] {
  const apps: ExtractedApplication[] = [];
  const seenIds = new Set<string>();

  // ── Strategy 1: DOM Container Traversal via "Job ID" text nodes ──
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const jobIdNodes: Text[] = [];
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (/Job ID\s*:\s*[0-9]+/i.test(node.nodeValue || '')) {
      jobIdNodes.push(node);
    }
  }

  for (const textNode of jobIdNodes) {
    const nodeText = textNode.nodeValue || '';
    const idMatch = nodeText.match(/Job ID\s*:\s*([0-9]+)/i);
    if (!idMatch) continue;
    const reqId = idMatch[1];
    if (seenIds.has(reqId)) continue;

    // Applied date (e.g. "Applied: Nov 21, 2026" or "Applied: Jul 8, 2026")
    let appliedDate: string | undefined;
    const dateMatch = (textNode.parentElement?.textContent || '').match(/Applied\s*:\s*([A-Za-z]+ \d{1,2}, \d{4}|\d{4}-\d{2}-\d{2})/i);
    if (dateMatch) appliedDate = dateMatch[1];

    // Find card container by walking up parents
    let card: HTMLElement | null = textNode.parentElement;
    let bestCard: HTMLElement | null = card;
    for (let depth = 0; depth < 8; depth++) {
      if (!card?.parentElement || card.parentElement === doc.body) break;
      const parent = card.parentElement;
      const count = (parent.innerText || '').match(/Job ID\s*:/gi)?.length || 0;
      if (count > 1) {
        break; // Stop before merging multiple cards
      }
      card = parent;
      bestCard = card;
    }

    if (bestCard) {
      const cardText = bestCard.innerText || '';

      // ── Extract Status ──
      let statusRaw = 'Application submitted';
      if (/No longer (?:under |being )?consideration/i.test(cardText)) {
        statusRaw = 'No longer under consideration';
      } else if (/Under consideration/i.test(cardText)) {
        statusRaw = 'Under consideration';
      } else if (/\bWithdrawn\b/i.test(cardText)) {
        statusRaw = 'Withdrawn';
      } else if (/\bOffer\b/i.test(cardText)) {
        statusRaw = 'Offer extended';
      } else if (/\bInterview\b/i.test(cardText)) {
        statusRaw = 'Interview scheduled';
      } else if (/Application submitted/i.test(cardText)) {
        statusRaw = 'Application submitted';
      }

      // ── Extract Job Title ──
      let jobTitle = '';

      // Check heading or link elements inside bestCard first
      const titleCandidates = bestCard.querySelectorAll('h1, h2, h3, h4, h5, a, [class*="title"], [class*="header"]');
      for (const el of titleCandidates) {
        const text = el.textContent?.trim();
        if (isValidJobTitle(text)) {
          jobTitle = text!;
          break;
        }
      }

      // If not found, use line immediately preceding "Job ID:"
      if (!jobTitle) {
        const lines = cardText.split('\n').map(l => l.trim()).filter(Boolean);
        const jobIdLineIdx = lines.findIndex(l => /Job ID\s*:/i.test(l));
        if (jobIdLineIdx > 0) {
          for (let j = jobIdLineIdx - 1; j >= 0; j--) {
            if (isValidJobTitle(lines[j])) {
              jobTitle = lines[j];
              break;
            }
          }
        }
      }

      // Extract Location
      let location: string | undefined;
      const locMatch = cardText.match(/Location\s*\n\s*([^\n]+)/i) || cardText.match(/(?:[A-Z]{2},\s*[A-Z]{2},\s*[A-Za-z\s]+)/);
      if (locMatch) location = locMatch[1] || locMatch[0];

      if (jobTitle && isValidJobTitle(jobTitle)) {
        seenIds.add(reqId);
        apps.push({
          jobTitle: jobTitle.replace(/\s+/g, ' ').trim(),
          statusRaw,
          requisitionId: reqId,
          appliedDate,
          location: location?.trim(),
        });
      }
    }
  }

  // ── Strategy 2: Text block parser fallback ──
  if (apps.length === 0) {
    const fullText = doc.body.innerText;
    const lines = fullText.split('\n').map(l => l.trim()).filter(Boolean);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const idMatch = line.match(/Job ID\s*:\s*([0-9]+)/i);
      if (idMatch) {
        const reqId = idMatch[1];
        if (seenIds.has(reqId)) continue;

        const dateMatch = line.match(/Applied\s*:\s*([A-Za-z]+ \d{1,2}, \d{4}|\d{4}-\d{2}-\d{2})/i);
        const appliedDate = dateMatch ? dateMatch[1] : undefined;

        // Context around this line
        const windowLines = lines.slice(Math.max(0, i - 4), i + 4);
        const windowText = windowLines.join('\n');

        let statusRaw = 'Application submitted';
        if (/No longer under consideration/i.test(windowText)) statusRaw = 'No longer under consideration';
        else if (/Under consideration/i.test(windowText)) statusRaw = 'Under consideration';
        else if (/Withdrawn/i.test(windowText)) statusRaw = 'Withdrawn';
        else if (/Offer/i.test(windowText)) statusRaw = 'Offer extended';

        // Find the job title line preceding "Job ID:"
        let jobTitle = '';
        for (let j = i - 1; j >= Math.max(0, i - 4); j--) {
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
