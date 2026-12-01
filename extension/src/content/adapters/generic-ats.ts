// Generic ATS adapters — Greenhouse, Lever, Ashby, iCIMS, Taleo, etc.
import type { ExtractedApplication } from '../../shared/types';
import { extractDatesFromContainer } from '../../shared/date-extractor';

interface ATSConfig {
  name: string;
  patterns: RegExp[];
  selectors: {
    card: string;
    title: string;
    status: string;
    reqId?: string;
    date?: string;
    location?: string;
  };
}

export const ATS_CONFIGS: ATSConfig[] = [
  {
    name: 'Greenhouse',
    patterns: [/boards(?:\.eu)?\.greenhouse\.io/i, /greenhouse\.io\/applications/i],
    selectors: {
      card: '.application, [class*="application"], li[class*="job"]',
      title: 'h3, .job-title, a[class*="title"]',
      status: '.status, [class*="status"], .badge',
      reqId: '.job-id, [class*="id"]',
      date: '.date, time',
    },
  },
  {
    name: 'Lever',
    patterns: [/jobs\.lever\.co/i, /lever\.co\/applications/i],
    selectors: {
      card: '.application-card, [class*="posting"], li.posting',
      title: 'h5, .posting-title, a[class*="title"]',
      status: '.status, [class*="status"]',
      date: '.date, time',
    },
  },
  {
    name: 'Ashby',
    patterns: [/jobs\.ashbyhq\.com/i, /ashbyhq\.com\/applications/i],
    selectors: {
      card: '[class*="application"], [class*="job-card"]',
      title: 'h3, h4, [class*="title"]',
      status: '[class*="status"], [class*="state"]',
      date: '[class*="date"], time',
    },
  },
  {
    name: 'iCIMS',
    patterns: [/\.icims\.com/i, /icims\.com\/jobs/i],
    selectors: {
      card: '.iCIMS_JobsTable tr, [class*="job-row"], li[class*="job"]',
      title: '.iCIMS_JobTitle, td:first-child a, h3',
      status: '.iCIMS_Status, [class*="status"], td:last-child',
      reqId: '.iCIMS_ReqNum, [class*="req"]',
      date: '.iCIMS_Date, [class*="date"]',
    },
  },
  {
    name: 'Taleo',
    patterns: [/\.taleo\.net/i, /oraclecloud\.com\/hcmUI/i],
    selectors: {
      card: 'tr[class*="application"], .requisition-row, [class*="job-item"]',
      title: '.requisitionTitle, td a, h3',
      status: '.requisitionStatus, [class*="status"]',
      reqId: '.requisitionId, [class*="req"]',
      date: '.applicationDate, [class*="date"]',
    },
  },
  {
    name: 'SuccessFactors',
    patterns: [/\.successfactors\.(com|eu)/i],
    selectors: {
      card: 'tr[class*="application"], [class*="jobApplication"]',
      title: 'td:first-child a, .jobTitle, h3',
      status: '[class*="status"], .applicationStatus',
      reqId: '.reqId, [class*="reqId"]',
      date: '[class*="date"], time',
    },
  },
  {
    name: 'BambooHR',
    patterns: [/\.bamboohr\.com/i],
    selectors: {
      card: '.application, [class*="job-listing"]',
      title: 'h3, .job-title, a[class*="title"]',
      status: '.status, [class*="status"]',
      date: '.date, [class*="date"]',
    },
  },
  {
    name: 'Workable',
    patterns: [/apply\.workable\.com/i],
    selectors: {
      card: '.application-card, [class*="application"]',
      title: 'h3, .job-title, [class*="title"]',
      status: '.status, [class*="status"]',
      date: '.date, time',
    },
  },
];

export function findATSConfig(url: string): ATSConfig | undefined {
  return ATS_CONFIGS.find(config => config.patterns.some(p => p.test(url)));
}

export function extractATSApplications(doc: Document, config: ATSConfig): ExtractedApplication[] {
  const apps: ExtractedApplication[] = [];

  const cards = doc.querySelectorAll(config.selectors.card);
  cards.forEach(card => {
    const titleEl = card.querySelector(config.selectors.title);
    const statusEl = card.querySelector(config.selectors.status);
    const reqIdEl = config.selectors.reqId ? card.querySelector(config.selectors.reqId) : null;
    const dateEl = config.selectors.date ? card.querySelector(config.selectors.date) : null;
    const locationEl = config.selectors.location ? card.querySelector(config.selectors.location) : null;

    if (titleEl) {
      const cardText = (card as HTMLElement).innerText || card.textContent || '';
      const dates = extractDatesFromContainer(cardText, card);
      apps.push({
        jobTitle: titleEl.textContent?.trim() || 'Unknown Position',
        statusRaw: statusEl?.textContent?.trim() || 'Unknown',
        requisitionId: reqIdEl?.textContent?.trim(),
        ...dates,
        appliedDate: dates.appliedDate || dateEl?.textContent?.trim(),
        location: locationEl?.textContent?.trim(),
      });
    }
  });

  return apps;
}
