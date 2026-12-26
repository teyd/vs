/**
 * Durable Object background coordinator for Riot ID name-history sampling.
 *
 * Runs at most ONE upstream request per alarm invocation (keeping alarm CPU <= ~4-5 ms),
 * paced dynamically from the gateway's background token share (40% reserved for foreground traffic).
 */
import { NotFound, type NameHistory, type Region, UpstreamBusy } from "../shared/api.ts";
import type { Gateway } from "./gateway.ts";
import {
  DEFAULT_PROBES,
  initNameJob,
  MAX_MATCH_LOOKUPS,
  type NameJobState,
  nextProbeIndex,
  recordProbe,
  type StoredMatchStub,
  toNameHistory,
} from "./name-history.ts";
import type { Sql } from "./store.ts";

export const NAME_JOB_PACE_MS = 500;
const LIST_REFRESH_MS = 12 * 60 * 60_000;
const RETRY_ERROR_MS = 60_000;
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
  readonly poll: (puuid: string) => Promise<NameHistory>;
  readonly runAlarm: () => Promise<boolean>;
  readonly nextAlarmAt: () => number | null;
}

export const createNameJobs = (options: {
  readonly sql: Sql;
  readonly gateway: Gateway;
  readonly scheduleAlarm: (atMs: number) => Promise<void> | void;
  readonly onUpdate?: (puuid: string) => void;
  readonly now?: () => number;
  readonly paceMs?: number;
  readonly probes?: number;
  readonly maxLookups?: number;
}): NameJobs => {
  const { sql, gateway, scheduleAlarm, onUpdate } = options;
  const now = options.now ?? (() => Date.now());
  const paceMs = options.paceMs ?? NAME_JOB_PACE_MS;
  const probes = options.probes ?? DEFAULT_PROBES;
  const maxLookups = options.maxLookups ?? MAX_MATCH_LOOKUPS;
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
    const raw = r["state"];
    const row: JobRow = {
      puuid: String(r["puuid"]),
      region: String(r["region"]) as Region,
      state: typeof raw === "string" ? (JSON.parse(raw) as NameJobState) : null,
      updatedAt: Number(r["updated_at"]),
      nextAt: Number(r["next_at"]),
    };
    setMemo(row);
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

  const poll = async (rawPuuid: string): Promise<NameHistory> => {
    const puuid = rawPuuid.toLowerCase();
    const row = loadRow(puuid);
    if (row === null) return toNameHistory(null);
    if (row.nextAt > 0) await scheduleAlarm(Math.max(now() + 200, row.nextAt));
    return toNameHistory(row.state);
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
    const needsRefresh = row.state !== null && row.state.done && t - row.state.listFetchedAt >= LIST_REFRESH_MS;
    if (needsRefresh) {
      row = { ...row, region, nextAt: t + 500 };
      saveRow(row);
      await scheduleAlarm(row.nextAt);
    } else if (row.nextAt > 0) {
      // Auto-recovery if an earlier alarm chain was interrupted or delayed.
      await scheduleAlarm(Math.max(t + 200, row.nextAt));
    }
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
    const row: JobRow = {
      puuid: String(r["puuid"]),
      region: String(r["region"]) as Region,
      state: typeof r["state"] === "string" ? (JSON.parse(r["state"]) as NameJobState) : null,
      updatedAt: Number(r["updated_at"]),
      nextAt: Number(r["next_at"]),
    };
    if (row.nextAt > t) {
      await scheduleAlarm(row.nextAt);
      return false;
    }

    const { puuid, region } = row;
    const needsList = row.state === null || (row.state.done && t - row.state.listFetchedAt >= LIST_REFRESH_MS);

    if (needsList) {
      const resource = { kind: "storedMatchesList", region, puuid } as const;
      try {
        const res = await gateway.read(resource, { background: true });
        const list = res.data as { readonly total: number; readonly matches: ReadonlyArray<StoredMatchStub> };
        const nextState = initNameJob(list.matches, list.total, now(), { probes, maxLookups });
        const nextAt = nextState.done ? 0 : now() + nextDelay();
        saveRow({ puuid, region, state: nextState, updatedAt: nextState.updatedAt, nextAt });
        if (nextState.done) onUpdate?.(puuid);
      } catch (error) {
        if (error instanceof NotFound) {
          const empty = initNameJob([], 0, now(), { probes, maxLookups });
          saveRow({ puuid, region, state: empty, updatedAt: empty.updatedAt, nextAt: 0 });
          onUpdate?.(puuid);
        } else if (error instanceof UpstreamBusy) {
          const backoff = now() + Math.max(paceMs, error.retryAfterSeconds * 1000 + 2_000);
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
      const idx = nextProbeIndex(state);
      if (idx === null) {
        state = { ...state, done: true, updatedAt: now() };
        changed = true;
        break;
      }
      const match = state.matches[idx]!;
      const resource = { kind: "matchIdentity", region, matchId: match.matchId, puuid } as const;
      const isCached = gateway.hasFresh?.(resource) ?? false;

      try {
        const res = await gateway.read(resource, { background: true });
        const identity = res.data as { readonly name: string; readonly tag: string } | null;
        state = recordProbe(state, idx, identity, !isCached, now());
        changed = true;
      } catch (error) {
        if (error instanceof NotFound) {
          state = recordProbe(state, idx, null, !isCached, now());
          changed = true;
        } else if (error instanceof UpstreamBusy) {
          const backoff = now() + Math.max(paceMs, error.retryAfterSeconds * 1000 + 2_000);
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
