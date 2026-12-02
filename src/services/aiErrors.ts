// AI generation error classification.
//
// Every way a Gemini call can fail is mapped to one machine-readable code so
// that (a) the retry loop knows whether retrying / switching model can help,
// (b) logs and ai_generation_logs.error_message record the real upstream cause,
// and (c) the client gets a stable `code` field alongside the friendly message.

export type AiErrorCode =
  | 'AI_NOT_CONFIGURED'        // GEMINI_API_KEY missing on the server
  | 'AI_AUTH_FAILED'           // key invalid / revoked / API not enabled (400 API_KEY_INVALID, 401, 403)
  | 'AI_MODEL_UNAVAILABLE'     // model id not served (404) — retired preview id etc.
  | 'AI_BAD_REQUEST'           // other 400s (request rejected by the API)
  | 'AI_UPSTREAM_RATE_LIMITED' // 429 RESOURCE_EXHAUSTED (Google-side quota, not the user's monthly quota)
  | 'AI_UPSTREAM_UNAVAILABLE'  // 5xx or network failure
  | 'AI_TIMEOUT'               // our timeout / aborted request
  | 'AI_RESPONSE_BLOCKED'      // safety / recitation block, no text
  | 'AI_RESPONSE_TRUNCATED'    // finishReason MAX_TOKENS — JSON cut off
  | 'AI_RESPONSE_INVALID'      // text was not parseable JSON
  | 'AI_VALIDATION_FAILED'     // JSON parsed but failed program validation every attempt
  | 'AI_NO_EXERCISES'          // no catalog exercises for the selected equipment
  | 'AI_UNKNOWN';

export interface ClassifiedAiError {
  code: AiErrorCode;
  /** HTTP status returned by Gemini, if any */
  upstreamStatus?: number;
  /** Error class name (e.g. GoogleGenerativeAIFetchError) */
  errorClass: string;
  /** Raw upstream message, truncated, for logs only (never sent to clients) */
  upstreamMessage: string;
  /** Retrying the same model may succeed (with backoff) */
  retrySameModel: boolean;
  /** A different model may succeed */
  tryNextModel: boolean;
  /** Server-suggested retry delay in ms (from google.rpc.RetryInfo), if present */
  retryAfterMs?: number;
}

/** Internal error used for failures detected after the SDK call returned. */
export class GeminiResponseError extends Error {
  code: AiErrorCode;
  constructor(code: AiErrorCode, message: string) {
    super(message);
    this.name = 'GeminiResponseError';
    this.code = code;
  }
}

const MAX_LOGGED_MESSAGE = 500;

function parseRetryDelay(details: unknown): number | undefined {
  if (!Array.isArray(details)) return undefined;
  for (const d of details) {
    const delay = d && typeof d === 'object' ? (d as any).retryDelay : undefined;
    if (typeof delay === 'string') {
      const m = delay.match(/^(\d+(?:\.\d+)?)s$/);
      if (m) return Math.round(parseFloat(m[1]) * 1000);
    }
  }
  return undefined;
}

function isApiKeyError(message: string, details: unknown): boolean {
  if (/API key not valid|API_KEY_INVALID|API key expired|API_KEY_EXPIRED/i.test(message)) return true;
  if (Array.isArray(details)) {
    return details.some(d => d && typeof d === 'object' && /API_KEY/.test(String((d as any).reason || '')));
  }
  return false;
}

