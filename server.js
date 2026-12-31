#!/usr/bin/env node
/*
 * blackslip. — The Odds API variant of server.js (drop-in replacement)
 *
 * Same endpoints, same frontend contract, same caching as server.js, but the
 * data feed is The Odds API (https://api.the-odds-api.com/v4) instead of
 * ParlayAPI. To swap feeds: deploy this file as server.js and set the
 * ODDS_API_KEY environment variable instead of PARLAY_API_KEY.
 * The key is sent only in the x-api-key header — never in a URL, never in
 * code, never to the browser. Node.js standard library only.
 *
 * Run:  ODDS_API_KEY=your-key node server-oddsapi.js   (key required)
 *
 * ---- Mapping decisions -----------------------------------------------------
 * GAMES (/api/odds): one call to GET /v4/sports/{sport}/odds with
 *   regions=us,us2,us_dfs,us_ex and markets=h2h,spreads,totals,
 *   oddsFormat=american. The Odds API's event shape (id, sport_key,
 *   commence_time, home_team, away_team, bookmakers[].markets[].outcomes[]
 *   with name/price/point) is already the shape the frontend consumes, so
 *   games pass through almost untouched. Cost: 3 markets x 4 regions =
 *   12 credits per uncached call (vs 3 on ParlayAPI) — the 60s cache matters.
 *
 * PROPS (/api/props): The Odds API has no bulk props endpoint, so:
 *   1. GET /v4/sports/{sport}/events lists event ids (free, no quota).
 *   2. Per event, GET /v4/sports/{sport}/events/{id}/odds for the ONE
 *      requested market (plus its _alternate variant), regions=us,us_dfs.
 *      Cost per event = unique markets returned x 2 regions (max 4).
 *   Outcomes arrive as separate Over/Under entries with the player in
 *   `description` and the line in `point`; they are merged here into the
 *   two-sided rows the frontend expects (over_price/under_price on one row).
 *
 * FIELD MAPPING (props rows):
 *   market_key    <- The Odds API market key as returned (incl. _alternate)
 *   market_family <- the app's short key (player_pra, player_ra, ...) so the
 *                    frontend's family normalization sees one spelling
 *   is_main_line  <- market key does NOT end in _alternate
 *   age_seconds   <- now - market.last_update (event-odds responses carry
 *                    last_update at market level, not bookmaker level)
 *   last_update   <- market.last_update
 *   bookmaker     <- bookmaker key, with williamhill_us renamed to "caesars"
 *                    (title "Caesars") to match the frontend's book keys
 *   implied_probability <- computed from over_price, in percent, 1 decimal
 *   canonical_event_id  <- the event id (same value as event_id here)
 *   is_dfs_flat_payout  <- true for pick'em books (prizepicks, underdog,
 *                    sleeper, pick6) — the frontend keys off the bookmaker
 *                    key itself; the flag is kept for parity with ParlayAPI
 *
 * MARKET KEY MAP (app -> The Odds API): combos use the long form
 *   (player_pra -> player_points_rebounds_assists, player_ra ->
 *   player_rebounds_assists, player_pa -> player_points_assists,
 *   player_pr -> player_points_rebounds). EPL anytime scorer:
 *   player_goal_scorer_anytime_epl -> player_goal_scorer_anytime.
 *
 * ---- Coverage gaps vs ParlayAPI --------------------------------------------
 * - No public preview: without ODDS_API_KEY both endpoints return 503
 *   (ParlayAPI served a free 5-game preview with no key).
 * - Pick'em depth: us_dfs carries PrizePicks and Underdog; Sleeper and
 *   Pick6 coverage/keys on The Odds API are not confirmed, so the pick'em
 *   section may be thinner than ParlayAPI's 4-source version.
 * - Exchange/prediction keys pass through as returned (kalshi, polymarket,
 *   novig, prophetx in us_ex); any key spelling differences vs the
 *   frontend's label list need a live check once a key is available.
 * - Anytime TD / goal-scorer markets have no Over/Under pair upstream:
 *   their outcomes name the player directly, so they are mapped to
 *   over-only rows at line 0.5 (under_price null). They can never be
 *   two-sided, so the builder's fair-chance math ignores them, exactly as
 *   it ignored one-sided ParlayAPI rows.
 * - DFS prices come back as standard American prices; ParlayAPI's
 *   dfs_normalized / flat-payout normalization has no equivalent here.
 * - Props cost scales with slate size (per-event calls); a full NBA slate
 *   at 2 markets x 2 regions is up to ~4 credits x ~15 games per refresh,
 *   softened by the 120s cache. The $30 tier (20k credits/mo) will not
 *   stretch as far as ParlayAPI's flat 3-credit props pages did.
 */
