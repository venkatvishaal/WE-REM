// Split fixture loader for tuning (PR feedback) and heldout (triage-only) suites (§1-2, §7).
import * as fs from 'fs';
import * as path from 'path';
import type { EventType } from '../domain/status';

export type EvalSuiteName = 'tuning' | 'heldout';

export interface EvalCase {
  id: string;
  category: string;
  kind: 'email' | 'portal';
  subject?: string;
  sender?: string;
  body?: string;
  rawStatus?: string;
  statusElement?: 'status_field' | 'badge' | 'button' | 'link' | 'text';
  context?: string;
  expected: EventType;
  jobRelated: boolean;
  stubEvent?: EventType;
  stubQuote?: string;
  stubConfidence?: number;
}

function resolveSuitePath(suite: EvalSuiteName): string {
  const candidates = [
    path.resolve(__dirname, `../../eval/fixtures/${suite}/cases.json`),
    path.resolve(__dirname, `../../../eval/fixtures/${suite}/cases.json`),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error(`Eval fixture suite "${suite}" not found`);
}

export function loadEvalSet(suite: EvalSuiteName = 'tuning'): EvalCase[] {
  return JSON.parse(fs.readFileSync(resolveSuitePath(suite), 'utf-8'));
}

export const EVAL_SET: EvalCase[] = loadEvalSet('tuning');
