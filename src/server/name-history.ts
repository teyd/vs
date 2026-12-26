/**
 * Coverage-first Riot ID name-history sampler using Riot's 90-day rename cooldown.
 *
 * Plan over N stored matches ordered newest-first (0..N-1):
 * 1. Load stored-match pages (1,500/page, up to 8 pages / 12,000 matches; 1 request for <=1,500 matches)
 *    and seed any free inline Riot IDs present in list rows.
 * 2. Phase A (Coverage — own budget up to MAX_COVERAGE_PROBES = 40):
 *    Anchor newest (0) and oldest (N-1), then greedily pick the match nearest the time midpoint of the
 *    largest >85-day gap between consecutive observations that still has unprobed matches inside.
 *    Gaps >85 days with no matches inside are recorded honestly as inactive data gaps.
 *    Because Riot enforces a 90-day rename cooldown, same-ID intervals <=85 days cannot hide a rename.
 * 3. Phase B (Boundary refinement — separate budget up to MAX_REFINE_LOOKUPS = 80):
 *    Binary-search each differing adjacent pair (a, b) in ceil(log2(b - a)) lookups to pinpoint exact
 *    rename dates.
 */
import type { NameHistory, NameHistoryProgress, NameHistorySegment } from "../shared/api.ts";

export const STORED_LIST_PAGE_SIZE = 1500;
export const MAX_LIST_PAGES = 8;
export const STORED_LIST_CAP = STORED_LIST_PAGE_SIZE * MAX_LIST_PAGES;
export const COOLDOWN_STEP_DAYS = 85;
export const MAX_COVERAGE_PROBES = 40;
export const MAX_REFINE_LOOKUPS = 80;

const DAY_MS = 86_400_000;
const COOLDOWN_STEP_MS = COOLDOWN_STEP_DAYS * DAY_MS;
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

export interface NameJobState {
  /** Schema version marker for seamless DO SQLite upgrades. */
  readonly version: 2;
  readonly matches: ReadonlyArray<StoredMatchStub>;
  readonly total: number;
  readonly pagesLoaded: number;
  readonly pagesTotal: number;
  readonly listDone: boolean;
  readonly listCapped: boolean;
  readonly listFetchedAt: number;
  /** Keyed by match index (0..matches.length-1) as string for clean JSON serialization. */
  readonly observations: Record<string, Observation>;
  /** Most recent checked matches (date + resolved Riot ID or null) for visible progress. */
  readonly recentChecks: ReadonlyArray<{ readonly date: string; readonly riotId: string | null }>;
  /** Upstream /v4/match lookups spent in Phase A (coverage) vs Phase B (refinement). */
  readonly probesResolved: number;
  readonly probeLookupsUsed: number;
  readonly refineLookupsUsed: number;
  readonly maxCoverageProbes: number;
  readonly maxRefineLookups: number;
  readonly coverageDone: boolean;
  readonly planCapped: boolean;
  readonly done: boolean;
  readonly updatedAt: number;
}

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

const parseTs = (matches: ReadonlyArray<StoredMatchStub>, idx: number): number =>
  Date.parse(matches[idx]?.startedAt ?? "");

/** Nearest unprobed index strictly inside (a, b) to `targetTs` (timestamps descending). */
const pickTimeMidpoint = (state: NameJobState, a: number, b: number, targetTs: number): number | null => {
  let bestIdx: number | null = null;
  let bestDiff = Infinity;
  // Binary search descending timestamps for starting point near targetTs, then expand to find nearest unprobed.
  let lo = a + 1;
  let hi = b - 1;
  if (lo > hi) return null;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const t = parseTs(state.matches, mid);
    if (Number.isNaN(t) || t > targetTs) lo = mid + 1;
    else hi = mid;
  }
  const consider = (idx: number) => {
    if (idx <= a || idx >= b || state.observations[String(idx)] !== undefined) return;
    const t = parseTs(state.matches, idx);
    const diff = Number.isNaN(t) ? Infinity : Math.abs(t - targetTs);
    if (bestIdx === null || diff < bestDiff) {
      bestIdx = idx;
      bestDiff = diff;
    }
  };
  consider(lo);
  consider(lo - 1);
  if (bestIdx !== null) return bestIdx;
  // Expand outward if lo / lo-1 were already marked missing.
  for (let d = 1; d < b - a; d++) {
    consider(lo - d);
    consider(lo + d);
    if (bestIdx !== null) return bestIdx;
  }
  return null;
};

interface CoverageAnalysis {
  readonly nextIndex: number | null;
  readonly uncoveredGaps: number;
  readonly estRemainingProbes: number;
  readonly dataGaps: number;
  readonly maxDataGapDays: number;
}

