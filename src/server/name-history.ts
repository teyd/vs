/**
 * Pure request-efficient Riot ID name-history sampler using Riot's 90-day rename cooldown.
 *
 * Plan over N stored matches ordered newest-first (0..N-1):
 * 1. Load stored-match pages (1,000 per page, up to MAX_LIST_PAGES) and dedupe by matchId.
 * 2. Compute time span from newest to oldest match; pick probe matches spaced <= 85 days apart
 *    in match-date time (K = ceil(spanDays / 85) + 1, capped at MAX_TIME_PROBES). Because Riot
 *    enforces a 90-day cooldown between Riot ID changes, <= 85-day spacing cannot miss a name
 *    used in at least one stored match per window (unless capped on >4-year histories).
 * 3. Where adjacent known probes differ in Riot ID (case-insensitive), binary-search the boundary
 *    between them (at most ceil(log2(b - a)) lookups per boundary) within MAX_MATCH_LOOKUPS.
 */
import type { NameHistory, NameHistoryProgress, NameHistorySegment } from "../shared/api.ts";

export const STORED_LIST_PAGE_SIZE = 1000;
export const MAX_LIST_PAGES = 10;
export const STORED_LIST_CAP = STORED_LIST_PAGE_SIZE * MAX_LIST_PAGES;
export const COOLDOWN_STEP_DAYS = 85;
export const MAX_TIME_PROBES = 18;
export const DEFAULT_PROBES = 8;
export const MAX_MATCH_LOOKUPS = 24;

const DAY_MS = 86_400_000;
const RECENT_CHECKS_CAP = 6;

export interface StoredMatchStub {
  readonly matchId: string;
  readonly startedAt: string;
  readonly name?: string | null;
  readonly tag?: string | null;
}

export type Observation =
  | { readonly state: "known"; readonly name: string; readonly tag: string }
  | { readonly state: "missing" };

export interface ProbePlan {
  readonly indices: ReadonlyArray<number>;
  readonly maxStepDays: number;
  readonly planCapped: boolean;
}

export interface NameJobState {
  readonly matches: ReadonlyArray<StoredMatchStub>;
  readonly total: number;
  readonly pagesLoaded: number;
  readonly pagesTotal: number;
  readonly listDone: boolean;
  readonly listCapped: boolean;
  readonly listFetchedAt: number;
  readonly probeIndices: ReadonlyArray<number>;
  readonly maxStepDays: number;
  readonly planCapped: boolean;
  /** Keyed by match index (0..matches.length-1) as string for clean JSON serialization. */
  readonly observations: Record<string, Observation>;
  /** Most recent checked matches (date + resolved Riot ID or null) for visible progress. */
  readonly recentChecks: ReadonlyArray<{ readonly date: string; readonly riotId: string | null }>;
  /** Number of upstream /v4/match lookups spent in this sampling round (cached hits are free). */
  readonly lookupsUsed: number;
  readonly maxLookups: number;
  readonly maxProbes: number;
  readonly done: boolean;
  readonly updatedAt: number;
}

/** Evenly spaced 0-based probe indices across N items, sorted ascending and deduplicated. */
export const probeIndices = (count: number, probes = DEFAULT_PROBES): ReadonlyArray<number> => {
  if (count <= 0) return [];
  if (count === 1 || probes <= 1) return [0];
  const k = Math.min(probes, count);
  const out: number[] = [];
  for (let j = 0; j < k; j++) {
    const idx = Math.round((j * (count - 1)) / (k - 1));
    if (out.length === 0 || out[out.length - 1] !== idx) out.push(idx);
  }
  return out;
};

/** Deduplicate stored matches by matchId (keeping newest/first occurrence) and cap length. */
export const dedupeStoredMatches = (
  rows: ReadonlyArray<StoredMatchStub>,
  cap = STORED_LIST_CAP,
): ReadonlyArray<StoredMatchStub> => {
  const seen = new Set<string>();
  const out: StoredMatchStub[] = [];
  for (const row of rows) {
    if (seen.has(row.matchId)) continue;
    seen.add(row.matchId);
    out.push(row);
    if (out.length >= cap) break;
  }
  return out;
};

const normId = (name: string, tag: string): string => `${name.toLowerCase()}#${tag.toLowerCase()}`;

export const isValidRiotId = (name: string | null | undefined, tag: string | null | undefined): boolean =>
  typeof name === "string" && typeof tag === "string" && name.trim().length > 0 && tag.trim().length > 0;

/**
 * Time-aware probe selection using Riot's 90-day rename cooldown.
 * Matches are newest-first (descending timestamps). Always includes index 0 and N-1.
 */
