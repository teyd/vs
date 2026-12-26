import { DatabaseSync } from "node:sqlite";
import { Effect, Result } from "effect";
import { describe, expect, it } from "vitest";
import { decodeResource } from "../src/server/decode.ts";
import { samplePuuid } from "../src/server/fixtures.ts";
import { createGateway } from "../src/server/gateway.ts";
import {
  buildSegments,
  dedupeStoredMatches,
  initNameJob,
  nextProbeIndex,
  probeIndices,
  recordProbe,
  STORED_LIST_CAP,
  type StoredMatchStub,
  toNameHistory,
} from "../src/server/name-history.ts";
import { createNameJobs } from "../src/server/name-jobs.ts";
import { aboutPage } from "../src/server/pages/about.ts";
import { renderDocument } from "../src/server/pages/layout.ts";
import { playerPage } from "../src/server/pages/player.ts";
import type { Answer, DataSource } from "../src/server/source.ts";
import { createStore, type Sql, type SqlRow } from "../src/server/store.ts";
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

const makeMatches = (count: number): StoredMatchStub[] =>
  Array.from({ length: count }, (_, i) => {
    const d = new Date(Date.UTC(2026, 0, 1) - i * 86_400_000).toISOString();
    return { matchId: `match-${i}`, startedAt: d };
  });

