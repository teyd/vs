import "varlock/auto-load";
import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { Effect, Layer } from "effect";
import Valstats from "./src/server/index.ts";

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

process.env["VS_REVISION"] = revision();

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
  // @effect-diagnostics-next-line anyUnknownInErrorContext:off -- Alchemy's Worker class type carries `any` in its requirements
  Effect.gen(function* () {
    const worker = yield* Valstats;
    return { url: worker.url };
  }),
);