export const timeAwareProbePlan = (
  matches: ReadonlyArray<StoredMatchStub>,
  options?: { readonly stepDays?: number; readonly maxProbes?: number },
): ProbePlan => {
  const n = matches.length;
  if (n === 0) return { indices: [], maxStepDays: 0, planCapped: false };
  if (n === 1) return { indices: [0], maxStepDays: 0, planCapped: false };

  const stepDays = options?.stepDays ?? COOLDOWN_STEP_DAYS;
  const maxProbes = Math.max(2, options?.maxProbes ?? MAX_TIME_PROBES);
  const ts = matches.map((m) => Date.parse(m.startedAt));
  const newest = ts[0]!;
  const oldest = ts[n - 1]!;

  // Fallback to index spacing if timestamps are invalid or non-monotonic span is zero.
  if (Number.isNaN(newest) || Number.isNaN(oldest) || newest <= oldest) {
    const fallback = probeIndices(n, Math.min(DEFAULT_PROBES, maxProbes));
    return { indices: fallback, maxStepDays: 0, planCapped: false };
  }

  const spanMs = newest - oldest;
  const spanDays = spanMs / DAY_MS;
  const idealK = Math.max(2, Math.ceil(spanDays / stepDays) + 1);
  const planCapped = idealK > maxProbes;
  const k = Math.min(idealK, maxProbes, n);

  const chosen: number[] = [];
  const pushUnique = (idx: number) => {
    if (chosen.length === 0 || chosen[chosen.length - 1] !== idx) chosen.push(idx);
  };

  for (let j = 0; j < k; j++) {
    if (j === 0) {
      pushUnique(0);
      continue;
    }
    if (j === k - 1) {
      pushUnique(n - 1);
      continue;
    }
    const target = newest - (j * spanMs) / (k - 1);
    // Binary search descending timestamps for the closest match to `target`.
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const v = ts[mid]!;
      if (Number.isNaN(v) || v > target) lo = mid + 1;
      else hi = mid;
    }
    let best = lo;
    if (lo > 0) {
      const prevTs = ts[lo - 1]!;
      const curTs = ts[lo]!;
      if (!Number.isNaN(prevTs) && (Number.isNaN(curTs) || Math.abs(prevTs - target) < Math.abs(curTs - target))) {
        best = lo - 1;
      }
    }
    pushUnique(best);
  }

  // Ensure strictly ascending order and measure actual max day gap between adjacent probes.
  chosen.sort((a, b) => a - b);
  const deduped: number[] = [];
  for (const idx of chosen) {
    if (deduped.length === 0 || deduped[deduped.length - 1] !== idx) deduped.push(idx);
  }
  let maxGapDays = 0;
  for (let i = 0; i + 1 < deduped.length; i++) {
    const a = ts[deduped[i]!]!;
    const b = ts[deduped[i + 1]!]!;
    if (!Number.isNaN(a) && !Number.isNaN(b)) {
      const d = Math.round(Math.abs(a - b) / DAY_MS);
      if (d > maxGapDays) maxGapDays = d;
    }
  }
  return { indices: deduped, maxStepDays: maxGapDays, planCapped };
};

/** Initialize a job after all (or single-page) stored matches are loaded, seeding free inline names. */
export const initNameJob = (
  rawMatches: ReadonlyArray<StoredMatchStub>,
  total: number,
  now: number,
  options?: {
    readonly probes?: number;
    readonly maxLookups?: number;
    readonly pagesLoaded?: number;
    readonly pagesTotal?: number;
    readonly listDone?: boolean;
    readonly listCapped?: boolean;
  },
): NameJobState => {
  const matches = dedupeStoredMatches(rawMatches);
  const maxProbes = options?.probes ?? MAX_TIME_PROBES;
  const maxLookups = options?.maxLookups ?? MAX_MATCH_LOOKUPS;
  const listDone = options?.listDone ?? true;
  const pagesLoaded = options?.pagesLoaded ?? (matches.length > 0 ? 1 : 0);
  const pagesTotal =
    options?.pagesTotal ?? Math.max(pagesLoaded, Math.ceil(Math.max(total, matches.length) / STORED_LIST_PAGE_SIZE));
  const listCapped = options?.listCapped ?? false;
  const observations: Record<string, Observation> = {};
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i]!;
    if (isValidRiotId(m.name, m.tag)) {
      observations[String(i)] = { state: "known", name: m.name!, tag: m.tag! };
    }
  }
  const plan = listDone
    ? timeAwareProbePlan(matches, { maxProbes })
    : { indices: [], maxStepDays: 0, planCapped: false };
  const base: NameJobState = {
    matches,
    total: Math.max(total, matches.length),
    pagesLoaded,
    pagesTotal: Math.min(MAX_LIST_PAGES, Math.max(1, pagesTotal)),
    listDone,
    listCapped,
    listFetchedAt: now,
    probeIndices: plan.indices,
    maxStepDays: plan.maxStepDays,
    planCapped: plan.planCapped,
    observations,
    recentChecks: [],
    lookupsUsed: 0,
    maxLookups,
    maxProbes,
    done: false,
    updatedAt: now,
  };
  return { ...base, done: listDone && nextProbeIndex(base) === null };
};

