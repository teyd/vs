/** Where upstream answers come from: the live HenrikDev API or sample fixtures. */
import { sampleBody } from "./fixtures.ts";
import { type Resource, upstreamPath } from "./resource.ts";

export interface Answer {
  readonly status: number;
  /** Lower-cased names. */
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: unknown;
}

/** Deliberately carries no cause: a transport error could hold the request and its key. */
export class Unreachable extends Error {
  readonly _tag = "Unreachable" as const;
  constructor() {
    super("Unreachable");
  }
}

export interface DataSource {
  readonly kind: "live" | "sample";
  readonly get: (resource: Resource) => Promise<Answer>;
}

export const BASE_URL = "https://api.henrikdev.xyz/valorant";
const TIMEOUT_MS = 10_000;

export const liveSource = (key: string, fetchFn: typeof fetch = fetch): DataSource => ({
  kind: "live",
  get: async (resource) => {
    try {
      const response = await fetchFn(`${BASE_URL}${upstreamPath(resource)}`, {
        headers: { authorization: key },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const headers: Record<string, string> = {};
      response.headers.forEach((value, name) => {
        headers[name.toLowerCase()] = value;
      });
      const body: unknown = response.status === 200 ? await response.json() : null;
      return { status: response.status, headers, body };
    } catch {
      throw new Unreachable();
    }
  },
});

export const sampleSource: DataSource = {
  kind: "sample",
  get: async (resource) => {
    const body = sampleBody(resource);
    return { status: body === undefined ? 404 : 200, headers: {}, body };
  },
};
