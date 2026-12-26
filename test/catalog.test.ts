import { createStatsApi } from "../src/server/stats-api.ts";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { fallbackActs } from "../src/server/acts.ts";
import { createBackend } from "../src/server/backend.ts";
import { createCatalog, parseSeasons } from "../src/server/catalog.ts";
import { upstreamPath } from "../src/server/resource.ts";
import { MODES, NotFound } from "../src/shared/api.ts";

// Fields consumed from valorant-api.com/v1/seasons, captured 2026-12-26.
const seasons: unknown = JSON.parse(readFileSync(new URL("./fixtures/seasons.json", import.meta.url), "utf8"));
const day = 86400000;
const id = "ab000000-0000-0000-0000-000000000001";
const upcoming = {
  data: [
    {
      uuid: id,
      parentUuid: "parent",
      type: "EAresSeasonType::Act",
      displayName: "ACT VII",
      endTime: "2028-07-01T00:00:00Z",
    },
    { uuid: "parent", parentUuid: null, type: null, displayName: "V28", endTime: "2028-12-31T00:00:00Z" },
  ],
};
function setup() {
  let snapshot: unknown;
  const kv = {
    get: <T>() => structuredClone(snapshot) as T | undefined,
    put: (_key: string, value: unknown) => {
      snapshot = structuredClone(value);
    },
  };
  let time = Date.parse("2028-07-01");
  const load = vi.fn(async (path: string): Promise<unknown> =>
    path === "seasons" ? seasons : { data: [{ displayName: "Sky Race", assetPath: "GameModes/Sky/Race" }] },
  );
  const open = () => createCatalog(kv, load, () => time);
  return {
    load,
    open,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

describe("catalog", () => {
  it("matches all 42 frozen ranked UUIDs, labels, dates and their order; ignores Era records", () => {
    const acts = parseSeasons(seasons);
    expect(acts.filter((a) => !a.label.startsWith("E1 "))).toEqual(fallbackActs);
    expect(acts).toHaveLength(45);
  });
  it("only identifies a current act inside its published interval", async () => {
    const { open, load, advance } = setup();
    load.mockResolvedValueOnce({
      data: [{ ...upcoming.data[0], startTime: "2028-07-02", endTime: "2028-07-05" }, upcoming.data[1]],
    });
    const catalog = open();
    await catalog.ensure();
    expect(catalog.playerActs().some((a) => a.id === id)).toBe(false);
    advance(day);
    expect(catalog.playerActs()[0]).toEqual({ id, label: "Current (V28 Act 7)" });
    advance(3 * day);
    expect(catalog.playerActs()[0]).toEqual({ id, label: "V28 Act 7" });
  });
  it("merges simultaneous reads, persists across wakes and refreshes once per day", async () => {
    const { load, open, advance } = setup();
    const catalog = open();
    await Promise.all([catalog.ensure(), catalog.ensure()]);
    expect(load).toHaveBeenCalledTimes(2);
    advance(day - 1);
    await open().ensure();
    expect(load).toHaveBeenCalledTimes(2);
    advance(1);
    await open().ensure();
    expect(load).toHaveBeenCalledTimes(4);
  });
  it("refreshes on an unseen UUID and waits for regional rollover before offering it", async () => {
    const { load, open, advance } = setup();
    const catalog = open();
    await catalog.ensure();
    load.mockResolvedValueOnce(upcoming);
    await catalog.ensure([id]);
    expect(catalog.label(id)).toBe("V28 Act 7");
    expect(catalog.finished()[0]?.label).toBe("V27 Act 6");
    advance(day);
    expect(catalog.finished()[0]).toEqual({ id, label: "V28 Act 7" });
    expect(catalog.finished().at(-1)?.label).toBe("E2 Act 1");
    load.mockRejectedValue(new Error("down"));
    await catalog.ensure();
    expect(open().label(id)).toBe("V28 Act 7");
  });
  it("falls back on cold failure, leaves unknown IDs raw and suppresses repeated misses", async () => {
    const { load, open } = setup();
    load.mockRejectedValue(new Error("down"));
    const catalog = open();
    await catalog.ensure([id]);
    await open().ensure([id]);
    expect(load).toHaveBeenCalledTimes(2);
    expect(catalog.label(id)).toBe(id);
    expect(catalog.label(fallbackActs[0]!.id)).toBe("V27 Act 6");
    expect(catalog.label("mystery")).toBe("mystery");
    expect(catalog.label("v26a5")).toBe("V26 Act 5");
  });
  it("adds only observed safe filters, preserves ordering, resolves aliases and updates names", async () => {
    const { open, load } = setup();
    const catalog = open();
    await catalog.ensure();
    expect(catalog.modes()).toEqual(MODES);
    await catalog.ensure(
      [],
      [
        { id: "sky", name: "Unknown" },
        { id: "console_race", name: "Race!" },
        { id: "moon", name: "Unknown" },
        { id: "teamdeathmatch", name: "Team Deathmatch" },
        { id: "premier-scrim", name: "Unknown" },
        { id: "constructor", name: "bad" },
        { id: "fake&size=100", name: "bad" },
      ],
    );
    expect(load).toHaveBeenCalledTimes(4);
    expect(Object.keys(open().modes())).toEqual([...Object.keys(MODES), "sky", "race", "moon"]);
    expect(open().modes()).toMatchObject({ sky: "Sky Race", race: "Race!", moon: "moon" });
    expect(catalog.hasMode("constructor")).toBe(false);
    await catalog.ensure([], [{ id: "moon", name: "Moon Run" }]);
    expect(open().modes().moon).toBe("Moon Run");
    expect(load).toHaveBeenCalledTimes(4);
    for (const mode of Object.keys(catalog.modes())) {
      expect(upstreamPath({ kind: "matches", mode, region: "eu", platform: "pc", puuid: "p" })).toContain(
        `?mode=${mode}&`,
      );
    }
  });
  it("uses a queue learned on the status page without extra Henrik calls and resolves season IDs before rendering", async () => {
    const { open } = setup();
    const calls: string[] = [];
    const backend = createBackend(
      {
        read: async (resource) => {
          calls.push(upstreamPath(resource));
          const meta = { source: "live", fetchedAt: 1, stale: false } as const;
          switch (resource.kind) {
            case "queues":
              return { data: [{ mode_id: "sky", mode: "Sky Race" }], meta };
            case "accountByPuuid":
              return { data: { region: "eu", platforms: ["pc"] }, meta };
            case "mmr":
              return {
                data: { peak: { season: fallbackActs[7]!.id }, seasons: [{ season: fallbackActs[7]!.id }] },
                meta,
              };
            default:
              return { data: [], meta };
          }
        },
      },
      Date.now,
      open(),
    );
    const api = createStatsApi((query) => backend.query(query, "visitor"));
    await api.status("eu");
    const { data } = await api.player({ puuid: id, mode: "sky" });
    expect(data.modes?.sky).toBe("Sky Race");
    expect(data.rank?.peak?.season).toBe("V26 Act 5");
    expect(data.rank?.seasons[0]?.season).toBe("V26 Act 5");
    expect(calls).toHaveLength(5);
    expect(calls.at(-1)).toContain("?mode=sky&");
  });
  it("keeps the picker when the ranked board is unavailable", async () => {
    const api = createBackend({
      read: async () => {
        throw new NotFound();
      },
    });
    const result = await api.query(
      { kind: "leaderboard", region: "eu", page: 1, act: fallbackActs.at(-1)!.id },
      "visitor",
    );
    expect(result).toMatchObject({
      ok: true,
      value: {
        data: { unavailable: true, acts: expect.arrayContaining([{ id: fallbackActs.at(-1)!.id, label: "E2 Act 1" }]) },
      },
    });
  });
});
