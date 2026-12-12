import { GatewayError, type TokenUsage } from './types.js';
import { MAX_JSON_RETRIES } from './extractJson.js';

export const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529]);
export const PERMANENT_CLIENT_STATUSES = new Set([400, 401, 403]);
const MAX_BACKOFF_CAP_MS = 4_000;
const MAX_RETRY_AFTER_MS = 30_000;

export function parseRetryAfterMs(header: string | null | undefined, nowMs: number = Date.now()): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.round(seconds * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, dateMs - nowMs));
  }
  return null;
}

export function computeBackoffMs(
  baseMs: number,
  attempt: number,
  random: () => number = Math.random,
  retryAfterMs: number | null = null,
): number {
  if (retryAfterMs !== null && retryAfterMs >= 0) return retryAfterMs;
  const ceiling = Math.min(MAX_BACKOFF_CAP_MS, baseMs * (2 ** attempt));
  return Math.floor(random() * ceiling);
}

/** Strips potential API keys/tokens and truncates HTTP error bodies before including them in error messages. */
export function sanitizeErrorBody(raw: string, maxLen = 240): string {
  const redacted = raw
    .replace(/sk-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/\s+/g, ' ')
    .trim();
  return redacted.length > maxLen ? `${redacted.slice(0, maxLen)}…` : redacted;
}

export function composeTimeoutSignal(timeoutMs: number, userSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return userSignal ? AbortSignal.any([timeoutSignal, userSignal]) : timeoutSignal;
}

export interface RetryFallbackOptions<T> {
  primary: string;
  fallback: string;
  backoffMs: number;
  timeoutMs: number;
  userSignal?: AbortSignal;
  sleepImpl: (ms: number) => Promise<void>;
  randomImpl: () => number;
  send: (model: string, signal: AbortSignal) => Promise<Response>;
  parseResponse: (res: Response, model: string) => Promise<{ data: T; usage: TokenUsage }>;
}

/**
 * Shared HTTP retry + model fallback runner for LLM gateways:
 * - Applies per-attempt AbortSignal.timeout(timeoutMs) combined with optional caller signal.
 * - Fails fast on permanent 400/401/403 client errors without retry or fallback.
 * - Retries transient 408/429/500/502/503/504/529 errors with Retry-After or exponential full-jitter backoff.
 * - Falls through to fallback model for non-retryable model errors (e.g. 404) or exhausted retries.
 */
export async function runWithRetryAndFallback<T>(opts: RetryFallbackOptions<T>): Promise<{ data: T; usage: TokenUsage }> {
  const { primary, fallback, backoffMs, timeoutMs, userSignal, sleepImpl, randomImpl, send, parseResponse } = opts;
  const models = [...new Set([primary, fallback])];
  let lastError: unknown = null;

  for (const model of models) {
    for (let attempt = 0; attempt <= MAX_JSON_RETRIES; attempt++) {
      if (userSignal?.aborted) {
        throw new GatewayError(`LLM çağrısı iptal edildi (model: ${primary}).`);
      }

      let retryAfterMs: number | null = null;
      let res: Response | null = null;
      try {
        const signal = composeTimeoutSignal(timeoutMs, userSignal);
        res = await send(model, signal);
      } catch (e) {
        if (userSignal?.aborted) {
          throw new GatewayError(`LLM çağrısı iptal edildi (model: ${primary}).`);
        }
        lastError = e;
      }

      if (res !== null) {
        if (!res.ok) {
          const rawBody = await res.text().catch(() => '');
          const snippet = sanitizeErrorBody(rawBody);
          const msg = snippet ? `HTTP ${res.status}: ${snippet}` : `HTTP ${res.status}`;
          if (PERMANENT_CLIENT_STATUSES.has(res.status)) {
            throw new GatewayError(`LLM çağrısı kalıcı istemci hatası ile başarısız (model: ${model}): ${msg}`);
          }
          lastError = new Error(msg);
          if (!RETRYABLE_HTTP_STATUSES.has(res.status)) {
            break; // Non-retryable non-permanent error (e.g. 404 unknown model) → try fallback model immediately
          }
          retryAfterMs = parseRetryAfterMs(res.headers?.get('retry-after'));
        } else {
          try {
            return await parseResponse(res, model);
          } catch (e) {
            lastError = e;
          }
        }
      }

      if (attempt < MAX_JSON_RETRIES) {
        await sleepImpl(computeBackoffMs(backoffMs, attempt, randomImpl, retryAfterMs));
      }
    }
  }

  const cause = lastError instanceof Error ? lastError.message : String(lastError);
  throw new GatewayError(`LLM çağrısı ${MAX_JSON_RETRIES + 1} denemede başarısız (model: ${primary}). Son neden: ${cause}`);
}
