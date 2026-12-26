/**
 * Durable Object background coordinator for Riot ID name-history sampling.
 *
 * Runs at most ONE upstream request per alarm invocation (keeping alarm CPU <= ~4-5 ms):
 * - Phase 1 ("listing"): fetches stored-match pages (1,000/page, up to 10 pages), 1 page per alarm.
 * - Phase 2 ("probing"): fetches time-planned probes spaced <= 85 days apart (90-day Riot cooldown).
 * - Phase 3 ("refining"): binary-searches differing adjacent Riot IDs within MAX_MATCH_LOOKUPS.
 * Paced dynamically from the gateway's background token share (25% reserved for foreground traffic).
 */
import { NotFound, type NameHistory, type Region, UpstreamBusy } from "../shared/api.ts";
import type { Gateway } from "./gateway.ts";
import {
  appendListPage,
  initNameJob,
  MAX_COVERAGE_PROBES,
  MAX_REFINE_LOOKUPS,
  type NameJobState,
  nextStep,
  recordProbe,
  type StoredMatchStub,
  toNameHistory,
} from "./name-history.ts";
import type { Sql } from "./store.ts";

export const NAME_JOB_PACE_MS = 500;
const LIST_REFRESH_MS = 12 * 60 * 60_000;
const RETRY_ERROR_MS = 30_000;
const ALARM_JITTER_MS = 50;
const MAX_CACHED_PER_STEP = 6;
const MAX_MEM_JOBS = 32;

interface JobRow {
  readonly puuid: string;
  readonly region: Region;
  readonly state: NameJobState | null;
  readonly updatedAt: number;
  readonly nextAt: number;
}

export interface NameJobs {
  readonly readAndSchedule: (puuid: string, region: Region) => Promise<NameHistory>;
  readonly poll: (puuid: string, region?: Region) => Promise<NameHistory>;
  readonly runAlarm: () => Promise<boolean>;
  readonly nextAlarmAt: () => number | null;
}

/** Upgrades legacy pre-v2 job payloads cleanly by triggering a fresh paginated list load. */
const parseJobState = (raw: unknown): NameJobState | null => {
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw) as Partial<NameJobState>;
    if (parsed.version !== 2 || typeof parsed.listDone !== "boolean") return null;
    return parsed as NameJobState;
  } catch {
    return null;
  }
};

