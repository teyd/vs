# valstats

Production Worker: [vs.teyd.workers.dev](https://vs.teyd.workers.dev).

A bare Valorant stats website: search by Riot ID (`name#tag`), rank, act history and matches by mode, match scoreboards and leaderboards. Server-rendered with Effect UI in a Cloudflare Worker, no client JavaScript. A Durable Object caches answers from the unofficial [HenrikDev API](https://docs.henrikdev.xyz/) and keeps within its request budget.

This site isn't endorsed by Riot Games and doesn't reflect the views or opinions of Riot Games.

## Run locally

```sh
mise exec -- pnpm install
mise exec -- pnpm dev      # http://localhost:8787 (the next free port if taken)
```

No key or Cloudflare account is needed, and `pnpm dev` keeps its state in `.alchemy/` even when an account is configured. Without a key the site serves invented, labelled sample data: `SampleFox#DEMO` and `SampleOwl#DEMO` in Europe.

For real data, put the key in `.env.local` (never committed):

```sh
HENRIK_API_KEY=...
```

`HENRIK_REQUESTS_PER_MINUTE` (default 30) should match the key's limit. See `.env.schema`.

Player pages request only the selected mode. Competitive merges platform-specific `mmr-history` and the latest 20 `stored-mmr-history` records with up to 20 `stored-matches` by match ID. Recent ratings take priority. Unmatched games keep blank RR cells and unmatched ratings remain visible. Other tabs skip rating history. Stored games can span platforms, omit games and lack free-for-all winners; the page flags these limits. Mode links use catalog queue IDs (`hurm` for Team Deathmatch). Act history comes from the rank response. The scoreboard aggregates enemy kills and damage from the single v4 match response.

Server-rendered SVG charts need at least three observations. Each dot column is a separate observation. Question marks indicate missing or discontinuous RR or acts without games. Expand “Graph as text” for exact RR with tiers and a text alternative to each chart. Round leads require a complete ordered sequence consistent with the final team scores. Round pins use the recorded winner and end reason. Side switches are labelled only when the winning roles confirm them.

HenrikDev counts the Riot requests it makes. Estimate about 9 requests for a cold competitive page (account, rank, history and stored games at about 2 each, plus 1 observed for stored ratings), 6 for another cold mode, and 2 for a new mode with account and rank cached. A v4 list of just five games cost about 5 by itself. When the budget is spent, a page without a stale copy answers 503 with `Retry-After`; 429 is only the per-visitor limit.

There is no console leaderboard, because HenrikDev answers `/leaderboard/{region}/console` with the PC ranking (seen for Europe).

## Caching

The Worker enables [Workers Cache](https://developers.cloudflare.com/workers/cache/), so a cache hit is answered at the edge without running the Worker or counting against the visitor limit. Each deployment starts with an empty cache. The lifetimes are the `CACHE_*` values in `src/server/pages/layout.ts`; stale or partial data, redirects and errors are `no-store`. Cacheable pages carry a weak `ETag` and answer `If-None-Match` with 304. Player and match pages are kept out of search engines. `alchemy dev` does not emulate the edge cache.

`alchemy dev` writes the values it binds, including the key, to `.alchemy/state/` (ignored by git). Don't share that folder.

## Checks

```sh
mise exec -- pnpm check    # format, lint, types
mise exec -- pnpm test
```

## Deploy

1. Connect Cloudflare to your Alchemy profile once (`mise exec -- pnpm exec alchemy profile edit`, OAuth); no API token is needed then. Add `CLOUDFLARE_ACCOUNT_ID` and `HENRIK_API_KEY` to `.env.local`.
   Without a profile (CI), set `CLOUDFLARE_API_TOKEN` too; it needs to edit Workers Scripts and the Secrets Store, because Alchemy also deploys its own state store Worker.
2. Preview the changes: `mise exec -- pnpm run plan`
3. Deploy the `prod` stage: `mise exec -- pnpm run deploy` (with `run`; `pnpm deploy` is a different pnpm command).

The command prints the Worker's URL.
