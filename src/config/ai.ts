// AI Configuration — Gemini API settings and rate limits

// Primary model. `gemini-4-hydrogen` is the fast, lower-cost tier of the Gemini 4 family
// ($1.50 / $7.50 per 1M input / output tokens as of 2026-12): enough capability for
// structured plan generation without paying for the Neon / Carbon reasoning tiers.
// Never default to a `-preview` id: preview ids are retired on short notice
// (https://ai.google.dev/gemini-api/docs/deprecations).
export const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen';

// Tried in order when the primary model is not served (404), rejects the
// request (400), or is overloaded/rate limited after retries. A single retired
// id can therefore no longer take the whole feature down.
// `gemini-3.1-flash-lite` shuts down on 2027-05-07; it is last so it is simply skipped then.
export const DEFAULT_GEMINI_FALLBACK_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];

function parseModelList(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  return value.split(',').map(s => s.trim()).filter(Boolean);
}

/** Ordered, de-duplicated list of models to try: primary first, then fallbacks. */
export function buildModelChain(primary: string, fallbacks: string[]): string[] {
  return Array.from(new Set([primary, ...fallbacks].map(m => m.trim()).filter(Boolean)));
}

export const aiConfig = {
  gemini: {
    apiKey: process.env.GEMINI_API_KEY || '',
    model: (process.env.GEMINI_MODEL || '').trim() || DEFAULT_GEMINI_MODEL,
    fallbackModels: parseModelList(process.env.GEMINI_FALLBACK_MODELS) ?? DEFAULT_GEMINI_FALLBACK_MODELS,
    requestTimeoutMs: parseInt(process.env.AI_REQUEST_TIMEOUT_MS || '120000', 10),
    // Overall budget for all attempts. Kept below the iOS client's 120s
    // URLRequest timeout so the app receives our error instead of timing out.
    totalDeadlineMs: parseInt(process.env.AI_TOTAL_DEADLINE_MS || '110000', 10),
    maxRetries: parseInt(process.env.AI_MAX_RETRIES || '2', 10),
    retryBaseDelayMs: parseInt(process.env.AI_RETRY_BASE_DELAY_MS || '1000', 10),
  },
  rateLimit: {
    freeMonthlyLimit: parseInt(process.env.AI_MAX_GENERATIONS_FREE || '3', 10),
    paidMonthlyLimit: parseInt(process.env.AI_MAX_GENERATIONS_PAID || '20', 10),
  },
};

/**
 * Maps client-facing equipment names to DB values.
 * Client uses underscores (smith_machine), DB uses spaces (smith machine).
 */
const EQUIPMENT_TO_DB: Record<string, string> = {
  smith_machine: 'smith machine',
};

const DB_TO_EQUIPMENT: Record<string, string> = {
  'smith machine': 'smith_machine',
};

/** Valid equipment values the client can send */
export const VALID_EQUIPMENT = [
  'barbell', 'dumbbell', 'cable', 'machine',
  'bodyweight', 'bands', 'kettlebell', 'smith_machine',
] as const;

export type Equipment = typeof VALID_EQUIPMENT[number];

/** Convert a client equipment value to its DB representation */
export function equipmentToDb(value: string): string {
  return EQUIPMENT_TO_DB[value] || value;
}

/** Convert a DB equipment value to the client representation */
export function equipmentFromDb(value: string): string {
  return DB_TO_EQUIPMENT[value] || value;
}

/** Convert an array of client equipment values to DB values */
export function equipmentArrayToDb(values: string[]): string[] {
  return values.map(equipmentToDb);
}

export const VALID_EXPERIENCE_LEVELS = ['beginner', 'intermediate', 'advanced'] as const;
export const VALID_GOALS = ['hypertrophy', 'strength', 'endurance', 'general', 'powerbuilding'] as const;