export const createNameJobs = (options: {
  readonly sql: Sql;
  readonly gateway: Gateway;
  readonly scheduleAlarm: (atMs: number) => Promise<void> | void;
  readonly onUpdate?: (puuid: string) => void;
  readonly now?: () => number;
  readonly paceMs?: number;
  readonly maxCoverageProbes?: number;
  readonly maxRefineLookups?: number;
}): NameJobs => {
  const { sql, gateway, scheduleAlarm, onUpdate } = options;
  const now = options.now ?? (() => Date.now());
  const paceMs = options.paceMs ?? NAME_JOB_PACE_MS;
  const maxCoverageProbes = options.maxCoverageProbes ?? MAX_COVERAGE_PROBES;
  const maxRefineLookups = options.maxRefineLookups ?? MAX_REFINE_LOOKUPS;
  const memo = new Map<string, JobRow>();

  const hasTable = sql.run("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'name_jobs'", []);
  if (hasTable.length === 0) {
    sql.run(
      "CREATE TABLE IF NOT EXISTS name_jobs (puuid TEXT PRIMARY KEY, region TEXT NOT NULL, state TEXT, updated_at REAL NOT NULL, next_at REAL NOT NULL) WITHOUT ROWID",
      [],
    );
  }

  const setMemo = (row: JobRow) => {
    if (memo.has(row.puuid)) memo.delete(row.puuid);
    else if (memo.size >= MAX_MEM_JOBS) {
      const oldest = memo.keys().next().value;
      if (oldest !== undefined) memo.delete(oldest);
    }
    memo.set(row.puuid, row);
  };

  const loadRow = (puuid: string): JobRow | null => {
    const cached = memo.get(puuid);
    if (cached !== undefined) return cached;
    const rows = sql.run("SELECT puuid, region, state, updated_at, next_at FROM name_jobs WHERE puuid = ?", [puuid]);
    if (rows.length === 0) return null;
    const r = rows[0]!;
    const rawState = r["state"];
    const state = parseJobState(rawState);
    const rawNextAt = Number(r["next_at"]);
    const isLegacyOrStuck =
      state === null && (rawNextAt === 0 || (typeof rawState === "string" && rawState.length > 0));
    const t = now();
    const row: JobRow = {
      puuid: String(r["puuid"]),
      region: String(r["region"]) as Region,
      state,
      updatedAt: isLegacyOrStuck ? t : Number(r["updated_at"]),
      nextAt: isLegacyOrStuck ? (rawNextAt > 0 ? Math.min(rawNextAt, t + 200) : t + 200) : rawNextAt,
    };
    if (isLegacyOrStuck) saveRow(row);
    else setMemo(row);
    return row;
  };

  const saveRow = (row: JobRow) => {
    setMemo(row);
    sql.run(
      "INSERT OR REPLACE INTO name_jobs (puuid, region, state, updated_at, next_at) VALUES (?, ?, NULLIF(?, ''), ?, ?)",
      [row.puuid, row.region, row.state ? JSON.stringify(row.state) : "", row.updatedAt, row.nextAt],
    );
  };

  const nextAlarmAt = (): number | null => {
    const rows = sql.run("SELECT next_at FROM name_jobs WHERE next_at > 0 ORDER BY next_at ASC LIMIT 1", []);
    if (rows.length === 0) return null;
    return Number(rows[0]!["next_at"]);
  };

  const nextDelay = () => Math.max(paceMs, gateway.backgroundReadyInMs?.() ?? 0);

  const scheduleNextIfAny = async () => {
    const at = nextAlarmAt();
    if (at !== null) await scheduleAlarm(at);
  };

  const readAndSchedule = async (rawPuuid: string, region: Region): Promise<NameHistory> => {
    const puuid = rawPuuid.toLowerCase();
    const t = now();
    let row = loadRow(puuid);
    if (row === null) {
      row = { puuid, region, state: null, updatedAt: t, nextAt: t + 200 };
      saveRow(row);
      await scheduleAlarm(row.nextAt);
      return toNameHistory(null);
    }
    const needsRefresh = row.state === null || (row.state.done && t - row.state.listFetchedAt >= LIST_REFRESH_MS);
    if (needsRefresh && row.nextAt === 0) {
      row = { ...row, region, nextAt: t + 300 };
      saveRow(row);
      await scheduleAlarm(row.nextAt);
    } else if (row.nextAt > 0) {
      await scheduleAlarm(Math.max(t + 200, row.nextAt));
    }
    return toNameHistory(row.state);
  };

  const poll = async (rawPuuid: string, region?: Region): Promise<NameHistory> => {
    const puuid = rawPuuid.toLowerCase();
    const row = loadRow(puuid);
    if (row === null) {
      if (region) return readAndSchedule(puuid, region);
      return toNameHistory(null);
    }
    if (row.nextAt > 0) await scheduleAlarm(Math.max(now() + 200, row.nextAt));
    return toNameHistory(row.state);
  };

  const runAlarm = async (): Promise<boolean> => {
    const t = now();
    const rows = sql.run(
      "SELECT puuid, region, state, updated_at, next_at FROM name_jobs WHERE next_at > 0 ORDER BY next_at ASC LIMIT 1",
      [],
    );
    if (rows.length === 0) return false;
    const r = rows[0]!;
    const parsedState = parseJobState(r["state"]);
    const row: JobRow = {
      puuid: String(r["puuid"]),
      region: String(r["region"]) as Region,
      state: parsedState,
      updatedAt: Number(r["updated_at"]),
      nextAt: Number(r["next_at"]),
    };
    if (row.nextAt > t + ALARM_JITTER_MS) {
      await scheduleAlarm(row.nextAt);
      return false;
    }

    const { puuid, region } = row;
    const restarting = row.state !== null && row.state.done && t - row.state.listFetchedAt >= LIST_REFRESH_MS;
    const needsListPage = row.state === null || restarting || !row.state.listDone;

    if (needsListPage) {
      const baseState = restarting ? null : row.state;
      const page = (baseState?.pagesLoaded ?? 0) + 1;
      const resource = { kind: "storedMatchesList", region, puuid, page } as const;
      try {
        const res = await gateway.read(resource, { background: true });
        const list = res.data as {
          readonly total: number;
          readonly after: number;
          readonly matches: ReadonlyArray<StoredMatchStub>;
        };
        const nextState = appendListPage(baseState, list.matches, list.total, list.after, now(), {
          maxCoverageProbes,
          maxRefineLookups,
        });
        const nextAt = nextState.done ? 0 : now() + nextDelay();
        saveRow({ puuid, region, state: nextState, updatedAt: nextState.updatedAt, nextAt });
        if (nextState.done) onUpdate?.(puuid);
      } catch (error) {
        if (error instanceof NotFound) {
          const empty = baseState
            ? initNameJob(baseState.matches, baseState.total, now(), {
                maxCoverageProbes,
                maxRefineLookups,
                pagesLoaded: baseState.pagesLoaded,
                pagesTotal: baseState.pagesLoaded,
                listDone: true,
              })
            : initNameJob([], 0, now(), { maxCoverageProbes, maxRefineLookups, listDone: true });
          const nextAt = empty.done ? 0 : now() + nextDelay();
          saveRow({ puuid, region, state: empty, updatedAt: empty.updatedAt, nextAt });
          if (empty.done) onUpdate?.(puuid);
        } else if (error instanceof UpstreamBusy) {
          const backoff = now() + Math.max(paceMs, error.retryAfterSeconds * 1000 + 1_000);
          saveRow({ ...row, nextAt: backoff });
        } else {
          saveRow({ ...row, nextAt: now() + RETRY_ERROR_MS });
        }
      }
      await scheduleNextIfAny();
      return true;
    }

    let state = row.state!;
    let cachedSteps = 0;
    let changed = false;

    while (!state.done) {
      const step = nextStep(state);
      if (step === null) {
        state = { ...state, done: true, updatedAt: now() };
        changed = true;
        break;
      }
      const match = state.matches[step.index]!;
      const resource = { kind: "matchIdentity", region, matchId: match.matchId, puuid } as const;
      const isCached = gateway.hasFresh?.(resource) ?? false;

      try {
        const res = await gateway.read(resource, { background: true });
        const identity = res.data as { readonly name: string; readonly tag: string } | null;
        state = recordProbe(state, step.index, identity, !isCached, now(), step.phase);
        changed = true;
      } catch (error) {
        if (error instanceof NotFound) {
          state = recordProbe(state, step.index, null, !isCached, now(), step.phase);
          changed = true;
        } else if (error instanceof UpstreamBusy) {
          const backoff = now() + Math.max(paceMs, error.retryAfterSeconds * 1000 + 1_000);
          saveRow({ puuid, region, state, updatedAt: state.updatedAt, nextAt: backoff });
          await scheduleNextIfAny();
          return true;
        } else {
          saveRow({ puuid, region, state, updatedAt: state.updatedAt, nextAt: now() + RETRY_ERROR_MS });
          await scheduleNextIfAny();
          return true;
        }
      }

      if (!isCached) break;
      cachedSteps += 1;
      if (cachedSteps >= MAX_CACHED_PER_STEP) break;
    }

    const nextAt = state.done ? 0 : now() + nextDelay();
    saveRow({ puuid, region, state, updatedAt: state.updatedAt, nextAt });
    // Only invalidate cached player HTML once the job reaches done/empty; interim updates stream via the poll endpoint.
    if (changed && state.done) onUpdate?.(puuid);
    await scheduleNextIfAny();
    return true;
  };

  return { readAndSchedule, poll, runAlarm, nextAlarmAt };
};
