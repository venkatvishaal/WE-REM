// Universal Heuristic Engine — detects candidate dashboards on any career portal
import type { ExtractedApplication } from '../shared/types';
import { normalizeStatus } from '../shared/status-rules';
import {
  FULL_DATE_REGEX,
  FULL_DATE_SOURCE,
  classifyDateHeader,
  extractDatesFromContainer,
  finalizePortalDates,
  parseComparableDateMs,
  type DateColumnKind,
} from '../shared/date-extractor';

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
  /application date/i,
  /withdraw application/i,
];

const URL_PORTAL_HINTS = /my[-_]?applications|applications|candidate|submissions|applied|my[-_]?jobs|dashboard|portal|status/i;

export function isLikelyCandidateDashboard(doc: Document): boolean {
  const url = doc.location?.href || '';
  const bodyText = doc.body?.innerText || doc.body?.textContent || '';
  const text = (doc.title + ' ' + bodyText.slice(0, 4000)).toLowerCase();
  const matchCount = DASHBOARD_INDICATORS.filter(p => p.test(text)).length;
  const hasUrlHint = URL_PORTAL_HINTS.test(url);

  if (matchCount === 0 && !hasUrlHint) return false;

  const hasTable = doc.querySelectorAll('table tr, [role="table"] [role="row"]').length >= 1;
  const hasCards = doc.querySelectorAll(
    '[class*="card"], [class*="application"], article, [class*="job"], [role="listitem"], [class*="submission"]',
  ).length >= 1;
  const hasList = doc.querySelectorAll('ul li, ol li').length >= 1;

  return hasTable || hasCards || hasList;
}

// ── Status & Action Detection ───────────────────────────────────
const STATUS_KEYWORDS =
  /\b(?:applied|submitted|rejected|inactive|archived|interview(?:ed|ing)?|offer(?:ed)?|under review|in review|closed|screening|assessment|withdrawn|not selected|in progress|in process|in consideration|under consideration|pending|reviewing|declined|shortlisted|recruiter|hired|active|on hold|completed)\b/i;

const ACTION_ONLY_TEXT =
  /^(?:update documents?|withdraw(?: application)?|view(?: application| details| offer)?|role details|edit|delete|remove|apply|reapply|continue|resume|details|download|print|claim(?: your)? offer|accept(?: offer)?|decline(?: offer)?|(?:re)?schedule(?: (?:an |your )?interview)?|book(?: (?:a |your )?slot)?)(?:\s*[•|·]\s*(?:update documents?|withdraw(?: application)?|view(?: application| details)?|role details|edit|delete|remove|continue|details))*$/i;

const INVALID_JOB_TITLES =
  /^(?:Company|Role|Status|Response|Interview|Applied|Last Activity|Actions|Action|Date|Application date|Job Title|Position|Location|Requisition|Req ID|Details|Options|Actions taken|Filter|Sort by|My Applications|Application History|Results?|\d+\s+results?)$/i;

const DATE_CELL_REGEX = FULL_DATE_REGEX;
const INLINE_DATE_REGEX = new RegExp(FULL_DATE_SOURCE, 'i');

function cleanCellText(el: Element): string {
  return ((el as HTMLElement).innerText || el.textContent || '')
    .replace(/\s+/g, ' ')
    .replace(/^[•·\-\s]+/, '')
    .trim();
}

function isActionCellText(text: string): boolean {
  const normalized = text.replace(/[•·|]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!normalized) return false;
  if (ACTION_ONLY_TEXT.test(text)) return true;
  if (/update documents?/i.test(normalized) && /withdraw/i.test(normalized)) return true;
  if (/^(?:withdraw application|role details|view application|update profile)$/i.test(normalized)) return true;
  return false;
}

