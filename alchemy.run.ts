import "varlock/auto-load";
import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { Effect, Layer, Redacted } from "effect";
import type { StatsObject } from "./src/server/stats-object.ts";

import { execFileSync } from "node:child_process";

const git = (...args: string[]) =>
  execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
function revision() {
  try {
    const sha = git("rev-parse", "HEAD");
    if (!/^[a-f0-9]{40}$/.test(sha)) return "unknown";
    return sha;
  } catch {
    return "unknown";
  }
}

export default Alchemy.Stack(
  "Valstats",
  // `alchemy dev` keeps its state in .alchemy/ and never bootstraps a remote store, whatever the
  // environment holds; plan, deploy and destroy keep it in Cloudflare.
  {
    providers: Cloudflare.providers(),
    state: Layer.unwrap(
      Effect.map(Alchemy.ALCHEMY_DEV, (dev) => (dev ? Alchemy.localState() : Cloudflare.state())),
    ).pipe(Layer.orDie),
  },
  Effect.gen(function* () {
    const worker = yield* Cloudflare.Worker("Valstats", {
      name: "vs",
      main: "./src/server/index.ts",
      // Newest date the installed workerd (1.20261117.1) accepts.
      compatibility: { date: "2026-11-17" },
      observability: { enabled: true },
      dev: { port: 8787 },
      // Workers Cache answers from the edge without running the Worker, so hits skip the visitor limiter.
      cache: { enabled: true, crossVersionCache: false },
      assets: {
        directory: "./dist/assets",
        htmlHandling: "drop-trailing-slash",
        notFoundHandling: "none",
      },
      build: {
        input: {
          transform: { define: { "process.env.NODE_ENV": '"production"' } },
          resolve: { conditionNames: ["production", "workerd", "worker", "browser", "import", "default"] },
        },
      },
      env: {
        VS_REVISION: revision(),
        HENRIK_REQUESTS_PER_MINUTE: process.env["HENRIK_REQUESTS_PER_MINUTE"] ?? "30",
        ...(process.env["HENRIK_API_KEY"] ? { HENRIK_API_KEY: Redacted.make(process.env["HENRIK_API_KEY"]) } : {}),
        StatsObject: Cloudflare.DurableObject<StatsObject>("StatsObject", { storage: "sqlite" }),
      },
    });
    return { url: worker.url };
  }),
);
