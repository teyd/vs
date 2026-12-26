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
  buildSegments,
  dedupeStoredMatches,
  initNameJob,
  MAX_LIST_PAGES,
  nextProbeIndex,
  probeIndices,
  recordProbe,
  STORED_LIST_CAP,
  type StoredMatchStub,
  timeAwareProbePlan,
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
  it("computes evenly spaced index fallback and time-aware 90-day cooldown plans", () => {
    expect(probeIndices(740, 10)).toEqual([0, 82, 164, 246, 328, 411, 493, 575, 657, 739]);
    expect(probeIndices(0, 8)).toEqual([]);
    expect(probeIndices(1, 8)).toEqual([0]);

    // 900-day span (~2.5 years, 1 match/day): ceil(899/85)+1 = 12 probes, maxStepDays <= 85, uncapped.
    const twoHalfYears = makeMatches(900, 24);
    const plan = timeAwareProbePlan(twoHalfYears);
    expect(plan.planCapped).toBe(false);
    expect(plan.indices[0]).toBe(0);
    expect(plan.indices[plan.indices.length - 1]).toBe(899);
    expect(plan.indices.length).toBe(12);
    expect(plan.maxStepDays).toBeLessThanOrEqual(85);

    // 6-year span (~2190 days): exceeds 18-probe cap -> planCapped = true, still covers newest + oldest.
    const sixYears = makeMatches(2190, 24);
    const capped = timeAwareProbePlan(sixYears);
    expect(capped.planCapped).toBe(true);
    expect(capped.indices.length).toBe(18);
    expect(capped.indices[0]).toBe(0);
    expect(capped.indices[capped.indices.length - 1]).toBe(2189);
    expect(capped.maxStepDays).toBeGreaterThan(90);
  });

  it("binary-searches a name-change boundary within ceil(log2(gap)) lookups and respects caps", () => {
    // 100 matches over 100 days (1/day): 99 days -> ceil(99/85)+1 = 3 probes (0, ~50, 99).
    const matches = makeMatches(100, 24);
    let state = initNameJob(matches, 100, 1000, { maxLookups: 20 });
    while (!state.done) {
      const idx = nextProbeIndex(state);
      expect(idx).not.toBeNull();
      const id = idx! <= 40 ? { name: "SampleFox", tag: "NEW" } : { name: "OldFox", tag: "OLD" };
      state = recordProbe(state, idx!, id, true, 1000);
    }
    expect(state.lookupsUsed).toBeLessThanOrEqual(10);
    expect(state.observations["40"]).toEqual({ state: "known", name: "SampleFox", tag: "NEW" });
    expect(state.observations["41"]).toEqual({ state: "known", name: "OldFox", tag: "OLD" });
    const segments = buildSegments(state);
    expect(segments).toHaveLength(2);
    expect(segments[0]).toMatchObject({ name: "SampleFox", tag: "NEW" });
    expect(segments[1]).toMatchObject({ name: "OldFox", tag: "OLD" });

    // Tight cap stops cleanly even when boundaries remain.
    let capped = initNameJob(makeMatches(600, 24), 600, 1000, { maxLookups: 4 });
    while (!capped.done) {
      const idx = nextProbeIndex(capped);
      if (idx === null) break;
      capped = recordProbe(capped, idx, { name: "SampleFox", tag: "DEMO" }, true, 1000);
    }
    expect(capped.lookupsUsed).toBe(4);
    expect(capped.done).toBe(true);
  });

  it("paginates >1000 stored matches across multiple pages and reports cap cleanly above 10,000", () => {
    // 3,424 matches across 4 pages (1000, 1000, 1000, 424).
    const all = makeMatches(3424, 6);
    let st = appendListPage(null, all.slice(0, 1000), 3424, 2424, 1000);
    expect(st.listDone).toBe(false);
    expect(st.pagesLoaded).toBe(1);
    expect(st.pagesTotal).toBe(4);
    st = appendListPage(st, all.slice(1000, 2000), 3424, 1424, 1500);
    st = appendListPage(st, all.slice(2000, 3000), 3424, 424, 2000);
    st = appendListPage(st, all.slice(3000, 3424), 3424, 0, 2500);
    expect(st.listDone).toBe(true);
    expect(st.listCapped).toBe(false);
    expect(st.matches).toHaveLength(3424);
    expect(st.probeIndices[0]).toBe(0);
    expect(st.probeIndices[st.probeIndices.length - 1]).toBe(3423);

    // >10,000 matches hits MAX_LIST_PAGES cap honestly.
    let huge = null as ReturnType<typeof appendListPage> | null;
    for (let p = 0; p < MAX_LIST_PAGES; p++) {
      const chunk = Array.from({ length: 1000 }, (_, i) => ({
        matchId: `huge-${p}-${i}`,
        startedAt: new Date(Date.UTC(2026, 11, 1) - (p * 1000 + i) * 3_600_000).toISOString(),
      }));
      huge = appendListPage(huge, chunk, 12_500, 12_500 - (p + 1) * 1000, 1000 + p);
    }
    expect(huge!.listDone).toBe(true);
    expect(huge!.listCapped).toBe(true);
    expect(huge!.matches).toHaveLength(STORED_LIST_CAP);
    expect(huge!.total).toBe(12_500);
  });

  it("dedupes duplicate match IDs and skips hidden/empty names", () => {
    const raw: StoredMatchStub[] = [
      { matchId: "dup", startedAt: "2026-04-01T00:00:00Z", name: "  ", tag: "" },
      { matchId: "dup", startedAt: "2026-04-01T00:00:00Z", name: "Ignored", tag: "DUP" },
      ...makeMatches(50),
    ];
    const deduped = dedupeStoredMatches(raw);
    expect(deduped.filter((m) => m.matchId === "dup")).toHaveLength(1);
    const state = initNameJob(raw, 51, 1000);
    expect(state.observations["0"]).toBeUndefined();
  });

  it("handles per-row 404/missing midpoints without stalling binary search", () => {
    const matches = makeMatches(10, 24);
    let state = initNameJob(matches, 10, 1000, { maxLookups: 12 });
    state = recordProbe(state, 0, { name: "NowFox", tag: "2" }, true, 1000);
    state = recordProbe(state, 9, { name: "ThenFox", tag: "1" }, true, 1000);
    expect(nextProbeIndex(state)).toBe(4);
    state = recordProbe(state, 4, null, true, 1000);
    const next = nextProbeIndex(state);
    expect(next).not.toBeNull();
    expect(next).not.toBe(4);
  });

  it("decodes storedMatchesList (with after/total) and matchIdentity minimally and skips hidden players", () => {
    const puuid = samplePuuid(0);
    const listRes = decodeResource(
      { kind: "storedMatchesList", region: "eu", puuid, page: 1 },
      {
        results: { total: 2400, returned: 3, after: 1400 },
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
      expect(val.total).toBe(2400);
      expect(val.after).toBe(1400);
      expect(val.matches).toHaveLength(2);
      expect(val.matches[0]).toMatchObject({ matchId: "m1", name: "Sample Fox", tag: "DEMO" });
    }

    const idOk = decodeResource(
      { kind: "matchIdentity", region: "eu", matchId: "m2", puuid },
      { data: { players: [{ puuid, name: "Old Fox", tag: "EUW" }] } },
    );
    expect(Result.getOrThrow(idOk)).toEqual({ name: "Old Fox", tag: "EUW" });

    const idHidden = decodeResource(
      { kind: "matchIdentity", region: "eu", matchId: "m2", puuid },
      { data: { players: [{ puuid, name: "", tag: "" }] } },
    );
    expect(Result.getOrThrow(idHidden)).toBeNull();
  });

  it("renders progress UI, XSS-safe segments, no meta-refresh, and updated About formula", () => {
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

    const checkingPage = playerPage({ data: { ...base, nameHistory: toNameHistory(null) }, meta });
    expect(checkingPage.cacheControl).toBe(CACHE_LIVE);
    expect(checkingPage.pollNames).toBe(true);
    const checkingHtml = Effect.runSync(renderDocument(checkingPage));
    expect(checkingHtml).toContain("Loading stored match list page 1");
    expect(checkingHtml).toContain("This section updates on its own.");
    expect(checkingHtml).toContain(`<script>${NAME_POLL_SCRIPT}</script>`);
    expect(checkingHtml).toContain(`data-names-url="/players/${samplePuuid(0)}/names?region=eu"`);
    expect(checkingHtml).not.toContain('http-equiv="refresh"');

    const partialPage = playerPage({
      data: {
        ...base,
        nameHistory: {
          status: "partial",
          checked: 6,
          total: 3424,
          updatedAt: 1000,
          progress: {
            phase: "probing",
            pagesLoaded: 4,
            pagesTotal: 4,
            matchesLoaded: 3424,
            listCapped: false,
            spanFrom: "2024-01-10T00:00:00Z",
            spanTo: "2026-12-01T00:00:00Z",
            probesPlanned: 13,
            probesDone: 6,
            maxStepDays: 82,
            planCapped: false,
            lookupsUsed: 6,
            currentAction: "Checking probe match from 2025-05-01 (7 of 13)",
            recentChecks: [{ date: "2025-08-01T00:00:00Z", riotId: "SampleFox#DEMO" }],
          },
          segments: [
            {
              name: "SampleFox",
              tag: "DEMO",
              from: "2025-08-01T00:00:00Z",
              to: "2026-12-01T00:00:00Z",
              matches: 6,
            },
          ],
        },
      },
      meta,
    });
    expect(partialPage.cacheControl).toBe(CACHE_LIVE);
    expect(partialPage.pollNames).toBe(true);
    const partialHtml = Effect.runSync(renderDocument(partialPage));
    expect(partialHtml).toContain("3,424 stored");
    expect(partialHtml).toContain("13 probes (≤85 days apart, 90-day rename cooldown)");
    expect(partialHtml).toContain("Checking probe match from 2025-05-01 (7 of 13)");
    expect(partialHtml).toContain("Recent checks (1)");
    expect(partialHtml).not.toContain('http-equiv="refresh"');

    const donePage = playerPage({
      data: {
        ...base,
        nameHistory: {
          status: "done",
          checked: 18,
          total: 3424,
          spanFrom: "2023-03-01T00:00:00Z",
          spanTo: "2026-12-01T00:00:00Z",
          maxStepDays: 82,
          planCapped: false,
          listCapped: false,
          matchesLoaded: 3424,
          updatedAt: 1000,
          segments: [
            {
              name: "Sample <script>",
              tag: "DEMO",
              from: "2025-01-10T00:00:00Z",
              to: "2026-12-01T00:00:00Z",
              matches: 10,
            },
            { name: "古い名前", tag: "EUW", from: "2023-03-01T00:00:00Z", to: "2023-03-20T00:00:00Z", matches: 8 },
          ],
        },
      },
      meta,
    });
    expect(donePage.cacheControl).toBe(CACHE_LIVE);
    expect(donePage.pollNames).toBeUndefined();
    const doneHtml = Effect.runSync(renderDocument(donePage));
    expect(doneHtml).not.toContain('http-equiv="refresh"');
    expect(doneHtml).not.toContain("<script>");
    expect(doneHtml).not.toContain("data-names-url");
    expect(doneHtml).toContain("&lt;script&gt;");
    expect(doneHtml).toContain('<bdi translate="no">古い名前</bdi>');
    expect(doneHtml).toContain("Checked 18 of 3,424 stored matches (Mar 2023 – Dec 2026, probes ≤85 days apart).");

    const aboutHtml = Effect.runSync(renderDocument(aboutPage()));
    expect(aboutHtml).not.toContain('http-equiv="refresh"');
    expect(aboutHtml).toContain("Name history sampling");
    expect(aboutHtml).toContain("90-day cooldown");
    expect(aboutHtml).toContain("K = ceil(spanDays / 85) + 1");
    expect(aboutHtml).toContain("ceil(log2(b − a))");

    expect(createHash("sha256").update(NAME_POLL_SCRIPT).digest("base64")).toBe(NAME_POLL_SCRIPT_HASH);
  });

  it("paginates a 3,424-match player across 4 pages, polls live progress to done within <=60s, and invalidates once", async () => {
    const sql = makeSql();
    const store = createStore(sql);
    let clock = 10_000_000;
    const start = clock;
    const puuid = samplePuuid(0);
    // 3,424 matches over ~856 days (6h apart) with 2 name changes across the full history!
    const all = makeMatches(3424, 6);
    const source: DataSource = {
      kind: "live",
      get: async (resource): Promise<Answer> => {
        if (resource.kind === "storedMatchesList") {
          const p = resource.page ?? 1;
          const startIdx = (p - 1) * 1000;
          const slice = all.slice(startIdx, startIdx + 1000);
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
          const name = idx < 1200 ? "CurrentFox" : idx < 2500 ? "MiddleFox" : "OriginFox";
          return { status: 200, headers: {}, body: { data: { players: [{ puuid, name, tag: "DEMO" }] } } };
        }
        return { status: 200, headers: {}, body: { data: { incidents: [], maintenances: [] } } };
      },
    };
    const gateway = createGateway({ source, store, perMinute: 30, now: () => clock });
    // Simulate 6 foreground calls spent loading the player page.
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

    // Poll with ?region=eu self-starts the job even if no row existed yet!
    const firstPoll = await handle("GET", new URL(`http://vs/players/${puuid}/names?region=eu`), api);
    expect(firstPoll.status).toBe(200);
    expect(firstPoll.headers.get("cache-control")).toBe("no-store");
    expect(firstPoll.headers.get("x-robots-tag")).toBe("noindex");
    expect(await firstPoll.text()).toContain("Loading stored match list page 1");

    let alarms = 0;
    while (nextAlarm !== null) {
      clock = nextAlarm;
      nextAlarm = null;
      await jobs.runAlarm();
      alarms += 1;
      if (alarms > 40) break;
    }
    const elapsedMs = clock - start;
    const donePoll = await handle("GET", new URL(`http://vs/players/${puuid}/names?region=eu`), api);
    const doneBody = await donePoll.text();
    expect(doneBody).toContain('data-names-state="done"');
    expect(doneBody).toContain("CurrentFox");
    expect(doneBody).toContain("MiddleFox");
    expect(doneBody).toContain("OriginFox");
    expect(doneBody).not.toContain("data-names-url");
    expect(invalidated).toEqual([puuid]); // invalidated once at done
    expect(alarms).toBeLessThanOrEqual(28); // 4 list pages + up to 24 match lookups
    expect(elapsedMs).toBeLessThanOrEqual(60_000);
    // 25% foreground reserve still lets foreground traffic succeed immediately!
    await expect(gateway.read({ kind: "status", region: "na" })).resolves.toBeDefined();
  });

  it("normalizes and upgrades legacy pre-pagination name_jobs rows (done next_at=0, partial past/future) to done", async () => {
    const legacyShape = JSON.stringify({
      matches: [{ matchId: "legacy-0", startedAt: "2026-01-01T00:00:00Z" }],
      total: 1,
      listFetchedAt: 1000,
      observations: { "0": { state: "known", name: "OldLegacy", tag: "DEMO" } },
      lookupsUsed: 1,
      maxLookups: 14,
      probeCount: 8,
      done: true,
      updatedAt: 1000,
    });

    for (const [label, initialNextAt] of [
      ["done next_at=0", 0],
      ["partial past", 500_000],
      ["partial future", 2_000_000],
    ] as const) {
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
      // Seed legacy row directly in SQLite (simulating pre-pagination deployed DO state).
      sql.run("INSERT INTO name_jobs (puuid, region, state, updated_at, next_at) VALUES (?, ?, ?, ?, ?)", [
        puuid,
        "eu",
        legacyShape,
        1000,
        initialNextAt,
      ]);

      // First poll/read normalizes the legacy row in SQLite (state=NULL, next_at>0) and schedules alarm.
      const before = await jobs.poll(puuid, "eu");
      expect(before.status, label).toBe("checking");
      const dbRow = sql.run("SELECT state, next_at FROM name_jobs WHERE puuid = ?", [puuid])[0]!;
      expect(dbRow["state"], label).toBeNull();
      expect(Number(dbRow["next_at"]), label).toBeGreaterThan(0);
      expect(nextAlarm, label).not.toBeNull();

      // Alarms alone (no further requests) advance the normalized job all the way to done!
      let steps = 0;
      while (nextAlarm !== null && steps < 10) {
        clock = nextAlarm;
        nextAlarm = null;
        const ran = await jobs.runAlarm();
        expect(ran, label).toBe(true);
        steps += 1;
      }
      const after = await jobs.poll(puuid, "eu");
      expect(after.status, label).toBe("done");
      expect(
        after.segments.map((s) => s.name),
        label,
      ).toEqual(["SampleFox", "EarlyFox"]);
      expect(await jobs.runAlarm(), label).toBe(false);
    }
  });
});
