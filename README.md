# valstats

Look up a Valorant player by Riot ID (`name#tag`).

[Live site](https://vs.teyd.workers.dev) · [Quick start](#quick-start) · [Deploy](#deploy)

- Compare win rates across acts with labeled trend strips.
- Browse match history by mode.
- Open a match scoreboard or a regional leaderboard.
- Share a player page at `/players/{puuid}`.

Effect v4 and Effect UI render every page on the server. No client JavaScript.

## Quick start

With [mise](https://mise.jdx.dev/) installed, run:

```sh
mise install
mise exec -- pnpm install
mise exec -- pnpm dev
```

Open [localhost:8787](http://localhost:8787) and search for `SampleFox#DEMO`.
Sample data works without an API key or a Cloudflare account.

For live data, set `HENRIK_API_KEY` in `.env.local` and restart the dev server.

## Deploy

Use [Alchemy](https://alchemy.run/) to deploy to the Cloudflare Workers free plan.

Locally, authenticate once with an Alchemy profile and deploy without an API token:

1. Connect Cloudflare with `mise exec -- pnpm exec alchemy profile edit`.
2. Set `CLOUDFLARE_ACCOUNT_ID` and `HENRIK_API_KEY` in `.env.local`.
3. Preview the changes with `mise exec -- pnpm run plan`.
4. Run `mise exec -- pnpm exec alchemy deploy --stage prod --no-input --yes` to deploy and print the site URL. `pnpm run deploy` also runs checks and tests first; pass Alchemy flags through `pnpm exec alchemy deploy` as above.

CI runs on pushes to `master` and on manual dispatches. The `verify` job runs checks and tests without secrets. The `deploy` job targets the GitHub `production` environment, so it waits for reviewer approval before deploying.

Set these secrets in the `production` environment: `CLOUDFLARE_API_TOKEN` (a scoped token with Workers Scripts edit access), `CLOUDFLARE_ACCOUNT_ID`, `HENRIK_API_KEY` and `HENRIK_REQUESTS_PER_MINUTE`.

---

Player and leaderboard data comes from [HenrikDev](https://docs.henrikdev.xyz/). The Durable Object caches [Valorant-API](https://valorant-api.com/) seasons and game mode names for a day. A new season UUID or queue seen in an existing HenrikDev response triggers an early refresh. The last good data and bundled defaults cover outages.

The act picker lists finished ranked acts after a one-day rollover window. Current always uses HenrikDev’s default. New queues seen on status or match pages appear under More modes. Only HenrikDev queue IDs and supported aliases can filter stored matches; game assets alone can include practice modes.