export function classifyGeminiError(error: unknown): ClassifiedAiError {
  const errorClass = error instanceof Error
    ? (error.constructor?.name && error.constructor.name !== 'Error' ? error.constructor.name : error.name)
    : typeof error;
  const rawMessage = error instanceof Error ? error.message : String(error);
  const upstreamMessage = rawMessage.length > MAX_LOGGED_MESSAGE
    ? `${rawMessage.slice(0, MAX_LOGGED_MESSAGE)}…`
    : rawMessage;
  const base = { errorClass, upstreamMessage };

  if (error instanceof GeminiResponseError) {
    const retryable = error.code === 'AI_RESPONSE_INVALID'
      || error.code === 'AI_RESPONSE_TRUNCATED'
      || error.code === 'AI_RESPONSE_BLOCKED';
    return { ...base, code: error.code, retrySameModel: retryable, tryNextModel: false };
  }

  if (rawMessage === 'GEMINI_API_KEY is not configured') {
    return { ...base, code: 'AI_NOT_CONFIGURED', retrySameModel: false, tryNextModel: false };
  }

  if (rawMessage === 'GEMINI_TIMEOUT' || (error as any)?.name === 'AbortError' || errorClass === 'GoogleGenerativeAIAbortError') {
    return { ...base, code: 'AI_TIMEOUT', retrySameModel: false, tryNextModel: false };
  }

  const status: unknown = (error as any)?.status;
  if (typeof status === 'number') {
    const details = (error as any)?.errorDetails;
    const withStatus = { ...base, upstreamStatus: status };

    if (status === 404) {
      return { ...withStatus, code: 'AI_MODEL_UNAVAILABLE', retrySameModel: false, tryNextModel: true };
    }
    if (status === 401 || status === 403 || (status === 400 && isApiKeyError(rawMessage, details))) {
      return { ...withStatus, code: 'AI_AUTH_FAILED', retrySameModel: false, tryNextModel: false };
    }
    if (status === 429) {
      return {
        ...withStatus,
        code: 'AI_UPSTREAM_RATE_LIMITED',
        retrySameModel: true,
        // Quotas are per model, so another model may still have headroom.
        tryNextModel: true,
        retryAfterMs: parseRetryDelay(details),
      };
    }
    if (status >= 500) {
      return { ...withStatus, code: 'AI_UPSTREAM_UNAVAILABLE', retrySameModel: true, tryNextModel: true };
    }
    if (status === 400) {
      // e.g. "model does not support responseMimeType" or an unsupported model id.
      return { ...withStatus, code: 'AI_BAD_REQUEST', retrySameModel: false, tryNextModel: true };
    }
    return { ...withStatus, code: 'AI_UNKNOWN', retrySameModel: false, tryNextModel: true };
  }

  if (errorClass === 'GoogleGenerativeAIResponseError') {
    // Thrown by response.text() when the candidate was blocked (SAFETY / RECITATION).
    return { ...base, code: 'AI_RESPONSE_BLOCKED', retrySameModel: true, tryNextModel: false };
  }

  if (error instanceof SyntaxError) {
    return { ...base, code: 'AI_RESPONSE_INVALID', retrySameModel: true, tryNextModel: false };
  }

  if (/fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|Error fetching from/i.test(rawMessage)) {
    return { ...base, code: 'AI_UPSTREAM_UNAVAILABLE', retrySameModel: true, tryNextModel: true };
  }

  return { ...base, code: 'AI_UNKNOWN', retrySameModel: true, tryNextModel: false };
}

/** User-facing copy and HTTP status for each terminal failure class. */
export function clientErrorFor(code: AiErrorCode): { message: string; statusCode: number; retryable: boolean } {
  switch (code) {
    case 'AI_TIMEOUT':
      return { message: 'Generation is taking longer than expected. Please try again.', statusCode: 503, retryable: true };
    case 'AI_UPSTREAM_RATE_LIMITED':
      return { message: 'Our AI coach is very busy right now. Please try again in a minute.', statusCode: 503, retryable: true };
    case 'AI_UPSTREAM_UNAVAILABLE':
      return { message: 'Our AI coach is temporarily unavailable. Please try again in a moment.', statusCode: 503, retryable: true };
    case 'AI_NOT_CONFIGURED':
    case 'AI_AUTH_FAILED':
    case 'AI_MODEL_UNAVAILABLE':
    case 'AI_BAD_REQUEST':
      // Server-side misconfiguration: retrying from the app will not help.
      return { message: "AI plan generation isn't available right now. We're on it — please try again later.", statusCode: 503, retryable: false };
    case 'AI_VALIDATION_FAILED':
      return { message: "We couldn't generate a program right now. Please try again.", statusCode: 502, retryable: true };
    default:
      return { message: 'Program generation failed. Please try again.', statusCode: 502, retryable: true };
  }
}

/** One-line summary stored in ai_generation_logs.error_message and logs. */
export function formatErrorForLog(c: ClassifiedAiError, model: string): string {
  const status = c.upstreamStatus !== undefined ? ` status=${c.upstreamStatus}` : '';
  return `[${c.code}] model=${model}${status} class=${c.errorClass}: ${c.upstreamMessage}`;
}