/** Append one fetched stored-matches page (1..MAX_LIST_PAGES) and finalize the probe plan when listing finishes. */
export const appendListPage = (
  prev: NameJobState | null,
  pageMatches: ReadonlyArray<StoredMatchStub>,
  total: number,
  after: number,
  now: number,
  options?: { readonly probes?: number; readonly maxLookups?: number },
): NameJobState => {
  const pagesLoaded = (prev?.pagesLoaded ?? 0) + 1;
  const merged = dedupeStoredMatches([...(prev?.matches ?? []), ...pageMatches], STORED_LIST_CAP);
  const combinedTotal = Math.max(prev?.total ?? 0, total, merged.length);
  const rawPagesTotal = Math.max(pagesLoaded, Math.ceil(combinedTotal / STORED_LIST_PAGE_SIZE));
  const hitCap = pagesLoaded >= MAX_LIST_PAGES && (after > 0 || merged.length < combinedTotal);
  const listDone = hitCap || after <= 0 || pageMatches.length === 0 || merged.length >= combinedTotal;
  return initNameJob(merged, combinedTotal, now, {
    probes: options?.probes ?? prev?.maxProbes ?? MAX_TIME_PROBES,
    maxLookups: options?.maxLookups ?? prev?.maxLookups ?? MAX_MATCH_LOOKUPS,
    pagesLoaded,
    pagesTotal: Math.min(MAX_LIST_PAGES, rawPagesTotal),
    listDone,
    listCapped: hitCap,
  });
};

export interface BoundaryGap {
  readonly a: number;
  readonly b: number;
  readonly mid: number;
  readonly gap: number;
}

const findWidestBoundary = (state: NameJobState): BoundaryGap | null => {
  const n = state.matches.length;
  const known: Array<{ idx: number; id: string }> = [];
  for (let i = 0; i < n; i++) {
    const obs = state.observations[String(i)];
    if (obs?.state === "known") known.push({ idx: i, id: normId(obs.name, obs.tag) });
  }
  let best: BoundaryGap | null = null;
  for (let k = 0; k + 1 < known.length; k++) {
    const a = known[k]!;
    const b = known[k + 1]!;
    if (a.id === b.id || b.idx - a.idx <= 1) continue;
    const gap = b.idx - a.idx;
    if (best !== null && gap <= best.gap) continue;
    const mid = Math.floor((a.idx + b.idx) / 2);
    let pick: number | null = null;
    if (state.observations[String(mid)] === undefined) {
      pick = mid;
    } else {
      for (let d = 1; d < gap; d++) {
        if (mid - d > a.idx && state.observations[String(mid - d)] === undefined) {
          pick = mid - d;
          break;
        }
        if (mid + d < b.idx && state.observations[String(mid + d)] === undefined) {
          pick = mid + d;
          break;
        }
      }
    }
    if (pick !== null) best = { a: a.idx, b: b.idx, mid: pick, gap };
  }
  return best;
};

/**
 * Picks the next match index to fetch:
 * 1. First unprobed time-planned sample index.
 * 2. Largest unresolved boundary gap (a, b) where known[a] !== known[b] and b - a > 1 -> midpoint.
 * Returns null when listing is incomplete, complete, or lookup cap is reached.
 */
export const nextProbeIndex = (state: NameJobState): number | null => {
  if (!state.listDone) return null;
  const n = state.matches.length;
  if (n === 0 || state.lookupsUsed >= state.maxLookups) return null;

  for (const idx of state.probeIndices) {
    if (state.observations[String(idx)] === undefined) return idx;
  }
  return findWidestBoundary(state)?.mid ?? null;
};

/** Record the result of probing one match index and advance `done`. */
export const recordProbe = (
  state: NameJobState,
  index: number,
  identity: { readonly name: string; readonly tag: string } | null,
  usedUpstream: boolean,
  now: number,
): NameJobState => {
  const valid = identity !== null && isValidRiotId(identity.name, identity.tag);
  const obs: Observation = valid ? { state: "known", name: identity!.name, tag: identity!.tag } : { state: "missing" };
  const date = state.matches[index]?.startedAt ?? "";
  const recentEntry = { date, riotId: valid ? `${identity!.name}#${identity!.tag}` : null };
  const recentChecks = [recentEntry, ...state.recentChecks].slice(0, RECENT_CHECKS_CAP);
  const next: NameJobState = {
    ...state,
    observations: { ...state.observations, [String(index)]: obs },
    recentChecks,
    lookupsUsed: state.lookupsUsed + (usedUpstream ? 1 : 0),
    updatedAt: now,
  };
  return { ...next, done: nextProbeIndex(next) === null };
};