"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { URL } = require("node:url");

const PORT = Number(process.env.PORT || 3000);
const API_KEY = (process.env.ODDS_API_KEY || "").trim();
const API_BASE = "https://api.the-odds-api.com/v4";
const PUBLIC_DIR = path.join(__dirname, "public");

// ---- Allowlists (validate everything the client asks for) ------------------
const SPORTS = new Set([
  "americanfootball_nfl",
  "basketball_nba",
  "icehockey_nhl",
  "soccer_epl",
]);

const PROP_MARKETS = new Set([
  // NBA
  "player_points", "player_rebounds", "player_assists", "player_threes",
  // Combo lines (app short keys + long-form aliases, both accepted)
  "player_pra", "player_ra", "player_pa", "player_pr",
  "player_points_rebounds_assists", "player_rebounds_assists",
  "player_points_assists", "player_points_rebounds",
  // NFL
  "player_anytime_td", "player_pass_yds", "player_rush_yds",
  "player_reception_yds", "player_receptions",
  // NHL
  "player_goals", "player_goal_scorer_anytime", "player_shots_on_goal",
  // EPL
  "player_goal_scorer_anytime_epl",
]);

// App market key -> The Odds API market key (only where they differ).
const MARKET_QUERY = {
  player_pra: "player_points_rebounds_assists",
  player_ra: "player_rebounds_assists",
  player_pa: "player_points_assists",
  player_pr: "player_points_rebounds",
  player_goal_scorer_anytime_epl: "player_goal_scorer_anytime",
};

// The Odds API market key -> the app's short family key (market_family).
const MARKET_FAMILY = {
  player_points: "player_points",
  player_rebounds: "player_rebounds",
  player_assists: "player_assists",
  player_threes: "player_threes",
  player_points_rebounds_assists: "player_pra",
  player_rebounds_assists: "player_ra",
  player_points_assists: "player_pa",
  player_points_rebounds: "player_pr",
};

// Markets that have an _alternate variant worth requesting alongside.
// (Anytime-TD / goal-scorer markets have no alternate version.)
const ALTERNATE_OK = new Set([
  "player_points", "player_rebounds", "player_assists", "player_threes",
  "player_points_rebounds_assists", "player_rebounds_assists",
  "player_points_assists", "player_points_rebounds",
  "player_pass_yds", "player_rush_yds", "player_reception_yds",
  "player_receptions", "player_goals", "player_shots_on_goal",
]);

// Plain-language market labels, matching the strings ParlayAPI returned.
const MARKET_LABEL = {
  player_points: "Points",
  player_rebounds: "Rebounds",
  player_assists: "Assists",
  player_threes: "Threes",
  player_points_rebounds_assists: "Pts + Rebs + Asts",
  player_rebounds_assists: "Rebs + Asts",
  player_points_assists: "Pts + Asts",
  player_points_rebounds: "Pts + Rebs",
  player_pass_yds: "Pass Yards",
  player_rush_yds: "Rush Yards",
  player_reception_yds: "Receiving Yards",
  player_receptions: "Receptions",
  player_anytime_td: "Anytime TD",
  player_goals: "Goals",
  player_goal_scorer_anytime: "Anytime Goal Scorer",
  player_shots_on_goal: "Shots on Goal",
};

