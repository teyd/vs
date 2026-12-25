/** Per-visitor fixed window, in memory only: it costs no rows and forgets visitors on eviction. */
export const VISITOR_LIMIT = 30;
export const VISITOR_WINDOW_MS = 60_000;
const MAX_VISITORS = 5_000;

export const makeVisitorLimiter = (limit = VISITOR_LIMIT, windowMs = VISITOR_WINDOW_MS, maxVisitors = MAX_VISITORS) => {
  const windows = new Map<string, { start: number; count: number }>();
  return {
    /** Returns 0 when allowed, otherwise the seconds to wait. */
    hit: (visitor: string, now: number): number => {
      const current = windows.get(visitor);
      if (current === undefined || now - current.start >= windowMs) {
        if (windows.size >= maxVisitors) windows.clear();
        windows.set(visitor, { start: now, count: 1 });
        return 0;
      }
      current.count += 1;
      return current.count > limit ? Math.ceil((current.start + windowMs - now) / 1000) : 0;
    },
  };
};