/** Group contiguous runs of identical Riot IDs (newest-first) into honest date-range segments. */
export const buildSegments = (state: NameJobState): ReadonlyArray<NameHistorySegment> => {
  const segments: Array<{ name: string; tag: string; id: string; from: string; to: string; matches: number }> = [];
  for (let i = 0; i < state.matches.length; i++) {
    const obs = state.observations[String(i)];
    if (obs?.state !== "known") continue;
    const date = state.matches[i]!.startedAt;
    const id = normId(obs.name, obs.tag);
    const prev = segments[segments.length - 1];
    if (prev && prev.id === id) {
      prev.from = date;
      prev.matches += 1;
    } else {
      segments.push({ name: obs.name, tag: obs.tag, id, from: date, to: date, matches: 1 });
    }
  }
  return segments.map(({ name, tag, from, to, matches }) => ({ name, tag, from, to, matches }));
};

const shortIsoDate = (iso: string): string => (iso.length >= 10 ? iso.slice(0, 10) : iso);

const describeProgress = (state: NameJobState): NameHistoryProgress => {
  const spanTo = state.matches[0]?.startedAt;
  const spanFrom = state.matches[state.matches.length - 1]?.startedAt;
  let probesDone = 0;
  for (const idx of state.probeIndices) {
    if (state.observations[String(idx)] !== undefined) probesDone += 1;
  }

  let phase: NameHistoryProgress["phase"] = "listing";
  let currentAction = `Loading stored match list page ${state.pagesLoaded + 1} of ${state.pagesTotal}`;

  if (state.listDone) {
    const unprobed = state.probeIndices.find((idx) => state.observations[String(idx)] === undefined);
    if (unprobed !== undefined) {
      phase = "probing";
      const date = shortIsoDate(state.matches[unprobed]?.startedAt ?? "");
      currentAction = `Checking probe match from ${date} (${probesDone + 1} of ${state.probeIndices.length})`;
    } else {
      phase = "refining";
      const boundary = findWidestBoundary(state);
      if (boundary !== null) {
        const stepsLeft = Math.min(state.maxLookups - state.lookupsUsed, Math.ceil(Math.log2(boundary.gap)));
        const date = shortIsoDate(state.matches[boundary.mid]?.startedAt ?? "");
        currentAction = `Narrowing rename boundary around ${date} (gap of ${boundary.gap} matches, up to ${Math.max(1, stepsLeft)} checks left)`;
      } else {
        currentAction = "Finishing name history";
      }
    }
  }

  return {
    phase,
    pagesLoaded: state.pagesLoaded,
    pagesTotal: state.pagesTotal,
    matchesLoaded: state.matches.length,
    listCapped: state.listCapped,
    ...(spanFrom ? { spanFrom } : {}),
    ...(spanTo ? { spanTo } : {}),
    probesPlanned: state.probeIndices.length,
    probesDone,
    maxStepDays: state.maxStepDays,
    planCapped: state.planCapped,
    lookupsUsed: state.lookupsUsed,
    currentAction,
    recentChecks: state.recentChecks,
  };
};

/** Produce the public view rendered on the player page and polling fragment. */
export const toNameHistory = (state: NameJobState | null): NameHistory => {
  if (state === null) {
    return {
      status: "checking",
      segments: [],
      checked: 0,
      total: 0,
      progress: {
        phase: "listing",
        pagesLoaded: 0,
        pagesTotal: 1,
        matchesLoaded: 0,
        listCapped: false,
        probesPlanned: 0,
        probesDone: 0,
        maxStepDays: 0,
        planCapped: false,
        lookupsUsed: 0,
        currentAction: "Loading stored match list page 1",
        recentChecks: [],
      },
      updatedAt: 0,
    };
  }
  const segments = buildSegments(state);
  const checked = Object.keys(state.observations).length;
  const spanTo = state.matches[0]?.startedAt;
  const spanFrom = state.matches[state.matches.length - 1]?.startedAt;
  const status: NameHistory["status"] = state.done
    ? segments.length === 0
      ? "empty"
      : "done"
    : segments.length === 0
      ? "checking"
      : "partial";
  return {
    status,
    segments,
    checked,
    total: state.total,
    ...(spanFrom ? { spanFrom } : {}),
    ...(spanTo ? { spanTo } : {}),
    maxStepDays: state.maxStepDays,
    planCapped: state.planCapped,
    listCapped: state.listCapped,
    matchesLoaded: state.matches.length,
    ...(status === "checking" || status === "partial" ? { progress: describeProgress(state) } : {}),
    updatedAt: state.updatedAt,
  };
};
