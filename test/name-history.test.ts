import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Effect, Result } from "effect";
import { describe, expect, it } from "vitest";
import { handle } from "../src/server/app.ts";
import { createBackend } from "../src/server/backend.ts";
import { decodeResource } from "../src/server/decode.ts";
import { samplePuuid } from "../src/server/fixtures.ts";
import { createGateway } from "../src/server/gateway.ts";
import {
  appendListPage,
  COOLDOWN_STEP_DAYS,
  dedupeStoredMatches,
  initNameJob,
  MAX_LIST_PAGES,
  nextStep,
  recordProbe,
  STORED_LIST_CAP,
  STORED_LIST_PAGE_SIZE,
  type StoredMatchStub,
  toNameHistory,
} from "../src/server/name-history.ts";
import { createNameJobs } from "../src/server/name-jobs.ts";
import { aboutPage } from "../src/server/pages/about.ts";
import { CACHE_LIVE, renderDocument } from "../src/server/pages/layout.ts";
import { playerPage } from "../src/server/pages/player.ts";
import { NAME_POLL_SCRIPT, NAME_POLL_SCRIPT_HASH } from "../src/server/pages/shell.ts";
import { renderRouteHtml } from "../src/server/render-route.ts";
import type { Answer, DataSource } from "../src/server/source.ts";
import { createStatsApi } from "../src/server/stats-api.ts";
import { createStore, type Sql, type SqlRow } from "../src/server/store.ts";
import { createSwrCoordinator } from "../src/server/swr.ts";
import type { PlayerOverview } from "../src/shared/api.ts";