const analyzeCoverage = (state: NameJobState): CoverageAnalysis => {
  const n = state.matches.length;
  if (n === 0) return { nextIndex: null, uncoveredGaps: 0, estRemainingProbes: 0, dataGaps: 0, maxDataGapDays: 0 };

  // Collect all known observations in ascending index order.
  const known: number[] = [];
  for (let i = 0; i < n; i++) {
    if (state.observations[String(i)]?.state === "known") known.push(i);
  }

  // Always anchor newest (0) and oldest (n-1) first if unprobed.
  let anchorPick: number | null = null;
  let unprobedAnchors = 0;
  if (state.observations["0"] === undefined) {
    anchorPick = 0;
    unprobedAnchors += 1;
  }
  if (n > 1 && state.observations[String(n - 1)] === undefined) {
    if (anchorPick === null) anchorPick = n - 1;
    unprobedAnchors += 1;
  }

  // Build sorted boundary points (including 0 and n-1 so edge gaps are accounted for).
  const pts: number[] = [];
  if (known.length === 0) {
    pts.push(0);
    if (n > 1) pts.push(n - 1);
  } else {
    if (known[0] !== 0) pts.push(0);
    for (const k of known) pts.push(k);
    if (known[known.length - 1] !== n - 1) pts.push(n - 1);
  }

  let widestGapMs = 0;
  let widestPick: number | null = null;
  let uncoveredGaps = 0;
  let estRemainingProbes = unprobedAnchors;
  let dataGaps = 0;
  let maxDataGapDays = 0;

  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const ta = parseTs(state.matches, a);
    const tb = parseTs(state.matches, b);
    if (Number.isNaN(ta) || Number.isNaN(tb)) continue;
    const gapMs = Math.max(0, ta - tb);
    if (gapMs <= COOLDOWN_STEP_MS) continue;

    const pick = pickTimeMidpoint(state, a, b, (ta + tb) / 2);
    if (pick === null) {
      // No unprobed match exists inside this >85-day window (inactive stretch or missing rows).
      dataGaps += 1;
      const gapDays = Math.round(gapMs / DAY_MS);
      if (gapDays > maxDataGapDays) maxDataGapDays = gapDays;
    } else {
      uncoveredGaps += 1;
      estRemainingProbes += Math.max(1, Math.ceil(gapMs / COOLDOWN_STEP_MS) - 1);
      if (gapMs > widestGapMs) {
        widestGapMs = gapMs;
        widestPick = pick;
      }
    }
  }

  return {
    nextIndex: anchorPick ?? widestPick,
    uncoveredGaps,
    estRemainingProbes,
    dataGaps,
    maxDataGapDays,
  };
};

interface BoundaryStats {
  readonly total: number;
  readonly refined: number;
  readonly next: { readonly a: number; readonly b: number; readonly mid: number; readonly gap: number } | null;
}

const analyzeBoundaries = (state: NameJobState): BoundaryStats => {
  const n = state.matches.length;
  const known: Array<{ idx: number; id: string }> = [];
  for (let i = 0; i < n; i++) {
    const obs = state.observations[String(i)];
    if (obs?.state === "known") known.push({ idx: i, id: normId(obs.name, obs.tag) });
  }
  let total = 0;
  let refined = 0;
  let best: BoundaryStats["next"] = null;
  for (let k = 0; k + 1 < known.length; k++) {
    const a = known[k]!;
    const b = known[k + 1]!;
    if (a.id === b.id) continue;
    total += 1;
    const gap = b.idx - a.idx;
    if (gap <= 1) {
      refined += 1;
      continue;
    }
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
    if (pick === null) {
      refined += 1;
      continue;
    }
    if (best === null || gap > best.gap) {
      best = { a: a.idx, b: b.idx, mid: pick, gap };
    }
  }
  return { total, refined, next: best };
};

export interface NextStep {
  readonly phase: "probing" | "refining";
  readonly index: number;
}

/** Picks the next match index and phase: Phase A (coverage) first, then Phase B (boundary refinement). */
export const nextStep = (state: NameJobState): NextStep | null => {
  if (!state.listDone || state.matches.length === 0) return null;
  if (!state.coverageDone && state.probeLookupsUsed < state.maxCoverageProbes) {
    const cov = analyzeCoverage(state);
    if (cov.nextIndex !== null) return { phase: "probing", index: cov.nextIndex };
  }
  if (state.refineLookupsUsed < state.maxRefineLookups) {
    const b = analyzeBoundaries(state);
    if (b.next !== null) return { phase: "refining", index: b.next.mid };
  }
  return null;
};

/** Backwards-compatible helper returning only the next index. */
export const nextProbeIndex = (state: NameJobState): number | null => nextStep(state)?.index ?? null;

