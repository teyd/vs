/**
 * Pure request-efficient Riot ID name-history sampler.
 *
 * Given N stored matches ordered newest-first (0..N-1):
 * 1. Sample K evenly spaced probe indices: i_j = round(j * (N - 1) / (K - 1)) for j = 0..K-1.
 * 2. Where adjacent known observations differ in Riot ID (case-insensitive), binary-search the
 *    boundary between them (at most ceil(log2(b - a)) lookups per boundary).
 * 3. Enforce a hard per-player request cap so one player cannot starve the shared 30/min budget.
 */
import type { NameHistory, NameHistorySegment } from "../shared/api.ts";

export const DEFAULT_PROBES = 8;
export const MAX_MATCH_LOOKUPS = 14;
export const STORED_LIST_CAP = 1000;

export interface StoredMatchStub {
  readonly matchId: string;
  readonly startedAt: string;
  readonly name?: string | null;
  readonly tag?: string | null;
}

export type Observation =
  | { readonly state: "known"; readonly name: string; readonly tag: string }
  | { readonly state: "missing" };

export interface NameJobState {
  readonly matches: ReadonlyArray<StoredMatchStub>;
  readonly total: number;
  readonly listFetchedAt: number;
  /** Keyed by match index (0..matches.length-1) as string for clean JSON serialization. */
  readonly observations: Record<string, Observation>;
  /** Number of upstream /v4/match lookups spent in this sampling round (cached hits are free). */
  readonly lookupsUsed: number;
  readonly maxLookups: number;
  readonly probeCount: number;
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

/** Initialize a sampling job from a fetched stored-matches list, seeding any free inline names. */
export const initNameJob = (
  rawMatches: ReadonlyArray<StoredMatchStub>,
  total: number,
  now: number,
  options?: { readonly probes?: number; readonly maxLookups?: number },
): NameJobState => {
  const matches = dedupeStoredMatches(rawMatches);
  const probeCount = options?.probes ?? DEFAULT_PROBES;
  const maxLookups = options?.maxLookups ?? MAX_MATCH_LOOKUPS;
  const observations: Record<string, Observation> = {};
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i]!;
    if (isValidRiotId(m.name, m.tag)) {
      observations[String(i)] = { state: "known", name: m.name!, tag: m.tag! };
    }
  }
  const base: NameJobState = {
    matches,
    total: Math.max(total, matches.length),
    listFetchedAt: now,
    observations,
    lookupsUsed: 0,
    maxLookups,
    probeCount,
    done: false,
    updatedAt: now,
  };
  return { ...base, done: nextProbeIndex(base) === null };
};

/**
 * Picks the next match index to fetch:
 * 1. First unprobed initial sample index.
 * 2. Largest unresolved boundary gap (a, b) where known[a] !== known[b] and b - a > 1 -> midpoint floor((a+b)/2).
 *    If the midpoint was already marked missing, picks the nearest unprobed index inside (a, b).
 * Returns null when complete or when the lookup cap is reached.
 */
export const nextProbeIndex = (state: NameJobState): number | null => {
  const n = state.matches.length;
  if (n === 0 || state.lookupsUsed >= state.maxLookups) return null;

  for (const idx of probeIndices(n, state.probeCount)) {
    if (state.observations[String(idx)] === undefined) return idx;
  }

  // Collect known observations in ascending index order.
  const known: Array<{ idx: number; id: string }> = [];
  for (let i = 0; i < n; i++) {
    const obs = state.observations[String(i)];
    if (obs?.state === "known") known.push({ idx: i, id: normId(obs.name, obs.tag) });
  }

  // Find the widest boundary gap with differing Riot IDs that still has an unprobed index inside.
  let bestMid: number | null = null;
  let bestGap = 0;
  for (let k = 0; k + 1 < known.length; k++) {
    const a = known[k]!;
    const b = known[k + 1]!;
    if (a.id === b.id || b.idx - a.idx <= 1) continue;
    const gap = b.idx - a.idx;
    if (gap <= bestGap) continue;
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
    if (pick !== null) {
      bestGap = gap;
      bestMid = pick;
    }
  }
  return bestMid;
};

/** Record the result of probing one match index and advance `done`. */
export const recordProbe = (
  state: NameJobState,
  index: number,
  identity: { readonly name: string; readonly tag: string } | null,
  usedUpstream: boolean,
  now: number,
): NameJobState => {
  const obs: Observation =
    identity && isValidRiotId(identity.name, identity.tag)
      ? { state: "known", name: identity.name, tag: identity.tag }
      : { state: "missing" };
  const next: NameJobState = {
    ...state,
    observations: { ...state.observations, [String(index)]: obs },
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
      // Matches are newest-first, so each later index extends `from` (oldest) and preserves `to` (newest).
      prev.from = date;
      prev.matches += 1;
    } else {
      segments.push({ name: obs.name, tag: obs.tag, id, from: date, to: date, matches: 1 });
    }
  }
  return segments.map(({ name, tag, from, to, matches }) => ({ name, tag, from, to, matches }));
};

/** Produce the public view rendered on the player page. */
export const toNameHistory = (state: NameJobState | null): NameHistory => {
  if (state === null) {
    return { status: "checking", segments: [], checked: 0, total: 0, updatedAt: 0 };
  }
  const segments = buildSegments(state);
  const checked = Object.keys(state.observations).length;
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
    updatedAt: state.updatedAt,
  };
};
