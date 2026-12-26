import { isPuuid, PLATFORMS, type Platform, type Mode } from "../../shared/api.ts";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sept", "Oct", "Nov", "Dec"];
const pad2 = (n: number) => (n < 10 ? `0${n}` : String(n));
const addCommas = (n: number): string => {
  const s = String(Math.abs(n));
  if (s.length <= 3) return n < 0 ? `-${s}` : s;
  let out = "";
  let i = s.length % 3 || 3;
  out = s.slice(0, i);
  for (; i < s.length; i += 3) out += `,${s.slice(i, i + 3)}`;
  return n < 0 ? `-${out}` : out;
};

export const formatDate = (value: string | number | Date): string => {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "unknown";
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]!} ${date.getUTCFullYear()}, ${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())} UTC`;
};

export const formatMonthYear = (value: string | number | Date): string => {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "unknown";
  return `${MONTHS[date.getUTCMonth()]!} ${date.getUTCFullYear()}`;
};
export const formatNumber = (value: number): string => addCommas(Math.round(value));
export const formatChange = (value: number): string => {
  if (value === 0) return "0";
  const rounded = Math.round(value);
  if (rounded === 0) return "0";
  return rounded > 0 ? `+${addCommas(rounded)}` : addCommas(rounded);
};
export const ratio = (a: number, b: number): string => (a / Math.max(1, b)).toFixed(2);
export const percent = (part: number, total: number): string =>
  total === 0 ? "0%" : `${Math.round((part / total) * 100)}%`;

const TIERS = ["Iron", "Bronze", "Silver", "Gold", "Platinum", "Diamond", "Ascendant", "Immortal"];
/** Riot's competitive tier ids: 3 is Iron 1, three per tier, 27 is Radiant. */
export const tierName = (id: number): string => {
  if (id === 27) return "Radiant";
  const name = TIERS[Math.floor((id - 3) / 3)];
  return id < 3 || name === undefined ? "Unranked" : `${name} ${((id - 3) % 3) + 1}`;
};

export const REGION_NAMES: Record<string, string> = {
  na: "North America",
  eu: "Europe",
  ap: "Asia Pacific",
  kr: "Korea",
  br: "Brazil",
  latam: "Latin America",
};
export const PLATFORM_NAMES: Record<Platform, string> = { pc: "PC", console: "Console" };

export const platformOf = (value: string | null): Platform =>
  (PLATFORMS as ReadonlyArray<string>).includes(value ?? "") ? (value as Platform) : "pc";

export const playerPath = (
  puuid: string,
  platform: Platform = "pc",
  mode: Mode = "competitive",
  act?: string,
  page = 1,
): string => {
  const parts: string[] = [];
  if (platform !== "pc") parts.push(`platform=${platform}`);
  if (mode !== "competitive") parts.push(`mode=${mode}`);
  if (act) parts.push(`act=${encodeURIComponent(act)}`);
  if (page > 1) parts.push(`page=${page}`);
  return `/players/${puuid}` + (parts.length ? "?" + parts.join("&") : "");
};
export const playerLink = (puuid: string | null, name: string, tag: string) =>
  puuid && isPuuid(puuid)
    ? `/players/${puuid.toLowerCase()}`
    : `/search?riot-id=${encodeURIComponent(`${name}#${tag}`).replaceAll("%20", "+")}`;
export const matchPath = (region: string, matchId: string): string =>
  `/matches/${region}/${encodeURIComponent(matchId)}`;
export const leaderboardPath = (region: string, platform: Platform = "pc", page = 1, act?: string): string => {
  const parts: string[] = [];
  if (platform !== "pc") parts.push(`platform=${platform}`);
  if (act) parts.push(`act=${encodeURIComponent(act)}`);
  if (page > 1) parts.push(`page=${page}`);
  return parts.length === 0 ? `/leaderboard/${region}` : `/leaderboard/${region}?${parts.join("&")}`;
};
