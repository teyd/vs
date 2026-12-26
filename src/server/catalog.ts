import { Schema } from "effect";
import { MODES } from "../shared/api.ts";
import { fallbackActs } from "./acts.ts";

const DAY = 86_400_000;
const S = Schema.String;
const Seasons = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      uuid: S,
      parentUuid: Schema.NullOr(S),
      displayName: S,
      type: Schema.NullOr(S),
      startTime: Schema.optional(S),
      endTime: S,
    }),
  ),
});
const decodeSeasons = Schema.decodeUnknownSync(Seasons);
const decodeModes = Schema.decodeUnknownSync(
  Schema.Struct({ data: Schema.Array(Schema.Struct({ displayName: S, assetPath: S })) }),
);
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

type Act = (typeof fallbackActs)[number] & { start?: string };
// Accept canonical Roman numerals and decimal act numbers; never infer an ordinal from array order.
function ordinal(token: string) {
  if (/^\d+$/.test(token)) return Number(token);
  if (!/^X*(IX|IV|V?I{0,3})$/.test(token)) return 0;
  return token
    .replace("IX", "VIIII")
    .replace("IV", "IIII")
    .split("")
    .reduce((n, c) => n + (c === "X" ? 10 : c === "V" ? 5 : 1), 0);
}
export function parseSeasons(body: unknown): Act[] {
  const { data } = decodeSeasons(body);
  const parents = new Map(data.map((s) => [s.uuid, s.displayName]));
  const acts: Act[] = [];
  for (const s of data) {
    if (s.type !== "EAresSeasonType::Act" || !uuid.test(s.uuid)) continue;
    const parent = parents.get(s.parentUuid ?? "")?.replace(/^EPISODE (\d+)$/i, "E$1");
    const token = /^ACT ([IVX]+|\d+)$/i.exec(s.displayName)?.[1]?.toUpperCase();
    const number = ordinal(token ?? "");
    const id = s.uuid.toLowerCase();
    const label = parent && /^(E|V)\d+$/.test(parent) && number > 0 ? `${parent} Act ${number}` : id;
    const end = s.endTime.slice(0, 10);
    if (Number.isFinite(Date.parse(end))) acts.push({ id, label, end, ...(s.startTime ? { start: s.startTime } : {}) });
  }
  return acts.toSorted((a, b) => Date.parse(b.end) - Date.parse(a.end));
}

function parseModes(body: unknown) {
  const names: Record<string, string> = {};
  for (const m of decodeModes(body).data) {
    const key = m.assetPath.split("/").at(-2)?.toLowerCase();
    if (key && safeQueue(key)) names[key] = m.displayName;
  }
  return names;
}

// Only queue IDs from HenrikDev may become filters. Asset folders supply names, never IDs.
const safeQueue = (id: string) => /^[a-z][a-z0-9_-]{0,63}$/.test(id) && !(id in Object.prototype);
const queueKey = (id: string) =>
  id
    .toLowerCase()
    .replace(/^console_/, "")
    .replace(/^premier-.+$/, "premier")
    .replace(/^teamdeathmatch$/, "hurm");
type Names = Record<string, string>;
interface Snapshot {
  acts: Act[];
  names: Names;
  queues: Names;
  expires: number;
  misses: string[];
}

const download = async (path: string) => {
  const response = await fetch(`https://valorant-api.com/v1/${path}`, { signal: AbortSignal.timeout(2500) });
  if (!response.ok) throw new Error("Catalogue unavailable");
  return response.json();
};