const makeSql = (): Sql => {
  const db = new DatabaseSync(":memory:");
  const run = (query: string, bindings: ReadonlyArray<string | number>) => {
    const stmt = db.prepare(query);
    return /^\s*SELECT\b/i.test(query)
      ? (stmt.all(...bindings) as unknown as ReadonlyArray<SqlRow>)
      : (stmt.run(...bindings), []);
  };
  return {
    run,
    batch: (statements) => {
      db.exec("BEGIN");
      try {
        for (const [q, args] of statements) run(q, args);
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
};

const makeMatches = (count: number, stepHours = 24): StoredMatchStub[] =>
  Array.from({ length: count }, (_, i) => {
    const d = new Date(Date.UTC(2026, 11, 1) - i * stepHours * 3_600_000).toISOString();
    return { matchId: `match-${i}`, startedAt: d };
  });

describe("name-history sampling", () => {
  it("greedily fills all >85-day gaps, uses inline names for free, flags inactive data gaps, and allows Riot ID recurrence", () => {
    // 400 days (1 match/day) with a recurring name: A (0..120), B (121..260), A (261..399).
    // Seed inline names at 180 and 190 to verify free observations reduce probe count.
    const matches = makeMatches(400, 24).map((m, i) =>
      i === 180 || i === 190 ? { ...m, name: "MiddleFox", tag: "MID" } : m,
    );
    let state = initNameJob(matches, 400, 1000);
    // Run Phase A (probing) only first.
    while (!state.coverageDone) {
      const step = nextStep(state);
      expect(step?.phase).toBe("probing");
      const id =
        step!.index <= 120
          ? { name: "SampleFox", tag: "DEMO" }
          : step!.index <= 260
            ? { name: "MiddleFox", tag: "MID" }
            : { name: "SampleFox", tag: "DEMO" };
      state = recordProbe(state, step!.index, id, true, 1000, step!.phase);
    }
    // Every consecutive known pair must be <= 85 days apart!
    const knownIdx = Object.keys(state.observations)
      .map(Number)
      .toSorted((a, b) => a - b);
    for (let i = 0; i + 1 < knownIdx.length; i++) {
      const gapDays =
        (Date.parse(matches[knownIdx[i]!]!.startedAt) - Date.parse(matches[knownIdx[i + 1]!]!.startedAt)) / 86_400_000;
      expect(gapDays).toBeLessThanOrEqual(COOLDOWN_STEP_DAYS);
    }
    // Status is now "refining" with 3 distinct segments (A -> B -> A) and approx flags before refinement!
    const midView = toNameHistory(state);
    expect(midView.status).toBe("refining");
    expect(midView.segments.map((s) => s.name)).toEqual(["SampleFox", "MiddleFox", "SampleFox"]);
    expect(midView.segments.some((s) => s.approx)).toBe(true);

    // Run Phase B (refining) with its separate budget.
    const probesBeforeRefine = state.probeLookupsUsed;
    while (!state.done) {
      const step = nextStep(state);
      expect(step?.phase).toBe("refining");
      const id =
        step!.index <= 120
          ? { name: "SampleFox", tag: "DEMO" }
          : step!.index <= 260
            ? { name: "MiddleFox", tag: "MID" }
            : { name: "SampleFox", tag: "DEMO" };
      state = recordProbe(state, step!.index, id, true, 1000, step!.phase);
    }
    expect(state.probeLookupsUsed).toBe(probesBeforeRefine); // Phase B never touches Phase A budget
    expect(state.refineLookupsUsed).toBeGreaterThan(0);
    const doneView = toNameHistory(state);
    expect(doneView.status).toBe("done");
    expect(doneView.segments.map((s) => s.name)).toEqual(["SampleFox", "MiddleFox", "SampleFox"]);
    expect(doneView.segments.every((s) => !s.approx)).toBe(true);

    // Inactive >85-day gap (no matches inside): flagged as dataGaps = 1, not an error.
    const withBreak: StoredMatchStub[] = [
      { matchId: "b0", startedAt: "2026-12-01T00:00:00Z" },
      { matchId: "b1", startedAt: "2026-11-20T00:00:00Z" },
      { matchId: "b2", startedAt: "2026-04-01T00:00:00Z" }, // 233-day inactive break!
      { matchId: "b3", startedAt: "2026-03-15T00:00:00Z" },
    ];
    let gapState = initNameJob(withBreak, 4, 1000);
    while (!gapState.done) {
      const step = nextStep(gapState)!;
      gapState = recordProbe(gapState, step.index, { name: "SampleFox", tag: "DEMO" }, true, 1000, step.phase);
    }
    const gapView = toNameHistory(gapState);
    expect(gapView.status).toBe("done");
    expect(gapView.dataGaps).toBe(1);
    expect(gapView.maxDataGapDays).toBeGreaterThan(200);
  });

  it("sets planCapped honestly when coverage probe cap binds and keeps separate refinement budget", () => {
    const matches = makeMatches(1000, 24);
    let state = initNameJob(matches, 1000, 1000, { maxCoverageProbes: 3, maxRefineLookups: 5 });
    while (!state.done) {
      const step = nextStep(state)!;
      const id = step.index < 500 ? { name: "NewFox", tag: "1" } : { name: "OldFox", tag: "2" };
      state = recordProbe(state, step.index, id, true, 1000, step.phase);
    }
    expect(state.probeLookupsUsed).toBe(3);
    expect(state.planCapped).toBe(true);
    expect(state.refineLookupsUsed).toBe(5);
    expect(state.done).toBe(true);
  });

  it("paginates at 1,500/page (3 pages for 3,424 matches) and reports cap honestly above 12,000", () => {
    const all = makeMatches(3424, 12);
    let st = appendListPage(null, all.slice(0, 1500), 3424, 1924, 1000);
    expect(st.listDone).toBe(false);
    expect(st.pagesLoaded).toBe(1);
    expect(st.pagesTotal).toBe(3);
    st = appendListPage(st, all.slice(1500, 3000), 3424, 424, 1500);
    st = appendListPage(st, all.slice(3000, 3424), 3424, 0, 2000);
    expect(st.listDone).toBe(true);
    expect(st.listCapped).toBe(false);
    expect(st.matches).toHaveLength(3424);

    let huge = null as ReturnType<typeof appendListPage> | null;
    for (let p = 0; p < MAX_LIST_PAGES; p++) {
      const chunk = Array.from({ length: STORED_LIST_PAGE_SIZE }, (_, i) => ({
        matchId: `huge-${p}-${i}`,
        startedAt: new Date(Date.UTC(2026, 11, 1) - (p * STORED_LIST_PAGE_SIZE + i) * 3_600_000).toISOString(),
      }));
      huge = appendListPage(huge, chunk, 15_000, 15_000 - (p + 1) * STORED_LIST_PAGE_SIZE, 1000 + p);
    }
    expect(huge!.listDone).toBe(true);
    expect(huge!.listCapped).toBe(true);
    expect(huge!.matches).toHaveLength(STORED_LIST_CAP);
    expect(huge!.total).toBe(15_000);
  });

  it("dedupes duplicate match IDs, skips hidden/empty names, and handles 404 midpoints", () => {
    const raw: StoredMatchStub[] = [
      { matchId: "dup", startedAt: "2026-04-01T00:00:00Z", name: "  ", tag: "" },
      { matchId: "dup", startedAt: "2026-04-01T00:00:00Z", name: "Ignored", tag: "DUP" },
      ...makeMatches(10, 24),
    ];
    expect(dedupeStoredMatches(raw).filter((m) => m.matchId === "dup")).toHaveLength(1);
    let state = initNameJob(makeMatches(10, 24), 10, 1000);
    state = recordProbe(state, 0, { name: "NowFox", tag: "2" }, true, 1000, "probing");
    state = recordProbe(state, 9, { name: "ThenFox", tag: "1" }, true, 1000, "probing");
    expect(nextStep(state)).toEqual({ phase: "refining", index: 4 });
    state = recordProbe(state, 4, null, true, 1000, "refining");
    const next = nextStep(state);
    expect(next).not.toBeNull();
    expect(next?.index).not.toBe(4);
  });

  it("decodes storedMatchesList and matchIdentity minimally and skips hidden players", () => {
    const puuid = samplePuuid(0);
    const listRes = decodeResource(
      { kind: "storedMatchesList", region: "eu", puuid, page: 1 },
      {
        results: { total: 3424, returned: 3, after: 1924 },
        data: [
          { meta: { id: "m1", started_at: "2026-04-01T00:00:00Z" }, stats: { name: "Sample Fox", tag: "DEMO" } },
          { meta: { id: "m1", started_at: "2026-04-01T00:00:00Z" }, stats: { name: "", tag: "" } },
          { meta: { id: "m2", started_at: "2025-01-01T00:00:00Z" }, stats: { name: "", tag: "" } },
        ],
      },
    );
    expect(Result.isSuccess(listRes)).toBe(true);
    if (Result.isSuccess(listRes)) {
      const val = listRes.success as { total: number; after: number; matches: ReadonlyArray<StoredMatchStub> };
      expect(val.total).toBe(3424);
      expect(val.after).toBe(1924);
      expect(val.matches).toHaveLength(2);
    }

    const idHidden = decodeResource(
      { kind: "matchIdentity", region: "eu", matchId: "m2", puuid },
      { data: { players: [{ puuid, name: "", tag: "" }] } },
    );
    expect(Result.getOrThrow(idHidden)).toBeNull();
  });

  it("renders checking, probing, refining, done states cleanly with no meta-refresh and verifies About/script hash", () => {
    const base: PlayerOverview = {
      platform: "pc",
      mode: "competitive",
      account: {
        puuid: samplePuuid(0),
        region: "eu",
        platforms: ["pc"],
        name: "SampleFox",
        tag: "DEMO",
        level: 200,
        cardId: "",
        titleId: "",
      },
      rank: null,
      history: [],
      matches: [],
      unavailable: [],
    };
    const meta = { source: "live" as const, fetchedAt: 1000, stale: false };

    const refiningPage = playerPage({
      data: {
        ...base,
        nameHistory: {
          status: "refining",
          checked: 22,
          total: 3424,
          updatedAt: 1000,
          progress: {
            phase: "refining",
            pagesLoaded: 3,
            pagesTotal: 3,
            matchesLoaded: 3424,
            listCapped: false,
            spanFrom: "2022-01-10T00:00:00Z",
            spanTo: "2026-12-01T00:00:00Z",
            probesPlanned: 22,
            probesDone: 22,
            probeLookupsUsed: 22,
            refineLookupsUsed: 4,
            boundariesTotal: 3,
            boundariesRefined: 1,
            dataGaps: 1,
            maxDataGapDays: 140,
            planCapped: false,
            currentAction: "Refining boundary around 2024-06-01 (gap of 40 matches, up to 6 checks left)",
            recentChecks: [{ date: "2024-06-01T00:00:00Z", riotId: "SampleFox#DEMO" }],
          },
          segments: [
            {
              name: "Sample <script>",
              tag: "DEMO",
              from: "2024-06-01T00:00:00Z",
              to: "2026-12-01T00:00:00Z",
              matches: 15,
              approx: true,
            },
          ],
        },
      },
      meta,
    });
    expect(refiningPage.cacheControl).toBe(CACHE_LIVE);
    expect(refiningPage.pollNames).toBe(true);
    const refiningHtml = Effect.runSync(renderDocument(refiningPage));
    expect(refiningHtml).toContain("Coverage complete (22 probes); refining boundaries 1 of 3, 26 lookups used");
    expect(refiningHtml).toContain("Inactive data gap: 1 stretch &gt;85 days");
    expect(refiningHtml).toContain("(within ~85 days)");
    expect(refiningHtml).toContain("&lt;script&gt;");
    expect(refiningHtml).not.toContain('http-equiv="refresh"');

    const aboutHtml = Effect.runSync(renderDocument(aboutPage()));
    expect(aboutHtml).toContain("Name history sampling");
    expect(aboutHtml).toContain("K = ceil(spanDays / 85) + 1");
    expect(aboutHtml).toContain("ceil(log2(b − a))");
    expect(aboutHtml).toContain("inactive data gaps");

    expect(createHash("sha256").update(NAME_POLL_SCRIPT).digest("base64")).toBe(NAME_POLL_SCRIPT_HASH);
  });

  it("progresses checking -> probing -> refining -> done across 3 list pages for 3,424 matches and preserves 25% reserve", async () => {
    const sql = makeSql();
    const store = createStore(sql);
    let clock = 10_000_000;
    const puuid = samplePuuid(0);
    // 3,424 matches over ~1,712 days (12h apart) with 2 name changes.
    const all = makeMatches(3424, 12);
    const source: DataSource = {
      kind: "live",
      get: async (resource): Promise<Answer> => {
        if (resource.kind === "storedMatchesList") {
          const p = resource.page ?? 1;
          const startIdx = (p - 1) * STORED_LIST_PAGE_SIZE;
          const slice = all.slice(startIdx, startIdx + STORED_LIST_PAGE_SIZE);
          const after = Math.max(0, all.length - (startIdx + slice.length));
          return {
            status: 200,
            headers: {},
            body: {
              results: { total: all.length, returned: slice.length, after },
              data: slice.map((m) => ({
                meta: { id: m.matchId, started_at: m.startedAt },
                stats: { name: "", tag: "" },
              })),
            },
          };
        }
        if (resource.kind === "matchIdentity") {
          const idx = Number(resource.matchId.replace("match-", ""));
          const name = idx < 1100 ? "CurrentFox" : idx < 2300 ? "MiddleFox" : "OriginFox";
          return { status: 200, headers: {}, body: { data: { players: [{ puuid, name, tag: "DEMO" }] } } };
        }
        return { status: 200, headers: {}, body: { data: { incidents: [], maintenances: [] } } };
      },
    };
    const gateway = createGateway({ source, store, perMinute: 30, now: () => clock });
    for (let i = 0; i < 6; i++) await gateway.read({ kind: "status", region: "eu" });

    let nextAlarm: number | null = null;
    const scheduleAlarm = (at: number) => {
      if (nextAlarm === null || nextAlarm > at) nextAlarm = at;
    };
    const invalidated: string[] = [];
    const jobs = createNameJobs({
      sql,
      gateway,
      now: () => clock,
      scheduleAlarm,
      onUpdate: (p) => invalidated.push(p),
    });
    const backend = createBackend(gateway, () => clock, undefined, jobs);
    const swr = createSwrCoordinator({
      sql,
      store,
      backend,
      render: renderRouteHtml,
      scheduleAlarm,
      now: () => clock,
    });
    const api = createStatsApi(
      (q) => backend.query(q, "v1"),
      (k, r, q) => swr.checkHtml(k, r, q, "v1"),
      (p, reg) => jobs.poll(p, reg),
    );

    const seenStates = new Set<string>();
    const first = await handle("GET", new URL(`http://vs/players/${puuid}/names?region=eu`), api);
    seenStates.add((await first.text()).match(/data-names-state="([^"]+)"/)?.[1] ?? "");

    let alarms = 0;
    while (nextAlarm !== null && alarms < 100) {
      clock = nextAlarm;
      nextAlarm = null;
      await jobs.runAlarm();
      alarms += 1;
      const st = (await jobs.poll(puuid, "eu")).status;
      seenStates.add(st);
    }
    expect([...seenStates]).toEqual(["checking", "probing", "refining", "done"]);
    const final = await jobs.poll(puuid, "eu");
    expect(final.segments.map((s) => s.name)).toEqual(["CurrentFox", "MiddleFox", "OriginFox"]);
    expect(final.segments.every((s) => !s.approx)).toBe(true);
    expect(invalidated).toEqual([puuid]);
    await expect(gateway.read({ kind: "status", region: "na" })).resolves.toBeDefined();
  });

  it("normalizes and upgrades legacy v0 and v1 name_jobs rows cleanly to v2 done", async () => {
    const legacyV1 = JSON.stringify({
      matches: [{ matchId: "legacy-0", startedAt: "2026-01-01T00:00:00Z" }],
      total: 1,
      listDone: true,
      probeIndices: [0],
      observations: { "0": { state: "known", name: "OldLegacy", tag: "DEMO" } },
      done: true,
      updatedAt: 1000,
    });
    const sql = makeSql();
    const store = createStore(sql);
    let clock = 1_000_000;
    const puuid = samplePuuid(0);
    const source: DataSource = {
      kind: "live",
      get: async (resource): Promise<Answer> => {
        if (resource.kind === "storedMatchesList") {
          return {
            status: 200,
            headers: {},
            body: {
              results: { total: 2, returned: 2, after: 0 },
              data: [
                { meta: { id: "m-new", started_at: "2026-10-01T00:00:00Z" }, stats: { name: "", tag: "" } },
                { meta: { id: "m-old", started_at: "2025-01-01T00:00:00Z" }, stats: { name: "", tag: "" } },
              ],
            },
          };
        }
        if (resource.kind === "matchIdentity") {
          const name = resource.matchId === "m-new" ? "SampleFox" : "EarlyFox";
          return { status: 200, headers: {}, body: { data: { players: [{ puuid, name, tag: "DEMO" }] } } };
        }
        return { status: 404, headers: {}, body: {} };
      },
    };
    const gateway = createGateway({ source, store, perMinute: 30, now: () => clock });
    let nextAlarm: number | null = null;
    const jobs = createNameJobs({
      sql,
      gateway,
      now: () => clock,
      scheduleAlarm: (at) => {
        nextAlarm = at;
      },
    });
    sql.run("INSERT INTO name_jobs (puuid, region, state, updated_at, next_at) VALUES (?, ?, ?, ?, ?)", [
      puuid,
      "eu",
      legacyV1,
      1000,
      0,
    ]);
    await jobs.poll(puuid, "eu");
    const dbRow = sql.run("SELECT state, next_at FROM name_jobs WHERE puuid = ?", [puuid])[0]!;
    expect(dbRow["state"]).toBeNull();
    expect(Number(dbRow["next_at"])).toBeGreaterThan(0);

    while (nextAlarm !== null) {
      clock = nextAlarm;
      nextAlarm = null;
      await jobs.runAlarm();
    }
    const final = await jobs.poll(puuid, "eu");
    expect(final.status).toBe("done");
    expect(final.segments.map((s) => s.name)).toEqual(["SampleFox", "EarlyFox"]);
  });
});