const finalizeFlags = (state: NameJobState): NameJobState => {
  if (!state.listDone) return { ...state, coverageDone: false, planCapped: false, done: false };
  const cov = analyzeCoverage(state);
  const hitProbeCap = cov.nextIndex !== null && state.probeLookupsUsed >= state.maxCoverageProbes;
  const coverageDone = cov.nextIndex === null || hitProbeCap;
  const withCov: NameJobState = { ...state, coverageDone, planCapped: hitProbeCap };
  const step = nextStep(withCov);
  return { ...withCov, done: step === null };
};

/** Initialize a job after stored matches are loaded, seeding free inline names from list rows. */
export const initNameJob = (
  rawMatches: ReadonlyArray<StoredMatchStub>,
  total: number,
  now: number,
  options?: {
    readonly maxCoverageProbes?: number;
    readonly maxRefineLookups?: number;
    readonly pagesLoaded?: number;
    readonly pagesTotal?: number;
    readonly listDone?: boolean;
    readonly listCapped?: boolean;
  },
): NameJobState => {
  const matches = dedupeStoredMatches(rawMatches);
  const maxCoverageProbes = options?.maxCoverageProbes ?? MAX_COVERAGE_PROBES;
  const maxRefineLookups = options?.maxRefineLookups ?? MAX_REFINE_LOOKUPS;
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
  return finalizeFlags({
    version: 2,
    matches,
    total: Math.max(total, matches.length),
    pagesLoaded,
    pagesTotal: Math.min(MAX_LIST_PAGES, Math.max(1, pagesTotal)),
    listDone,
    listCapped,
    listFetchedAt: now,
    observations,
    recentChecks: [],
    probesResolved: 0,
    probeLookupsUsed: 0,
    refineLookupsUsed: 0,
    maxCoverageProbes,
    maxRefineLookups,
    coverageDone: false,
    planCapped: false,
    done: false,
    updatedAt: now,
  });
};

/** Append one fetched stored-matches page (1..MAX_LIST_PAGES). */
export const appendListPage = (
  prev: NameJobState | null,
  pageMatches: ReadonlyArray<StoredMatchStub>,
  total: number,
  after: number,
  now: number,
  options?: { readonly maxCoverageProbes?: number; readonly maxRefineLookups?: number },
): NameJobState => {
  const pagesLoaded = (prev?.pagesLoaded ?? 0) + 1;
  const merged = dedupeStoredMatches([...(prev?.matches ?? []), ...pageMatches], STORED_LIST_CAP);
  const combinedTotal = Math.max(prev?.total ?? 0, total, merged.length);
  const rawPagesTotal = Math.max(pagesLoaded, Math.ceil(combinedTotal / STORED_LIST_PAGE_SIZE));
  const hitCap = pagesLoaded >= MAX_LIST_PAGES && (after > 0 || merged.length < combinedTotal);
  const listDone = hitCap || after <= 0 || pageMatches.length === 0 || merged.length >= combinedTotal;
  return initNameJob(merged, combinedTotal, now, {
    maxCoverageProbes: options?.maxCoverageProbes ?? prev?.maxCoverageProbes ?? MAX_COVERAGE_PROBES,
    maxRefineLookups: options?.maxRefineLookups ?? prev?.maxRefineLookups ?? MAX_REFINE_LOOKUPS,
    pagesLoaded,
    pagesTotal: Math.min(MAX_LIST_PAGES, rawPagesTotal),
    listDone,
    listCapped: hitCap,
  });
};

/** Record one match lookup result against the appropriate phase budget and advance flags. */
export const recordProbe = (
  state: NameJobState,
  index: number,
  identity: { readonly name: string; readonly tag: string } | null,
  usedUpstream: boolean,
  now: number,
  phase: "probing" | "refining" = state.coverageDone ? "refining" : "probing",
): NameJobState => {
  const valid = identity !== null && isValidRiotId(identity.name, identity.tag);
  const obs: Observation = valid ? { state: "known", name: identity!.name, tag: identity!.tag } : { state: "missing" };
  const date = state.matches[index]?.startedAt ?? "";
  const recentEntry = { date, riotId: valid ? `${identity!.name}#${identity!.tag}` : null };
  const recentChecks = [recentEntry, ...state.recentChecks].slice(0, RECENT_CHECKS_CAP);
  return finalizeFlags({
    ...state,
    observations: { ...state.observations, [String(index)]: obs },
    recentChecks,
    probesResolved: state.probesResolved + (phase === "probing" ? 1 : 0),
    probeLookupsUsed: state.probeLookupsUsed + (usedUpstream && phase === "probing" ? 1 : 0),
    refineLookupsUsed: state.refineLookupsUsed + (usedUpstream && phase === "refining" ? 1 : 0),
    updatedAt: now,
  });
};

