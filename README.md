# fantasy-football-dashboard
Show multiple sleeper rosters in one simple view

## Now Card endpoint

`worker/` is a Cloudflare Worker serving `GET https://fantasy.alexrog.com/api/fantasy-now`:
a ~1 KB JSON summary of this week's Sleeper matchups (scores, projections, opponent, starters
playing / yet to play), cached 60s at the edge. Deploy with `npx wrangler deploy` from `worker/`.
