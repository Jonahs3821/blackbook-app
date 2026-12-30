# blackbook. — web app (v1 scaffold)

Matte black, tab-based odds board for 21+ bettors: best price, estimated hit
chance, and edge across sportsbooks, pick'em apps (PrizePicks, Underdog,
Sleeper, Pick6), exchanges, and Polymarket. No search boxes — tabs, everything
together. No guaranteed-win claims, ever.

This is the first real scaffold: a Node.js standard-library server (zero npm
installs) that serves the frontend and proxies ParlayAPI so the API key stays
on the server. No fake accounts or payments — those come next, for real.

## Run it on your laptop

You need Node.js 18+ (check with `node --version`). No `npm install` needed.

```bash
cd blackbook-app

# Without a key: live preview moneylines only (5 games/league), props off
node server.js

# With your free ParlayAPI key: every game + spreads/totals + live props
PARLAY_API_KEY=your-key-here node server.js
```

Then open http://localhost:3000

On Windows PowerShell, set the key like this instead:

```powershell
$env:PARLAY_API_KEY="your-key-here"; node server.js
```

**Key safety:** the key is read from the `PARLAY_API_KEY` environment variable
and sent only in the `X-API-Key` header. Never put it in code, in a URL, in
the frontend, or in chat. Rotate the old key (it was pasted in chat once):
create a fresh key in the ParlayAPI dashboard, use that one, delete the old.

## Architecture

```
browser ──> server.js ──> ParlayAPI
              │
              ├─ serves public/index.html (matte black tabs UI)
              ├─ GET /api/health
              ├─ GET /api/odds?sport=basketball_nba
              │     key set  -> /v1/sports/{sport}/odds?regions=us&markets=h2h,spreads,totals
              │     no key   -> /v1/try/{sport}/odds  (public preview)
              └─ GET /api/props?sport=basketball_nba&market=player_points
                    key set  -> /v1/sports/{sport}/props (incl. pick'em books)
                    no key   -> clean 503 JSON explaining what to set
```

- **Cache:** odds 60s, props 120s, in memory. 100 users viewing the same
  league cost the same credits as 1 user.
- **Allowlists:** sport and prop market are validated server-side.
- **Meta:** responses include `meta.requestsRemaining` (from ParlayAPI's
  `x-requests-remaining` header) so credit burn is always visible.
- **Frontend math:** best price per side; fair hit chance = median implied
  probability across books, no-vig normalized (pick'em prices excluded from
  the consensus); edge = fair chance − implied chance at the best price.
  Parlay slip shows combined odds, estimated hit chance, $10 payout, EV.

## Credit costs (ParlayAPI)

| Request | Credits |
|---|---|
| Preview moneylines (no key) | 0 |
| Keyed odds, 1 market, 1 region | 1 |
| Keyed odds as configured (h2h+spreads+totals) | 3 |
| Props page | 3 |

Free plan: 1,000 credits/month, no card. Paid: Starter $5/mo (20k),
Pro $20/mo (100k), Business $40/mo (1M + streaming). With the cache, one
league refreshed every minute around the clock is ~43k odds calls/month —
plan the refresh cadence around game times, not 24/7, until revenue covers it.

## Next steps (in order)

1. **Rotate the API key** and run keyed locally; confirm props + all games.
2. **Accounts + Stripe** — email login, $19.99/month, self-serve
   cancel/refund. ~53 subscribers ≈ $1,000/month before costs.
   Stripe takes 2.9% + 30¢ per charge.
3. **Data agreement** — ParlayAPI's terms require a separate signed
   agreement for public display/redistribution of raw data. Get it before
   charging anyone. (Or evaluate their branded widget.)
4. **Name/domain check** — blackbook. trademark + domain availability
   before launch. Domain ~$15/yr.
5. **21+ gate + state awareness** — age gate, only show books legal in the
   user's state, responsible-gambling copy everywhere. Legal review before
   public launch, affiliate links, or ad claims.
6. **Hosting** — researched 2026-12-30, deploy-ready, not yet deployed
   (no spending without Jonahs's approval). Recommended: Render Starter,
   flat $7/mo always-on (free tier sleeps after 15 min idle — bad for an
   odds board); `render.yaml` Blueprint in this folder prompts for
   `PARLAY_API_KEY` in the dashboard, never in code. Alternatives checked
   the same day: Railway Hobby $5/mo minimum plus usage (bill varies),
   Fly.io 512MB machine $3.69/mo (cheapest, most technical). Later, when
   accounts need a database, Render Postgres adds ~$6/mo (~$13/mo total).
7. **Marketing** — TikTok/Reels of real best-price finds, betting
   Discords/Reddit within their rules, matchup pages for search.
8. Native iPhone/Android app only after the web app earns — App Store
   gambling-adjacent review is strict and stores take 15–30%.

## Files

- `server.js` — server + ParlayAPI proxy (stdlib only)
- `public/index.html` — the whole frontend (matte black, tabs)
- `.env.example` — environment template (copy values into your shell/host)
- `.gitignore` — keeps `.env` and `node_modules` out of git
