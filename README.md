# valstats

A bare Valorant stats website: player search, rank and rating history, match scoreboards and leaderboards. Server-rendered with Effect UI in a Cloudflare Worker, no client JavaScript. A Durable Object caches answers from the unofficial [HenrikDev API](https://docs.henrikdev.xyz/) and keeps within its request budget.

This site isn't endorsed by Riot Games and doesn't reflect the views or opinions of Riot Games.

## Run locally

```sh
mise exec -- pnpm install
mise exec -- pnpm dev      # http://localhost:8787 (the next free port if taken)
```

No key or Cloudflare account is needed. Without a key the site serves invented, labelled sample data: `SampleFox#DEMO` and `SampleOwl#DEMO` in Europe.

For real data, put the key in `.env.local` (never committed):

```sh
HENRIK_API_KEY=...
```

`HENRIK_REQUESTS_PER_MINUTE` (default 30) should match the key's limit. See `.env.schema`.

One player page is four lookups, but HenrikDev may count each as several requests (a ten-match list was measured at nine), so a 30 per minute key serves only about two uncached players per minute. Cached and stale answers cover the rest.

`alchemy dev` writes the values it binds, including the key, to `.alchemy/state/` (ignored by git). Don't share that folder.

## Checks

```sh
mise exec -- pnpm check    # format, lint, types
mise exec -- pnpm test
```

## Deploy

1. Add to `.env.local`: `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` and `HENRIK_API_KEY`.
   The token needs to edit Workers Scripts and the Secrets Store on that account, because Alchemy also deploys its own state store Worker there.
2. Preview the changes: `mise exec -- pnpm run plan`
3. Deploy the `prod` stage: `mise exec -- pnpm run deploy` (with `run`; `pnpm deploy` is a different pnpm command).

The command prints the Worker's URL.