describe("name-history sampling", () => {
  it("computes evenly spaced probe indices matching round(j*(N-1)/(K-1))", () => {
    expect(probeIndices(740, 10)).toEqual([0, 82, 164, 246, 328, 411, 493, 575, 657, 739]);
    expect(probeIndices(0, 8)).toEqual([]);
    expect(probeIndices(1, 8)).toEqual([0]);
    expect(probeIndices(4, 8)).toEqual([0, 1, 2, 3]);
  });

  it("binary-searches a name-change boundary within ceil(log2(gap)) lookups and respects caps", () => {
    const matches = makeMatches(100);
    // Name changed between index 40 (newest half: NewName#222) and index 41 (older half: OldName#111).
    let state = initNameJob(matches, 100, 1000, { probes: 5, maxLookups: 20 });
    const probed: number[] = [];
    while (!state.done) {
      const idx = nextProbeIndex(state);
      expect(idx).not.toBeNull();
      probed.push(idx!);
      const id = idx! <= 40 ? { name: "NewName", tag: "222" } : { name: "OldName", tag: "111" };
      state = recordProbe(state, idx!, id, true, 1000);
    }
    // 5 initial probes (0,25,50,75,99) + ceil(log2(25)) = 5 binary steps = 10 total lookups!
    expect(state.lookupsUsed).toBeLessThanOrEqual(10);
    expect(state.observations["40"]).toEqual({ state: "known", name: "NewName", tag: "222" });
    expect(state.observations["41"]).toEqual({ state: "known", name: "OldName", tag: "111" });
    const segments = buildSegments(state);
    expect(segments).toHaveLength(2);
    expect(segments[0]).toMatchObject({ name: "NewName", tag: "222" });
    expect(segments[1]).toMatchObject({ name: "OldName", tag: "111" });

    // Tight cap stops cleanly even when boundaries remain.
    let capped = initNameJob(matches, 100, 1000, { probes: 8, maxLookups: 4 });
    while (!capped.done) {
      const idx = nextProbeIndex(capped);
      if (idx === null) break;
      capped = recordProbe(capped, idx, { name: "A", tag: "1" }, true, 1000);
    }
    expect(capped.lookupsUsed).toBe(4);
    expect(capped.done).toBe(true);
  });

  it("dedupes duplicate match IDs, caps >1000 stored matches, and skips hidden/empty names", () => {
    const raw: StoredMatchStub[] = [
      { matchId: "dup", startedAt: "2026-04-01T00:00:00Z", name: "  ", tag: "" },
      { matchId: "dup", startedAt: "2026-04-01T00:00:00Z", name: "Ignored", tag: "DUP" },
      ...makeMatches(1050),
    ];
    const deduped = dedupeStoredMatches(raw);
    expect(deduped).toHaveLength(STORED_LIST_CAP);
    expect(deduped.filter((m) => m.matchId === "dup")).toHaveLength(1);

    const state = initNameJob(raw, 1200, 1000);
    expect(state.total).toBe(1200);
    expect(state.observations["0"]).toBeUndefined(); // blank inline name ignored
  });

  it("handles per-row 404/missing midpoints without stalling binary search", () => {
    const matches = makeMatches(10);
    let state = initNameJob(matches, 10, 1000, { probes: 2, maxLookups: 12 });
    state = recordProbe(state, 0, { name: "Now", tag: "2" }, true, 1000);
    state = recordProbe(state, 9, { name: "Then", tag: "1" }, true, 1000);
    // Midpoint 4 returns 404 (null) -> should skip 4 and probe nearest unprobed (3 or 5).
    expect(nextProbeIndex(state)).toBe(4);
    state = recordProbe(state, 4, null, true, 1000);
    const next = nextProbeIndex(state);
    expect(next).not.toBeNull();
    expect(next).not.toBe(4);
  });

  it("decodes storedMatchesList and matchIdentity minimally and skips hidden players", () => {
    const puuid = samplePuuid(0);
    const listRes = decodeResource(
      { kind: "storedMatchesList", region: "eu", puuid },
      {
        results: { total: 3 },
        data: [
          { meta: { id: "m1", started_at: "2026-04-01T00:00:00Z" }, stats: { name: "pommes pervers", tag: "8766" } },
          { meta: { id: "m1", started_at: "2026-04-01T00:00:00Z" }, stats: { name: "", tag: "" } },
          { meta: { id: "m2", started_at: "2025-01-01T00:00:00Z" }, stats: { name: "", tag: "" } },
        ],
      },
    );
    expect(Result.isSuccess(listRes)).toBe(true);
    if (Result.isSuccess(listRes)) {
      const val = listRes.success as { total: number; matches: ReadonlyArray<StoredMatchStub> };
      expect(val.total).toBe(3);
      expect(val.matches).toHaveLength(2);
      expect(val.matches[0]).toMatchObject({ matchId: "m1", name: "pommes pervers", tag: "8766" });
      expect(val.matches[1]).toEqual({ matchId: "m2", startedAt: "2025-01-01T00:00:00Z" });
    }

    const idOk = decodeResource(
      { kind: "matchIdentity", region: "eu", matchId: "m2", puuid },
      { data: { players: [{ puuid, name: "Old Name", tag: "EUW" }] } },
    );
    expect(Result.getOrThrow(idOk)).toEqual({ name: "Old Name", tag: "EUW" });

    const idHidden = decodeResource(
      { kind: "matchIdentity", region: "eu", matchId: "m2", puuid },
      { data: { players: [{ puuid, name: "", tag: "" }] } },
    );
    expect(Result.getOrThrow(idHidden)).toBeNull();
  });

  it("runs DO name jobs one upstream call per alarm, handles 404s, invalidates HTML, and reuses cached names", async () => {
    const sql = makeSql();
    const store = createStore(sql);
    let clock = 1_000_000;
    const puuid = samplePuuid(0);
    let upstreamCalls = 0;
    const source: DataSource = {
      kind: "live",
      get: async (resource): Promise<Answer> => {
        upstreamCalls += 1;
        if (resource.kind === "storedMatchesList") {
          return {
            status: 200,
            headers: {},
            body: {
              results: { total: 3 },
              data: [
                { meta: { id: "m0", started_at: "2026-04-01T00:00:00Z" }, stats: { name: "", tag: "" } },
                { meta: { id: "m1", started_at: "2025-06-01T00:00:00Z" }, stats: { name: "", tag: "" } },
                { meta: { id: "m2", started_at: "2024-01-01T00:00:00Z" }, stats: { name: "", tag: "" } },
              ],
            },
          };
        }
        if (resource.kind === "matchIdentity") {
          if (resource.matchId === "m1") return { status: 404, headers: {}, body: {} };
          const name = resource.matchId === "m0" ? "Current Name" : "Old Name";
          return { status: 200, headers: {}, body: { data: { players: [{ puuid, name, tag: "8766" }] } } };
        }
        return { status: 404, headers: {}, body: {} };
      },
    };
    const gateway = createGateway({ source, store, perMinute: 30, now: () => clock });
    const invalidated: string[] = [];
    const scheduled: number[] = [];
    const jobs = createNameJobs({
      sql,
      gateway,
      now: () => clock,
      paceMs: 1000,
      scheduleAlarm: (at) => {
        scheduled.push(at);
      },
      onUpdate: (p) => invalidated.push(p),
    });

    const initial = await jobs.readAndSchedule(puuid, "eu");
    expect(initial.status).toBe("checking");
    expect(scheduled.length).toBe(1);

    // Step 1: fetches storedMatchesList (1 upstream call).
    clock += 500;
    expect(await jobs.runAlarm()).toBe(true);
    expect(upstreamCalls).toBe(1);

    // Steps 2-4: one match lookup per alarm (m0 -> 200, m1 -> 404, m2 -> 200).
    for (let i = 0; i < 3; i++) {
      clock += 1500;
      expect(await jobs.runAlarm()).toBe(true);
    }
    expect(upstreamCalls).toBe(4);
    expect(invalidated.length).toBeGreaterThanOrEqual(3);

    const final = await jobs.readAndSchedule(puuid, "eu");
    expect(final.status).toBe("done");
    expect(final.checked).toBe(3);
    expect(final.segments).toHaveLength(2);
    expect(final.segments[0]).toMatchObject({ name: "Current Name", tag: "8766" });
    expect(final.segments[1]).toMatchObject({ name: "Old Name", tag: "8766" });

    // No further alarms needed.
    clock += 5000;
    expect(await jobs.runAlarm()).toBe(false);
  });

  it("renders Name history states cleanly with XSS escaping and explains sampling on About", () => {
    const base: PlayerOverview = {
      platform: "pc",
      mode: "competitive",
      account: {
        puuid: samplePuuid(0),
        region: "eu",
        platforms: ["pc"],
        name: "pommes pervers",
        tag: "8766",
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
    expect(checkingPage.cacheControl).toBe("no-store");
    expect(checkingPage.refreshSeconds).toBe(5);
    const checkingHtml = Effect.runSync(renderDocument(checkingPage));
    expect(checkingHtml).toContain("Name history");
    expect(checkingHtml).toContain("This page refreshes every 5 seconds.");
    expect(checkingHtml).toContain('<meta http-equiv="refresh" content="5">');

    const partialPage = playerPage({
      data: {
        ...base,
        nameHistory: {
          status: "partial",
          checked: 6,
          total: 740,
          updatedAt: 1000,
          segments: [
            {
              name: "pommes pervers",
              tag: "8766",
              from: "2026-01-01T00:00:00Z",
              to: "2026-04-01T00:00:00Z",
              matches: 6,
            },
          ],
        },
      },
      meta,
    });
    expect(partialPage.cacheControl).toBe("no-store");
    expect(partialPage.refreshSeconds).toBe(5);
    const partialHtml = Effect.runSync(renderDocument(partialPage));
    expect(partialHtml).toContain('<meta http-equiv="refresh" content="5">');
    expect(partialHtml).toContain("Checked 6 of 740 stored matches so far. This page refreshes every 5 seconds.");

    const multiPage = playerPage({
      data: {
        ...base,
        nameHistory: {
          status: "done",
          checked: 10,
          total: 740,
          updatedAt: 1000,
          segments: [
            {
              name: "pommes <script>",
              tag: "8766",
              from: "2025-01-10T00:00:00Z",
              to: "2026-04-01T00:00:00Z",
              matches: 6,
            },
            { name: "古い名前", tag: "EUW", from: "2023-03-01T00:00:00Z", to: "2023-03-20T00:00:00Z", matches: 4 },
          ],
        },
      },
      meta,
    });
    expect(multiPage.cacheControl).not.toBe("no-store");
    expect(multiPage.refreshSeconds).toBeUndefined();
    const multiHtml = Effect.runSync(renderDocument(multiPage));
    expect(multiHtml).not.toContain('http-equiv="refresh"');
    expect(multiHtml).not.toContain("<script>");
    expect(multiHtml).toContain("&lt;script&gt;");
    expect(multiHtml).toContain('<bdi translate="no">古い名前</bdi>');
    expect(multiHtml).toContain("seen in matches between Jan 2025 and Apr 2026");
    expect(multiHtml).toContain("seen in matches in Mar 2023");
    expect(multiHtml).toContain("Short-lived names between checked matches can be missed.");

    const aboutHtml = Effect.runSync(renderDocument(aboutPage()));
    expect(aboutHtml).not.toContain('http-equiv="refresh"');
    expect(aboutHtml).toContain("Name history sampling");
    expect(aboutHtml).toContain("round(j × (N − 1) / (K − 1))");
    expect(aboutHtml).toContain("ceil(log2(b − a))");
  });

  it("finishes a 740-match heavy player in <= 35s when free while preserving the 40% foreground reserve", async () => {
    const sql = makeSql();
    const store = createStore(sql);
    let clock = 10_000_000;
    const start = clock;
    const puuid = samplePuuid(0);
    const list = makeMatches(740);
    const source: DataSource = {
      kind: "live",
      get: async (resource): Promise<Answer> => {
        if (resource.kind === "storedMatchesList") {
          return {
            status: 200,
            headers: {},
            body: {
              results: { total: 740 },
              data: list.map((m) => ({
                meta: { id: m.matchId, started_at: m.startedAt },
                stats: { name: "", tag: "" },
              })),
            },
          };
        }
        if (resource.kind === "matchIdentity") {
          const idx = Number(resource.matchId.replace("match-", ""));
          const name = idx < 200 ? "NewName" : idx < 500 ? "MidName" : "OldName";
          return { status: 200, headers: {}, body: { data: { players: [{ puuid, name, tag: "8766" }] } } };
        }
        return { status: 200, headers: {}, body: { data: { incidents: [], maintenances: [] } } };
      },
    };
    const gateway = createGateway({ source, store, perMinute: 30, now: () => clock });
    // Simulate 5 foreground calls already spent loading the player page.
    for (let i = 0; i < 5; i++) await gateway.read({ kind: "status", region: "eu" });

    let nextAlarm: number | null = null;
    const jobs = createNameJobs({
      sql,
      gateway,
      now: () => clock,
      scheduleAlarm: (at) => {
        nextAlarm = at;
      },
    });
    await jobs.readAndSchedule(puuid, "eu");
    let alarms = 0;
    while (nextAlarm !== null) {
      clock = nextAlarm;
      nextAlarm = null;
      await jobs.runAlarm();
      alarms += 1;
      if (alarms > 30) break;
    }
    const elapsedMs = clock - start;
    const final = await jobs.readAndSchedule(puuid, "eu");
    expect(final.status).toBe("done");
    expect(final.segments).toHaveLength(3);
    expect(alarms).toBe(15); // 1 list + 14 match lookups, 1 upstream call per alarm
    expect(elapsedMs).toBeLessThanOrEqual(35_000);
    // Foreground reserve must still allow immediate foreground calls without hitting UpstreamBusy!
    expect(gateway.backgroundReadyInMs?.()).toBeGreaterThanOrEqual(0);
    await expect(gateway.read({ kind: "status", region: "na" })).resolves.toBeDefined();
  });
});
