// Universal Heuristic Engine — detects candidate dashboards on unknown portals
import type { ExtractedApplication } from '../shared/types';
import { normalizeStatus } from '../shared/status-rules';

// ── Page Detection ──────────────────────────────────────────────
const DASHBOARD_INDICATORS = [
  /my applications/i,
  /application status/i,
  /candidate home/i,
  /candidate dashboard/i,
  /application dashboard/i,
  /job submissions/i,
  /submission history/i,
  /applied jobs/i,
  /your applications/i,
  /application tracker/i,
  /job applications/i,
  /application history/i,
  /applications overview/i,
];

export function isLikelyCandidateDashboard(doc: Document): boolean {
  const text = (doc.title + ' ' + doc.body.innerText.slice(0, 3000)).toLowerCase();
  const matchCount = DASHBOARD_INDICATORS.filter(p => p.test(text)).length;
  if (matchCount === 0) return false;

  const hasTable = doc.querySelectorAll('table tbody tr').length >= 1;
  const hasCards = doc.querySelectorAll(
    '[class*="card"], [class*="application"], article, [class*="job"], [role="listitem"]',
  ).length >= 1;
  const hasList = doc.querySelectorAll('ul li, ol li').length >= 2;

  return hasTable || hasCards || hasList;
}

// ── Status-bearing text detection ───────────────────────────────
const STATUS_KEYWORDS = /applied|submitted|rejected|inactive|archived|interview|offer|under review|closed|screening|assessment|withdrawn|not selected|in progress|pending|reviewing|declined/i;

const INVALID_JOB_TITLES = /^(?:Company|Role|Status|Response|Interview|Applied|Last Activity|Actions|Action|Date|Job Title|Location|Requisition|Req ID|Details|Options|Actions taken|Filter|Sort by)$/i;

// ── Universal Application Extraction ────────────────────────────
export function extractUniversalApplications(doc: Document): ExtractedApplication[] {
  const apps: ExtractedApplication[] = [];

  // Strategy 1: Table rows
  const tables = doc.querySelectorAll('table');
  tables.forEach(table => {
    // Only query data rows, never thead or th rows
    const rows = table.querySelectorAll('tbody tr');
    if (rows.length < 1) return;

    rows.forEach(row => {
      // Skip if this row contains table header cells
      if (row.querySelector('th') || row.closest('thead')) return;

      const cells = row.querySelectorAll('td');
      if (cells.length < 2) return;

      let title = '';
      let status = '';
      let date = '';
      let reqId = '';

      cells.forEach(cell => {
        const text = (cell.innerText || cell.textContent || '').replace(/\s+/g, ' ').trim();
        if (!title && text.length > 3 && text.length < 120 && /^[A-Z]/.test(text) && !STATUS_KEYWORDS.test(text) && !INVALID_JOB_TITLES.test(text)) {
          title = text;
        } else if (!status && STATUS_KEYWORDS.test(text)) {
          status = text;
        } else if (!date && /\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}|\d{4}-\d{2}-\d{2}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}/i.test(text)) {
          date = text;
        } else if (!reqId && /^[A-Z0-9\-]{4,20}$/i.test(text)) {
          reqId = text;
        }
      });

      if (title && status && !INVALID_JOB_TITLES.test(title)) {
        apps.push({
          jobTitle: title,
          statusRaw: status,
          appliedDate: date || undefined,
          requisitionId: reqId || undefined,
        });
      }
    });
  });

  // Strategy 2: Repeated card-like elements
  if (apps.length === 0) {
    const cardSelectors = [
      '[class*="card"]', '[class*="application"]', 'article',
      '[class*="job"]', '[role="listitem"]', '[class*="item"]',
      '[class*="row"]', '[class*="listing"]',
    ];
    for (const sel of cardSelectors) {
      const cards = doc.querySelectorAll(sel);
      if (cards.length >= 2 && cards.length <= 200) {
        cards.forEach(card => {
          const text = card.textContent || '';
          if (text.length < 20 || text.length > 500) return;
          if (!STATUS_KEYWORDS.test(text)) return;

          const headingEl = card.querySelector(
            'h1, h2, h3, h4, h5, a[href*="job"], a[href*="position"], [class*="title"]',
          );
          const title = headingEl?.textContent?.trim();
          if (!title || title.length < 3) return;

          const statusMatch = text.match(
            new RegExp(`([\\w\\s]*?(?:${STATUS_KEYWORDS.source})[\\w\\s]*?)`, 'i'),
          );
          const statusRaw = statusMatch?.[1]?.trim() || '';

          if (statusRaw) {
            apps.push({ jobTitle: title, statusRaw });
          }
        });
        if (apps.length > 0) break;
      }
    }
  }

  // Strategy 3: Sequential text pattern matching
  if (apps.length === 0) {
    const text = doc.body.innerText;
    const lines = text.split('\n').map(l => l.trim()).filter(l => l.length > 2 && l.length < 200);
    let currentTitle = '';

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (STATUS_KEYWORDS.test(line) && currentTitle) {
        apps.push({ jobTitle: currentTitle, statusRaw: line });
        currentTitle = '';
      } else if (
        /^[A-Z][a-zA-Z0-9\s,\-\/&()]+$/.test(line) &&
        line.split(/\s+/).length >= 2 &&
        line.length >= 8 &&
        !STATUS_KEYWORDS.test(line) &&
        !/^(Home|Menu|About|Contact|Help|Sign|Log|My|Account|Profile|Settings)/i.test(line)
      ) {
        currentTitle = line;
      }
    }
  }

  // Normalize statuses
  return apps.map(app => ({
    ...app,
    normalizedStatus: normalizeStatus(app.statusRaw)?.status,
  }));
}