/** Group contiguous runs of identical Riot IDs (newest-first, allowing recurrence) into honest segments. */
export const buildSegments = (state: NameJobState): ReadonlyArray<NameHistorySegment> => {
  const runs: Array<{
    name: string;
    tag: string;
    id: string;
    firstIdx: number;
    lastIdx: number;
    from: string;
    to: string;
    matches: number;
  }> = [];
  for (let i = 0; i < state.matches.length; i++) {
    const obs = state.observations[String(i)];
    if (obs?.state !== "known") continue;
    const date = state.matches[i]!.startedAt;
    const id = normId(obs.name, obs.tag);
    const prev = runs[runs.length - 1];
    if (prev && prev.id === id) {
      prev.lastIdx = i;
      prev.from = date;
      prev.matches += 1;
    } else {
      runs.push({ name: obs.name, tag: obs.tag, id, firstIdx: i, lastIdx: i, from: date, to: date, matches: 1 });
    }
  }
  return runs.map((run, idx) => {
    const newerRun = idx > 0 ? runs[idx - 1]! : null;
    const olderRun = idx + 1 < runs.length ? runs[idx + 1]! : null;
    const approxNewer = newerRun !== null && run.firstIdx - newerRun.lastIdx > 1;
    const approxOlder = olderRun !== null && olderRun.firstIdx - run.lastIdx > 1;
    const approx = approxNewer || approxOlder;
    return {
      name: run.name,
      tag: run.tag,
      from: run.from,
      to: run.to,
      matches: run.matches,
      ...(approx ? { approx: true } : {}),
    };
  });
};

const shortIsoDate = (iso: string): string => (iso.length >= 10 ? iso.slice(0, 10) : iso);

const describeProgress = (state: NameJobState, cov: CoverageAnalysis, bounds: BoundaryStats): NameHistoryProgress => {
  const spanTo = state.matches[0]?.startedAt;
  const spanFrom = state.matches[state.matches.length - 1]?.startedAt;
  const step = nextStep(state);
  const probesDone = state.probesResolved;
  const probesPlanned = Math.max(probesDone, probesDone + cov.estRemainingProbes);

  let phase: NameHistoryProgress["phase"] = "listing";
  let currentAction = `Loading stored match list page ${state.pagesLoaded + 1} of ${state.pagesTotal}`;

  if (state.listDone) {
    if (step?.phase === "probing") {
      phase = "probing";
      const date = shortIsoDate(state.matches[step.index]?.startedAt ?? "");
      currentAction = `Checking probe match from ${date} (${probesDone + 1} of ${probesPlanned})`;
    } else if (step?.phase === "refining" && bounds.next) {
      phase = "refining";
      const stepsLeft = Math.min(
        state.maxRefineLookups - state.refineLookupsUsed,
        Math.ceil(Math.log2(bounds.next.gap)),
      );
      const date = shortIsoDate(state.matches[bounds.next.mid]?.startedAt ?? "");
      currentAction = `Refining boundary around ${date} (gap of ${bounds.next.gap} matches, up to ${Math.max(1, stepsLeft)} checks left)`;
    } else {
      phase = state.coverageDone ? "refining" : "probing";
      currentAction = "Finishing name history";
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
    probesPlanned,
    probesDone,
    probeLookupsUsed: state.probeLookupsUsed,
    refineLookupsUsed: state.refineLookupsUsed,
    boundariesTotal: bounds.total,
    boundariesRefined: bounds.refined,
    dataGaps: cov.dataGaps,
    maxDataGapDays: cov.maxDataGapDays,
    planCapped: state.planCapped,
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
        probeLookupsUsed: 0,
        refineLookupsUsed: 0,
        boundariesTotal: 0,
        boundariesRefined: 0,
        dataGaps: 0,
        maxDataGapDays: 0,
        planCapped: false,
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
  const cov = analyzeCoverage(state);
  const bounds = analyzeBoundaries(state);
  const status: NameHistory["status"] = state.done
    ? segments.length === 0
      ? "empty"
      : "done"
    : !state.listDone
      ? "checking"
      : state.coverageDone
        ? "refining"
        : "probing";
  return {
    status,
    segments,
    checked,
    total: state.total,
    ...(spanFrom ? { spanFrom } : {}),
    ...(spanTo ? { spanTo } : {}),
    dataGaps: cov.dataGaps,
    maxDataGapDays: cov.maxDataGapDays,
    planCapped: state.planCapped,
    listCapped: state.listCapped,
    matchesLoaded: state.matches.length,
    ...(status === "checking" || status === "probing" || status === "refining"
      ? { progress: describeProgress(state, cov, bounds) }
      : {}),
    updatedAt: state.updatedAt,
  };
};