const ID_LINE = /^(?:job|req(?:uisition)?|ref(?:erence)?|posting|position)\s*(?:id|#|no\.?|number)\b|^#?\d{4,}$/i;

/** A job title is a short label: not a sentence of page copy, an ID line, a date, a status or an action. */
function isPlausibleTitle(t: string): boolean {
  if (t.length < 3 || t.length > 120) return false;
  if (t.split(/\s+/).length > 14 || /[.!?]$/.test(t)) return false; // "Keep track of all your job applications…"
  if (ID_LINE.test(t) || INVALID_JOB_TITLES.test(t) || isActionCellText(t)) return false;
  if (DATE_CELL_REGEX.test(t) || /^applied on\b/i.test(t)) return false;
  if (STATUS_KEYWORDS.test(t) && t.split(/\s+/).length <= 3) return false; // bare status pill
  return true;
}

/** Heading-like elements first, then the card's own text lines (portals that render titles in plain divs). */
function pickCardTitle(card: Element, text: string): string | undefined {
  const els = Array.from(card.querySelectorAll(
    'h1, h2, h3, h4, h5, a[href*="job"], a[href*="position"], a[href*="application"], [class*="title"], [class*="position"], [class*="role"]',
  ));
  for (const el of els) {
    const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (isPlausibleTitle(t)) return t;
  }
  return text.split(/\r?\n/).map((l) => l.replace(/\s+/g, ' ').trim()).find(isPlausibleTitle);
}

function extractTitleFromCell(cell: Element, rawText: string): string {
  const link = cell.querySelector('a, h1, h2, h3, h4, h5, strong, [class*="title"]');
  const linkText = link ? cleanCellText(link) : '';
  if (linkText && linkText.length >= 3 && !INVALID_JOB_TITLES.test(linkText) && !isActionCellText(linkText)) {
    return linkText;
  }
  return rawText;
}

interface ColumnMap {
  titleCol: number;
  statusCol: number;
  dateCols: Partial<Record<DateColumnKind, number>>;
  locationCol: number;
  reqIdCol: number;
  actionsCol: number;
}

function detectHeaderMap(headerCells: Element[]): ColumnMap {
  const map: ColumnMap = {
    titleCol: -1,
    statusCol: -1,
    dateCols: {},
    locationCol: -1,
    reqIdCol: -1,
    actionsCol: -1,
  };

  headerCells.forEach((cell, idx) => {
    const h = cleanCellText(cell).toLowerCase();
    if (!h) return;
    if (map.actionsCol === -1 && /\b(?:action|actions|options)\b/.test(h)) {
      map.actionsCol = idx;
      return;
    }
    const dateKind = classifyDateHeader(h);
    if (dateKind && map.dateCols[dateKind] === undefined) {
      map.dateCols[dateKind] = idx;
      return;
    }
    if (map.statusCol === -1 && /\b(?:status|state|stage|progress|decision)\b/.test(h)) map.statusCol = idx;
    else if (map.locationCol === -1 && /\b(?:location|city|country|office|region|site)\b/.test(h)) map.locationCol = idx;
    else if (map.reqIdCol === -1 && /\b(?:req|requisition|job id|id|ref|code)\b/.test(h)) map.reqIdCol = idx;
    else if (map.titleCol === -1 && /\b(?:position|job|role|title|opening|posting|vacancy)\b/.test(h)) map.titleCol = idx;
  });

  return map;
}

function extractFromTableRows(
  rows: Element[],
  headerMap: ColumnMap,
): ExtractedApplication[] {
  const results: ExtractedApplication[] = [];
  const hasMappedColumns = headerMap.titleCol !== -1 || headerMap.statusCol !== -1 || Object.keys(headerMap.dateCols).length > 0;
  const dateColIndices = new Set(Object.values(headerMap.dateCols).filter((i): i is number => i !== undefined));

  for (const row of rows) {
    if (row.querySelector('th, [role="columnheader"]') || row.closest('thead')) continue;
    const cells = Array.from(row.querySelectorAll(':scope > td, :scope > [role="cell"], :scope > [role="gridcell"]'));
    const fallbackCells = cells.length >= 2 ? cells : Array.from(row.querySelectorAll('td, [role="cell"], [role="gridcell"]'));
    if (fallbackCells.length < 2) continue;

    let title = '';
    let status = '';
    let appliedDate = '';
    let updatedDate = '';
    let movedForwardDate = '';
    let interviewDate = '';
    let rejectedDate = '';
    let location = '';
    let reqId = '';

    if (hasMappedColumns) {
      if (headerMap.titleCol >= 0 && fallbackCells[headerMap.titleCol]) {
        const candidate = extractTitleFromCell(fallbackCells[headerMap.titleCol], cleanCellText(fallbackCells[headerMap.titleCol]));
        if (candidate && !INVALID_JOB_TITLES.test(candidate) && !isActionCellText(candidate)) {
          title = candidate;
        }
      }
      if (headerMap.statusCol >= 0 && fallbackCells[headerMap.statusCol]) {
        const st = cleanCellText(fallbackCells[headerMap.statusCol]);
        if (st && !isActionCellText(st)) status = st;
      }
      if (headerMap.dateCols.appliedDate !== undefined && fallbackCells[headerMap.dateCols.appliedDate]) {
        appliedDate = cleanCellText(fallbackCells[headerMap.dateCols.appliedDate]);
      }
      if (headerMap.dateCols.updatedDate !== undefined && fallbackCells[headerMap.dateCols.updatedDate]) {
        updatedDate = cleanCellText(fallbackCells[headerMap.dateCols.updatedDate]);
      }
      if (headerMap.dateCols.movedForwardDate !== undefined && fallbackCells[headerMap.dateCols.movedForwardDate]) {
        movedForwardDate = cleanCellText(fallbackCells[headerMap.dateCols.movedForwardDate]);
      }
      if (headerMap.dateCols.interviewDate !== undefined && fallbackCells[headerMap.dateCols.interviewDate]) {
        interviewDate = cleanCellText(fallbackCells[headerMap.dateCols.interviewDate]);
      }
      if (headerMap.dateCols.rejectedDate !== undefined && fallbackCells[headerMap.dateCols.rejectedDate]) {
        rejectedDate = cleanCellText(fallbackCells[headerMap.dateCols.rejectedDate]);
      }
      if (headerMap.locationCol >= 0 && fallbackCells[headerMap.locationCol]) {
        const loc = cleanCellText(fallbackCells[headerMap.locationCol]);
        if (loc) location = loc;
      }
      if (headerMap.reqIdCol >= 0 && fallbackCells[headerMap.reqIdCol]) {
        const rid = cleanCellText(fallbackCells[headerMap.reqIdCol]);
        if (rid) reqId = rid;
      }
    }

    // Heuristic pass for unmapped columns, multi-date cells, or headerless tables
    const unlabeledDates: string[] = [];
    fallbackCells.forEach((cell, idx) => {
      if (idx === headerMap.actionsCol) return;
      const rawCell = (cell as HTMLElement).innerText || cell.textContent || '';
      const text = cleanCellText(cell);
      if (!text || isActionCellText(text)) return;

      // Check for explicitly labeled milestone dates inside a single cell (e.g. "Applied: ... \n Rejected: ...")
      const cellDates = extractDatesFromContainer(rawCell, cell);
      if (!appliedDate && cellDates.appliedDate) appliedDate = cellDates.appliedDate;
      if (!updatedDate && cellDates.updatedDate) updatedDate = cellDates.updatedDate;
      if (!movedForwardDate && cellDates.movedForwardDate) movedForwardDate = cellDates.movedForwardDate;
      if (!interviewDate && cellDates.interviewDate) interviewDate = cellDates.interviewDate;
      if (!rejectedDate && cellDates.rejectedDate) rejectedDate = cellDates.rejectedDate;

      if (dateColIndices.has(idx)) return;

      if (DATE_CELL_REGEX.test(text) || INLINE_DATE_REGEX.test(text)) {
        const match = text.match(INLINE_DATE_REGEX);
        if (match?.[0]) unlabeledDates.push(match[0].trim());
        return;
      }
      if (!status && STATUS_KEYWORDS.test(text)) {
        status = text;
        return;
      }
      if (!reqId && /^[A-Z]{0,4}[-_]?\d{4,12}$/i.test(text)) {
        reqId = text;
        return;
      }
      if (!title && text.length >= 3 && text.length < 140 && !INVALID_JOB_TITLES.test(text)) {
        title = extractTitleFromCell(cell, text);
      }
    });

    if (unlabeledDates.length > 0) {
      const knownSet = new Set([appliedDate, updatedDate, movedForwardDate, interviewDate, rejectedDate].filter(Boolean));
      const sorted = Array.from(new Set(unlabeledDates)).sort(
        (a, b) => (parseComparableDateMs(a) ?? 0) - (parseComparableDateMs(b) ?? 0),
      );
      if (!appliedDate && sorted[0]) {
        appliedDate = sorted[0];
        knownSet.add(sorted[0]);
      }
      if (!updatedDate && sorted.length > 1) {
        const later = sorted.find(d => !knownSet.has(d) && d !== appliedDate);
        if (later) updatedDate = later;
      }
    }

    const hasAnyDate = Boolean(appliedDate || updatedDate || movedForwardDate || interviewDate || rejectedDate);
    // 8.4 Determine header mapping confidence so heuristic/unlabeled date guesses route to Review
    const headerConfidence: 'exact' | 'inferred' | 'none' = !hasMappedColumns
      ? 'none'
      : (unlabeledDates.length > 0 || (hasAnyDate && Object.keys(headerMap.dateCols).length === 0))
        ? 'inferred'
        : 'exact';
    if (title && !INVALID_JOB_TITLES.test(title) && (status || hasAnyDate)) {
      results.push({
        jobTitle: title,
        statusRaw: status || 'Submitted',
        appliedDate: appliedDate || undefined,
        updatedDate: updatedDate || undefined,
        movedForwardDate: movedForwardDate || undefined,
        interviewDate: interviewDate || undefined,
        rejectedDate: rejectedDate || undefined,
        location: location || undefined,
        requisitionId: reqId || undefined,
        headerConfidence,
      });
    }
  }

  return results;
}

// ── Universal Application Extraction ────────────────────────────
export function extractUniversalApplications(doc: Document): ExtractedApplication[] {
  const apps: ExtractedApplication[] = [];
  const seen = new Set<string>();

  const pushUnique = (app: ExtractedApplication) => {
    const key = `${app.jobTitle.toLowerCase()}::${app.requisitionId || ''}::${app.appliedDate || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    apps.push(app);
  };

  // Strategy 1A: Native HTML <table> elements (with header mapping)
  const tables = Array.from(doc.querySelectorAll('table'));
  for (const table of tables) {
    const headerRow = table.querySelector('thead tr') || table.querySelector('tr:has(th)');
    const headerCells = headerRow ? Array.from(headerRow.querySelectorAll('th, td')) : [];
    const headerMap = detectHeaderMap(headerCells);
    const bodyRows = Array.from(table.querySelectorAll('tbody tr, tr'));
    extractFromTableRows(bodyRows, headerMap).forEach(pushUnique);
  }

  // Strategy 1B: ARIA role="table" / role="grid" components
  if (apps.length === 0) {
    const ariaTables = Array.from(doc.querySelectorAll('[role="table"], [role="grid"]'));
    for (const grid of ariaTables) {
      const headerCells = Array.from(grid.querySelectorAll('[role="columnheader"]'));
      const headerMap = detectHeaderMap(headerCells);
      const rows = Array.from(grid.querySelectorAll('[role="row"]'));
      extractFromTableRows(rows, headerMap).forEach(pushUnique);
    }
  }

  // Strategy 2: Repeated card-like elements (supports 1 or more applications)
  if (apps.length === 0) {
    const cardSelectors = [
      '[class*="applicationCard"]', '[class*="application-card"]', '[class*="application"]',
      'article', '[class*="job-card"]', '[role="listitem"]', '[class*="submission"]',
      '[class*="card"]', '[class*="listing"]', '[class*="item"]', '[class*="row"]',
    ];
    for (const sel of cardSelectors) {
      const cards = Array.from(doc.querySelectorAll(sel));
      if (cards.length >= 1 && cards.length <= 200) {
        const candidates: ExtractedApplication[] = [];
        for (const card of cards) {
          const text = ((card as HTMLElement).innerText || card.textContent || '').trim();
          if (text.length < 15 || text.length > 700) continue;
          if (!STATUS_KEYWORDS.test(text)) continue;

          const title = pickCardTitle(card, text);
          if (!title) continue;

          const statusEl = card.querySelector('[class*="status"], [class*="state"], [class*="stage"], [class*="badge"], [class*="pill"]');
          let statusRaw = statusEl?.textContent?.replace(/\s+/g, ' ').trim() || '';
          if (!statusRaw || isActionCellText(statusRaw)) {
            const lines = text.split('\n').map(l => l.trim()).filter(l => l && !isActionCellText(l));
            statusRaw = lines.find(l => l !== title && STATUS_KEYWORDS.test(l) && l.length <= 60) || '';
          }

          if (statusRaw && !isActionCellText(statusRaw)) {
            const dates = extractDatesFromContainer(text, card);
            const reqMatch = text.match(/(?:Job|Req(?:uisition)?|Ref(?:erence)?)\s*(?:ID|#|:)?\s*[:#]?\s*([A-Z0-9\-]{3,20})/i);
            const hasExplicitDate = Boolean(dates.appliedDate || dates.updatedDate || dates.movedForwardDate || dates.interviewDate || dates.rejectedDate);
            candidates.push({
              jobTitle: title,
              statusRaw,
              ...dates,
              requisitionId: reqMatch?.[1],
              headerConfidence: hasExplicitDate ? 'inferred' : 'none',
            });
          }
        }
        if (candidates.length > 0) {
          candidates.forEach(pushUnique);
          break;
        }
      }
    }
  }

  // Strategy 3: Sequential text pattern matching
  if (apps.length === 0) {
    const text = doc.body?.innerText || '';
    const lines = text.split('\n').map(l => l.trim()).filter(l => l.length > 2 && l.length < 200 && !isActionCellText(l));
    let currentTitle = '';

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (STATUS_KEYWORDS.test(line) && currentTitle && line.length <= 60) {
        const block = lines.slice(Math.max(0, i - 3), Math.min(lines.length, i + 4)).join('\n');
        const dates = extractDatesFromContainer(block);
        pushUnique({ jobTitle: currentTitle, statusRaw: line, ...dates, headerConfidence: 'none' });
        currentTitle = '';
      } else if (
        isPlausibleTitle(line) &&
        /^[A-Z0-9]/.test(line) &&
        line.split(/\s+/).length >= 2 &&
        line.length >= 6 &&
        !STATUS_KEYWORDS.test(line) &&
        !INVALID_JOB_TITLES.test(line) &&
        !DATE_CELL_REGEX.test(line) &&
        !/^(Home|Menu|About|Contact|Help|Sign|Log|My|Account|Profile|Settings|Search Jobs|Early careers|Hiring process|Technical Issues)/i.test(line)
      ) {
        currentTitle = line;
      }
    }
  }

  // Normalize statuses and map milestone dates
  return apps.map(app =>
    finalizePortalDates({
      ...app,
      normalizedStatus: normalizeStatus(app.statusRaw)?.status,
    }),
  );
}
