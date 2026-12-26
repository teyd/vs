/** Token bucket for the upstream request budget, corrected by HenrikDev rate-limit headers. Pure. */
export interface Budget {
  readonly capacity: number;
  readonly tokens: number;
  readonly updatedAt: number;
  readonly blockedUntil: number;
  /** Consecutive 429 answers, drives the exponential backoff. */
  readonly strikes: number;
}

export interface RateHeaders {
  readonly limit?: number;
  readonly remaining?: number;
  /** Milliseconds until the upstream window resets. */
  readonly resetMs?: number;
  readonly retryAfterMs?: number;
}

const WINDOW_MS = 60_000;
const BACKOFF_BASE_MS = 5_000;
const BACKOFF_MAX_MS = 300_000;

export const initial = (perMinute: number, now: number, blockedUntil = 0): Budget => ({
  capacity: Math.max(1, perMinute),
  tokens: Math.max(1, perMinute),
  updatedAt: now,
  blockedUntil,
  strikes: 0,
});

const refill = (budget: Budget, now: number): Budget => ({
  ...budget,
  tokens: Math.min(
    budget.capacity,
    budget.tokens + (Math.max(0, now - budget.updatedAt) * budget.capacity) / WINDOW_MS,
  ),
  updatedAt: now,
});

export type Take =
  | { readonly granted: true; readonly budget: Budget }
  | { readonly granted: false; readonly budget: Budget; readonly retryAfterMs: number };

export const take = (budget: Budget, now: number, cost = 1): Take => {
  const next = refill(budget, now);
  if (now < next.blockedUntil) {
    return { granted: false, budget: next, retryAfterMs: next.blockedUntil - now };
  }
  if (next.tokens < cost) {
    return {
      granted: false,
      budget: next,
      retryAfterMs: Math.ceil(((cost - next.tokens) * WINDOW_MS) / next.capacity),
    };
  }
  return { granted: true, budget: { ...next, tokens: next.tokens - cost } };
};

/** Folds an upstream answer back into the bucket. `configured` caps what the headers may raise the budget to. */
export const observe = (
  budget: Budget,
  now: number,
  headers: RateHeaders,
  throttled: boolean,
  configured: number,
): Budget => {
  const filled = refill(budget, now);
  const capacity =
    headers.limit !== undefined && headers.limit > 0 ? Math.min(headers.limit, configured) : filled.capacity;
  const tokens = Math.min(capacity, filled.tokens, headers.remaining ?? capacity);
  if (throttled) {
    const strikes = filled.strikes + 1;
    const wait =
      headers.retryAfterMs ?? headers.resetMs ?? Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (strikes - 1));
    return { ...filled, capacity, tokens: 0, strikes, blockedUntil: now + Math.max(1_000, wait) };
  }
  const exhausted = headers.remaining === 0 && headers.resetMs !== undefined;
  return {
    ...filled,
    capacity,
    tokens,
    strikes: 0,
    blockedUntil: exhausted ? Math.max(filled.blockedUntil, now + (headers.resetMs ?? 0)) : filled.blockedUntil,
  };
};

const toNumber = (value: string | undefined): number | undefined => {
  if (value === undefined || value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
};

/** Header names are lower-cased. Reset and Retry-After are seconds; a huge reset is read as an epoch timestamp. */
export const readHeaders = (headers: Readonly<Record<string, string | undefined>>, now: number): RateHeaders => {
  // Cached HenrikDev responses can replay a different caller’s quota.
  if (
    headers["x-cache-status"]?.trim().toUpperCase() === "HIT" ||
    headers["cf-cache-status"]?.toUpperCase() === "HIT" ||
    Number(headers.age) > 0
  )
    return {};
  const limit = toNumber(headers["x-ratelimit-limit"]);
  const remaining = toNumber(headers["x-ratelimit-remaining"]);
  const reset = toNumber(headers["x-ratelimit-reset"]);
  const retryAfter = toNumber(headers["retry-after"]);
  return {
    ...(limit === undefined ? {} : { limit }),
    ...(remaining === undefined ? {} : { remaining }),
    ...(reset === undefined ? {} : { resetMs: reset > 1e9 ? Math.max(0, reset * 1000 - now) : reset * 1000 }),
    ...(retryAfter === undefined ? {} : { retryAfterMs: retryAfter * 1000 }),
  };
};
