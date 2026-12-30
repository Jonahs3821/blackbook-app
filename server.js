#!/usr/bin/env node
/*
 * blackbook. — v1 web app server (Node.js standard library only, no npm installs)
 *
 * Serves the static frontend in public/ and proxies ParlayAPI so the API key
 * stays server-side. The key is read from the PARLAY_API_KEY environment
 * variable and sent only in the X-API-Key header — never in code, never in a
 * URL, never to the browser.
 *
 * Run:  PARLAY_API_KEY=your-key node server.js     (key optional for preview)
 * Then open http://localhost:3000
 */
"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { URL } = require("node:url");

const PORT = Number(process.env.PORT || 3000);
const API_KEY = (process.env.PARLAY_API_KEY || "").trim();
const API_BASE = "https://parlay-api.com/v1";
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
  // Combo lines (ParlayAPI Supported Markets keys, verified 2026-12-30).
  // Keep the long-form PRA alias too, in case a book returns it that way.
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

const PROP_BOOKMAKERS =
  "prizepicks,underdog,sleeper,pick6,draftkings,fanduel,betmgm,betrivers,caesars";

// Verified live on 2026-12-30: in the /props endpoint, RA, PA and PR return
// zero rows under their short canonical keys and are fully live under these
// long-form keys. PRA works under its short key. Map before querying.
const MARKET_QUERY = {
  player_ra: "player_rebounds_assists",
  player_pa: "player_points_assists",
  player_pr: "player_points_rebounds",
};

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

// ---- ParlayAPI fetch (key only ever in the X-API-Key header) ---------------
async function parlayGet(pathname) {
  const headers = { Accept: "application/json" };
  if (API_KEY) headers["X-API-Key"] = API_KEY;
  const res = await fetch(`${API_BASE}${pathname}`, { headers });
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

// ---- API handlers -----------------------------------------------------------
async function handleOdds(res, url) {
  const sport = url.searchParams.get("sport") || "basketball_nba";
  if (!SPORTS.has(sport)) {
    return sendJson(res, 400, { error: `Unknown sport: ${sport}` });
  }
  const cacheKey = `odds:${sport}:${API_KEY ? "keyed" : "preview"}`;
  const cached = cacheGet(cacheKey);
  if (cached) return sendJson(res, 200, { ...cached, meta: { ...cached.meta, cached: true } });

  // Keyed: every game, moneylines + spreads + totals (3 credits).
  // No key: public preview, moneylines, up to 5 games/league (free).
  const pathname = API_KEY
    ? `/sports/${sport}/odds?regions=us&markets=h2h,spreads,totals&oddsFormat=american`
    : `/try/${sport}/odds`;

  let upstream;
  try {
    upstream = await parlayGet(pathname);
  } catch (err) {
    return sendJson(res, 502, { error: "Could not reach ParlayAPI", detail: String(err.message || err) });
  }
  if (upstream.status !== 200) {
    return sendJson(res, 502, {
      error: "ParlayAPI request failed",
      upstreamStatus: upstream.status,
      detail: upstream.data,
    });
  }

  // Preview wraps games in { events: [...] }; keyed returns a bare list.
  const games = Array.isArray(upstream.data)
    ? upstream.data
    : upstream.data.events || [];

  const payload = {
    games,
    meta: {
      sport,
      source: API_KEY ? "keyed" : "preview",
      cached: false,
      fetchedAt: new Date().toISOString(),
      requestsRemaining: upstream.requestsRemaining,
      requestsLast: upstream.requestsLast,
    },
  };
  cacheSet(cacheKey, payload, ODDS_TTL_MS);
  return sendJson(res, 200, payload);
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
  if (!API_KEY) {
    return sendJson(res, 503, {
      error: "Player props need a ParlayAPI key on the server.",
      hint: "Set PARLAY_API_KEY in the environment and restart: PARLAY_API_KEY=your-key node server.js",
    });
  }

  const cacheKey = `props:${sport}:${market}`;
  const cached = cacheGet(cacheKey);
  if (cached) return sendJson(res, 200, { ...cached, meta: { ...cached.meta, cached: true } });

  const queryMarket = MARKET_QUERY[market] || market;
  const pathname =
    `/sports/${sport}/props?markets=${encodeURIComponent(queryMarket)}` +
    `&bookmakers=${PROP_BOOKMAKERS}&limit=50`;

  let upstream;
  try {
    upstream = await parlayGet(pathname);
  } catch (err) {
    return sendJson(res, 502, { error: "Could not reach ParlayAPI", detail: String(err.message || err) });
  }
  if (upstream.status !== 200) {
    return sendJson(res, 502, {
      error: "ParlayAPI request failed",
      upstreamStatus: upstream.status,
      detail: upstream.data,
    });
  }

  const props = Array.isArray(upstream.data) ? upstream.data : upstream.data.props || [];
  // Verification summary so a keyed run answers depth questions at a glance:
  // how many rows/players/books came back and how many rows are two-sided.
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
      requestsRemaining: upstream.requestsRemaining,
      requestsLast: upstream.requestsLast,
      summary,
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
  console.log(`blackbook. running at http://localhost:${PORT}`);
  console.log(
    API_KEY
      ? "ParlayAPI key: configured (keyed odds + props)"
      : "ParlayAPI key: NOT set — preview moneylines only, props will 503. Set PARLAY_API_KEY to enable."
  );
});