// Bookmaker key normalization so frontend book keys stay identical to the
// ParlayAPI version (frontend PICKEM set + book labels rely on them).
const BOOK_KEY_MAP = { williamhill_us: "caesars" };
const BOOK_TITLE_MAP = { williamhill_us: "Caesars" };
const PICKEM_BOOKS = new Set(["prizepicks", "underdog", "sleeper", "pick6"]);

const GAME_REGIONS = "us,us2,us_dfs,us_ex";
const PROP_REGIONS = "us,us_dfs";

// ---- Tiny in-memory cache so many users share API credits ------------------
const cache = new Map(); // key -> { expiresAt, payload }
const ODDS_TTL_MS = 60_000;
const PROPS_TTL_MS = 120_000;

function cacheGet(key) {
  const hit = cache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.payload;
  cache.delete(key);
  return null;
}
function cacheSet(key, payload, ttlMs) {
  cache.set(key, { expiresAt: Date.now() + ttlMs, payload });
}

// ---- The Odds API fetch (key only ever in the x-api-key header) ------------
async function oddsApiGet(pathname) {
  const res = await fetch(`${API_BASE}${pathname}`, {
    headers: { Accept: "application/json", "x-api-key": API_KEY },
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text.slice(0, 500) };
  }
  return {
    status: res.status,
    data,
    requestsRemaining: res.headers.get("x-requests-remaining"),
    requestsUsed: res.headers.get("x-requests-used"),
    requestsLast: res.headers.get("x-requests-last"),
  };
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function noKey(res) {
  return sendJson(res, 503, {
    error: "The Odds API needs a key on the server.",
    hint: "Set ODDS_API_KEY in the environment and restart: ODDS_API_KEY=your-key node server.js",
  });
}

const bookKey = (k) => BOOK_KEY_MAP[k] || k;
const bookTitle = (b) => BOOK_TITLE_MAP[b.key] || b.title || bookKey(b.key);
const impliedPct = (p) =>
  p == null ? null : Math.round((p < 0 ? (-p) / (-p + 100) : 100 / (p + 100)) * 1000) / 10;
const ageSeconds = (iso) => {
  const t = Date.parse(iso || "");
  return Number.isNaN(t) ? null : Math.max(0, Math.floor((Date.now() - t) / 1000));
};

// ---- API handlers -----------------------------------------------------------
async function handleOdds(res, url) {
  const sport = url.searchParams.get("sport") || "basketball_nba";
  if (!SPORTS.has(sport)) {
    return sendJson(res, 400, { error: `Unknown sport: ${sport}` });
  }
  if (!API_KEY) return noKey(res);

  const cacheKey = `odds:${sport}`;
  const cached = cacheGet(cacheKey);
  if (cached) return sendJson(res, 200, { ...cached, meta: { ...cached.meta, cached: true } });

  // All games, moneylines + spreads + totals across every US region
  // (12 credits per uncached call: 3 markets x 4 regions).
  const pathname =
    `/sports/${sport}/odds?regions=${GAME_REGIONS}` +
    `&markets=h2h,spreads,totals&oddsFormat=american`;

  let upstream;
  try {
    upstream = await oddsApiGet(pathname);
  } catch (err) {
    return sendJson(res, 502, { error: "Could not reach The Odds API", detail: String(err.message || err) });
  }
  if (upstream.status !== 200) {
    return sendJson(res, 502, {
      error: "The Odds API request failed",
      upstreamStatus: upstream.status,
      detail: upstream.data,
    });
  }

  const rawGames = Array.isArray(upstream.data) ? upstream.data : [];
  // Normalize bookmaker keys (Caesars) so the frontend sees the same keys
  // it saw from ParlayAPI; everything else passes through as-is.
  const games = rawGames.map((g) => ({
    ...g,
    bookmakers: (g.bookmakers || []).map((b) => ({
      ...b,
      key: bookKey(b.key),
      title: bookTitle(b),
    })),
  }));

  const payload = {
    games,
    meta: {
      sport,
      source: "keyed",
      cached: false,
      fetchedAt: new Date().toISOString(),
      requestsRemaining: upstream.requestsRemaining,
      requestsLast: upstream.requestsLast,
    },
  };
  cacheSet(cacheKey, payload, ODDS_TTL_MS);
  return sendJson(res, 200, payload);
}

// Merge one event's bookmakers/markets/outcomes into two-sided prop rows.
function eventToPropRows(ev, requestedFamily) {
  const rows = [];
  const byKey = new Map(); // merge key -> row being built
  for (const book of ev.bookmakers || []) {
    const bk = bookKey(book.key);
    const bt = bookTitle(book);
    for (const market of book.markets || []) {
      const baseKey = market.key.replace(/_alternate$/, "");
      const family = MARKET_FAMILY[baseKey] || requestedFamily;
      const isMain = !/_alternate$/.test(market.key);
      const lastUpdate = market.last_update || book.last_update || null;
      for (const o of market.outcomes || []) {
        // Over/Under outcomes carry the player in `description`; anytime
        // markets name the player directly in `name` instead.
        const isSide = o.name === "Over" || o.name === "Under";
        const player = o.description || (isSide ? null : o.name);
        if (!player) continue;
        const line = o.point != null ? o.point : isSide ? null : 0.5;
        const mergeKey = [ev.id, bk, market.key, player, line].join("|");
        let row = byKey.get(mergeKey);
        if (!row) {
          row = {
            event_id: ev.id,
            canonical_event_id: ev.id,
            sport_key: ev.sport_key,
            game_date: (ev.commence_time || "").slice(0, 10),
            home_team: ev.home_team,
            away_team: ev.away_team,
            commence_time: ev.commence_time,
            commence_time_reported: Boolean(ev.commence_time),
            bookmaker: bk,
            bookmaker_title: bt,
            player,
            market_key: market.key,
            market_family: family,
            period: "FULL",
            market: MARKET_LABEL[baseKey] || baseKey,
            line,
            over_price: null,
            under_price: null,
            implied_probability: null,
            is_dfs_flat_payout: PICKEM_BOOKS.has(bk),
            dfs_normalized: false,
            last_update: lastUpdate,
            age_seconds: ageSeconds(lastUpdate),
            is_main_line: isMain,
          };
          byKey.set(mergeKey, row);
          rows.push(row);
        }
        if (o.name === "Under") row.under_price = o.price;
        else row.over_price = o.price; // "Over", or the player-named outcome
        row.implied_probability = impliedPct(row.over_price);
      }
    }
  }
  return rows;
}

async function handleProps(res, url) {
  const sport = url.searchParams.get("sport") || "basketball_nba";
  const market = url.searchParams.get("market") || "player_points";
  if (!SPORTS.has(sport)) {
    return sendJson(res, 400, { error: `Unknown sport: ${sport}` });
  }
  if (!PROP_MARKETS.has(market)) {
    return sendJson(res, 400, { error: `Unknown prop market: ${market}` });
  }
  if (!API_KEY) return noKey(res);

  const cacheKey = `props:${sport}:${market}`;
  const cached = cacheGet(cacheKey);
  if (cached) return sendJson(res, 200, { ...cached, meta: { ...cached.meta, cached: true } });

  const queryMarket = MARKET_QUERY[market] || market;
  const family = MARKET_FAMILY[queryMarket] || market;
  const marketsParam = ALTERNATE_OK.has(queryMarket)
    ? `${queryMarket},${queryMarket}_alternate`
    : queryMarket;

  // Step 1: event list (free endpoint, does not count against quota).
  let eventsUp;
  try {
    eventsUp = await oddsApiGet(`/sports/${sport}/events`);
  } catch (err) {
    return sendJson(res, 502, { error: "Could not reach The Odds API", detail: String(err.message || err) });
  }
  if (eventsUp.status !== 200) {
    return sendJson(res, 502, {
      error: "The Odds API request failed",
      upstreamStatus: eventsUp.status,
      detail: eventsUp.data,
    });
  }
  const events = Array.isArray(eventsUp.data) ? eventsUp.data : [];

  // Step 2: per-event odds for the requested market only (us + us_dfs).
  let requestsRemaining = eventsUp.requestsRemaining;
  let requestsLastTotal = 0;
  let eventsSkipped = 0;
  const perEvent = await Promise.all(events.map(async (ev) => {
    const pathname =
      `/sports/${sport}/events/${encodeURIComponent(ev.id)}/odds` +
      `?regions=${PROP_REGIONS}&markets=${encodeURIComponent(marketsParam)}&oddsFormat=american`;
    try {
      const up = await oddsApiGet(pathname);
      if (up.status !== 200 || !up.data || Array.isArray(up.data)) {
        eventsSkipped += 1;
        return [];
      }
      if (up.requestsRemaining != null) {
        const n = Number(up.requestsRemaining);
        if (!Number.isNaN(n) && (requestsRemaining == null || n < Number(requestsRemaining))) {
          requestsRemaining = up.requestsRemaining;
        }
      }
      requestsLastTotal += Number(up.requestsLast) || 0;
      // Prefer the event-odds response's own team/time fields; fall back
      // to the events-list entry.
      return eventToPropRows({ ...ev, ...up.data }, family);
    } catch {
      eventsSkipped += 1;
      return [];
    }
  }));

  const props = perEvent.flat().sort((a, b) =>
    String(a.commence_time || "").localeCompare(String(b.commence_time || "")) ||
    String(a.player).localeCompare(String(b.player)));

  const summary = {
    rows: props.length,
    players: new Set(props.map((r) => r.player).filter(Boolean)).size,
    books: [...new Set(props.map((r) => r.bookmaker).filter(Boolean))],
    twoSidedRows: props.filter((r) => r.over_price != null && r.under_price != null).length,
    marketKeysReturned: [...new Set(props.map((r) => r.market_key).filter(Boolean))],
  };
  const payload = {
    props,
    meta: {
      sport,
      market,
      source: "keyed",
      cached: false,
      fetchedAt: new Date().toISOString(),
      requestsRemaining,
      requestsLast: requestsLastTotal ? String(requestsLastTotal) : null,
      summary,
      eventsChecked: events.length,
      eventsSkipped,
      note: props.length === 0 ? "No props listed right now for this market." : undefined,
    },
  };
  cacheSet(cacheKey, payload, PROPS_TTL_MS);
  return sendJson(res, 200, payload);
}

// ---- Static files -----------------------------------------------------------
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

// The frontend normally lives in public/. If index.html was uploaded flat
// (repo root) instead, serve it from there so both layouts work.
const STATIC_DIR = fs.existsSync(path.join(PUBLIC_DIR, "index.html"))
  ? PUBLIC_DIR
  : __dirname;

function serveStatic(res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === "/") rel = "/index.html";
  const filePath = path.normalize(path.join(STATIC_DIR, rel));
  if (!filePath.startsWith(STATIC_DIR)) {
    res.writeHead(403); return res.end("Forbidden");
  }
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("Not found");
    }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(filePath)] || "application/octet-stream",
      "Cache-Control": "no-cache",
    });
    res.end(buf);
  });
}

// ---- Server -----------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  try {
    if (url.pathname === "/api/health") {
      return sendJson(res, 200, {
        ok: true,
        app: "blackslip.",
        provider: "the-odds-api",
        keyConfigured: Boolean(API_KEY),
        time: new Date().toISOString(),
      });
    }
    if (url.pathname === "/api/odds") return await handleOdds(res, url);
    if (url.pathname === "/api/props") return await handleProps(res, url);
    if (url.pathname.startsWith("/api/")) {
      return sendJson(res, 404, { error: "Unknown API endpoint" });
    }
    return serveStatic(res, url);
  } catch (err) {
    console.error(err);
    return sendJson(res, 500, { error: "Internal server error" });
  }
});

server.listen(PORT, () => {
  console.log(`blackslip. (The Odds API) running at http://localhost:${PORT}`);
  console.log(
    API_KEY
      ? "The Odds API key: configured (keyed odds + props)"
      : "The Odds API key: NOT set — odds and props will 503 (no preview on this provider). Set ODDS_API_KEY to enable."
  );
});
