import "varlock/auto-load";
import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { Effect } from "effect";
import Valstats from "./src/server/index.ts";

export default Alchemy.Stack(
  "Valstats",
  // Without an account (local dev) state stays in .alchemy/; deployments keep it in Cloudflare.
  {
    providers: Cloudflare.providers(),
    state: process.env["CLOUDFLARE_ACCOUNT_ID"] ? Cloudflare.state() : Alchemy.localState(),
  },
  // @effect-diagnostics-next-line anyUnknownInErrorContext:off -- Alchemy's Worker class type carries `any` in its requirements
  Effect.gen(function* () {
    const worker = yield* Valstats;
    return { url: worker.url };
  }),
);