// Keep discovery independent of the evictable data/HTML cache and HenrikDev's request budget.
export function createCatalog(kv?: Pick<SyncKvStorage, "get" | "put">, load = download, now = Date.now) {
  const key = "catalog:2";
  // Keep the last good names and queues while refreshing older snapshots without start dates.
  const current = kv?.get<Snapshot>(key);
  const prior = current ?? kv?.get<Snapshot>("catalog:1");
  const state: Snapshot = prior ?? {
    acts: fallbackActs,
    names: {},
    queues: {},
    expires: 0,
    misses: [],
  };
  if (!current && prior) state.expires = 0;
  const byId = new Map(state.acts.map((a) => [a.id, a]));
  let pending: Promise<void> | undefined;
  const save = () => kv?.put(key, state);
  const index = () =>
    state.acts.map((a) => ({
      ...a,
      startAt: Date.parse(a.start ?? ""),
      endAt: Date.parse(a.end),
      cutoff: Date.parse(a.end) + DAY,
    }));
  let archive = index();
  async function refresh() {
    const [acts, names] = await Promise.allSettled([
      load("seasons").then(parseSeasons),
      load("gamemodes").then(parseModes),
    ]);
    if (acts.status === "fulfilled" && acts.value.length) {
      // A partial publication must not erase known history or replace good names with UUIDs.
      for (const act of acts.value) if (act.label !== act.id || !byId.has(act.id)) byId.set(act.id, act);
      state.acts = [...byId.values()].toSorted((a, b) => Date.parse(b.end) - Date.parse(a.end));
      archive = index();
    }
    if (names.status === "fulfilled") Object.assign(state.names, names.value);
    state.expires = now() + DAY;
    save();
  }
  async function ensure(ids: readonly string[] = [], queues: readonly { id: string; name: string }[] = []) {
    if (!kv) return;
    const due = now() >= state.expires;
    if (due && !pending) state.misses = [];
    const unknown = ids.filter((id) => !byId.has(id) && uuid.test(id) && !state.misses.includes(id));
    let changed = false;
    for (const q of queues) {
      const id = queueKey(q.id);
      if (!safeQueue(id) || id === "unknown") continue;
      // Preserve approved abbreviated labels for variant queues and Premier subqueues.
      if (/^(abilitydraftarena|aros_replication|skirmish.*|premier)$/.test(id) && Object.hasOwn(MODES, id)) continue;
      if (!Object.hasOwn(state.queues, id) && !Object.hasOwn(MODES, id)) unknown.push(id);
      const name = q.name && q.name !== "Unknown" && q.name !== q.id ? q.name : (state.queues[id] ?? MODES[id] ?? id);
      if (state.queues[id] !== name) {
        state.queues[id] = name;
        changed = true;
      }
    }
    if (unknown.length) state.misses = [...new Set([...state.misses, ...unknown])].slice(-128);
    if (due || unknown.length)
      pending ??= refresh().finally(() => {
        pending = undefined;
      });
    if (pending) await pending;
    else if (changed) save();
  }
  function modeName(raw: string, name: string) {
    const id = queueKey(raw);
    if (!safeQueue(id)) return name && name !== "Unknown" ? name : raw;
    const observed = state.queues[id];
    return observed && observed !== id
      ? observed
      : (MODES[id] ?? state.names[id] ?? (name === "Unknown" ? raw : name || raw));
  }
  return {
    ensure,
    modeName,
    hasMode: (id: string) => Object.hasOwn(MODES, id) || Object.hasOwn(state.queues, id),
    modes: () => ({ ...MODES, ...Object.fromEntries(Object.keys(state.queues).map((id) => [id, modeName(id, id)])) }),
    label: (id: string) =>
      byId.get(id.toLowerCase())?.label ??
      id.replace(
        /^([ev])(\d+)a(\d+)$/i,
        (_, prefix: string, n: string, a: string) => `${prefix.toUpperCase()}${n} Act ${a}`,
      ),
    playerActs: () => {
      const time = now();
      return archive
        .filter((a) => a.endAt <= time || a.startAt <= time)
        .map(({ id, label, endAt }) => ({
          id,
          label: endAt > time ? `Current (${label})` : label,
        }));
    },
    // Episode 1 predates ranked boards. Allow one day for regional rollovers.
    finished: () =>
      archive.filter((a) => !a.label.startsWith("E1 ") && a.cutoff <= now()).map(({ id, label }) => ({ id, label })),
  };
}
