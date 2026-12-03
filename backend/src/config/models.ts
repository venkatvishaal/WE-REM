import { GoogleGenAI } from '@google/genai';

/**
 * Config-driven Gemini model failover ladder (PRD v2.0 §5.1-5.4).
 * Legacy/deprecated models (1.x, 2.0, 2.5-flash) are excluded so aliases never duplicate rungs.
 */
const DEFAULT_LADDER = [
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
] as const;

const DEPRECATED_MODELS = /^(?:models\/)?(?:gemini-(?:1\.\d|2\.0|2\.5)-.*|gemini-pro)$/i;

export function getModelLadder(): string[] {
  const configuredPrimary = process.env.GEMINI_MODEL?.trim();
  const configuredLadder = (process.env.GEMINI_MODEL_LADDER || '')
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);

  const candidates = configuredLadder.length
    ? configuredLadder
    : configuredPrimary
      ? [configuredPrimary, ...DEFAULT_LADDER]
      : [...DEFAULT_LADDER];

  const valid: string[] = [];
  for (const raw of candidates) {
    const clean = raw.replace(/^models\//, '');
    if (DEPRECATED_MODELS.test(clean)) {
      console.warn(`[ModelConfig] Ignoring deprecated/rerouted model "${clean}"; using active ladder.`);
      continue;
    }
    if (!valid.includes(clean)) valid.push(clean);
  }

  for (const d of DEFAULT_LADDER) {
    if (!valid.includes(d)) valid.push(d);
  }
  return valid;
}

/** Thinking depth is an eval variable per model: the sweep (eval.ts --thinking-levels) picks the lowest that holds the baseline. */
export const THINKING_LEVELS = ['minimal', 'low', 'medium', 'high'] as const;
// Sweep 2026-12-03 ran on gemini-3.5-flash-lite only (the primary was quota-limited); re-run per model when quota allows.
export const DEFAULT_THINKING_LEVEL = 'minimal';

/**
 * Level for one model. Precedence: GEMINI_THINKING_LEVEL (global override, set by the sweep), then
 * GEMINI_THINKING_LEVELS ("model=level,model=level"), then the default. Invalid values fall through.
 */
export function thinkingLevelFor(model: string): string {
  const valid = (v?: string) => (v && (THINKING_LEVELS as readonly string[]).includes(v.trim().toLowerCase()) ? v.trim().toLowerCase() : undefined);
  const perModel = (process.env.GEMINI_THINKING_LEVELS || '').split(',')
    .map((pair) => pair.split('='))
    .find(([m]) => m?.trim().replace(/^models\//, '') === model.replace(/^models\//, ''))?.[1];
  return valid(process.env.GEMINI_THINKING_LEVEL) || valid(perModel) || DEFAULT_THINKING_LEVEL;
}

export function getPrimaryModel(): string {
  return getModelLadder()[0];
}

export interface ModelProbeResult {
  model: string;
  ok: boolean;
  resolvedModel?: string;
  latencyMs: number;
  error?: string;
}

/** Lightweight health probe across every ladder rung (5.4). */
export async function probeGeminiModels(apiKey?: string): Promise<ModelProbeResult[]> {
  const key = (apiKey || process.env.GEMINI_API_KEY || '').trim();
  const ladder = getModelLadder();
  if (!key) {
    return ladder.map((model) => ({ model, ok: false, latencyMs: 0, error: 'GEMINI_API_KEY not configured' }));
  }

  const ai = new GoogleGenAI({ apiKey: key, apiVersion: 'v1beta' });
  const results: ModelProbeResult[] = [];

  for (const model of ladder) {
    const start = Date.now();
    try {
      const info: any = await ai.models.get({ model });
      const resolvedModel = String(info?.name || model).replace(/^models\//, '');
      if (resolvedModel && resolvedModel !== model) {
        console.warn(`[ModelConfig] Health probe alias reroute: requested="${model}" resolved="${resolvedModel}"`);
      }
      results.push({ model, ok: true, resolvedModel, latencyMs: Date.now() - start });
    } catch (err: any) {
      results.push({
        model,
        ok: false,
        latencyMs: Date.now() - start,
        error: String(err?.message || err).slice(0, 140),
      });
    }
  }
  return results;
}
