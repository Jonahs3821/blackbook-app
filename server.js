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
/*
 * ---- v2 additions (this file) -------------------------------------------
 * Subscriber accounts + Stripe paywall on top of the v1 board:
 *   - Email/password accounts, scrypt hashing, HMAC-signed session cookies
 *     (Node crypto only — no npm packages anywhere in this app).
 *   - Stripe via plain HTTPS calls to api.stripe.com (no stripe package):
 *     Checkout Sessions for the $19.99/mo price, Billing Portal, and a
 *     signature-verified webhook that keeps subStatus in sync.
 *   - Paywall: free/anonymous visitors get a taste (first 3 games, no
 *     props); subscribers get the full board. If the Stripe/session
 *     secrets are not set, the paywall is DISABLED and the board serves
 *     open exactly like v1 (with a boot warning), mirroring the keyless
 *     ODDS_API_KEY behavior.
 * New env vars: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, SESSION_SECRET,
 * DATA_DIR (optional). See V2_NOTES.md.
 *
 * ---- v3 additions (this file) -------------------------------------------
 * The user store moves from the JSON file to Postgres (via the `pg`
 * package — the app's only npm dependency) when DATABASE_URL is set:
 *   - On boot the users table is created if it does not exist.
 *   - All queries are parameterized; row columns map back to the exact
 *     v2 user-object field names, so every handler is unchanged in shape.
 *   - If DATABASE_URL is missing (or Postgres cannot be reached / the
 *     `pg` package is unavailable), the store falls back to the v2
 *     JSON-file store, so local runs and the current deploy keep working.
 * Store lookups are async in both backends, so sessionUser() and the
 * handlers that use it are async in v3. Endpoints, envelopes, status
 * codes and paywall behavior are otherwise identical to v2.
 * New env var: DATABASE_URL. See V3_NOTES.md.
 *
 * ---- v4 additions (this file) -------------------------------------------
 * Owner free-access bypass: if the OWNER_EMAILS env var lists an
 * account's email (comma-separated, case-insensitive), that logged-in
 * account is treated as subscribed everywhere subscription is checked —
 * no Stripe subscription is needed or created for the owner.
 *   - The decision is made on the server from the account's stored
 *     email only (via the signed session -> user lookup). It is NEVER
 *     taken from a client-supplied flag, header, or query param.
 *   - /api/access and /api/auth/me additionally report "owner": true
 *     for owner accounts (false / absent-equivalent for everyone else),
 *     so the frontend could badge the account later; no frontend
 *     change is required.
 *   - If OWNER_EMAILS is unset or empty, behavior is exactly v3.
 *   - Anonymous visitors and non-owner accounts are unaffected.
 * New env var: OWNER_EMAILS. See V4_NOTES.md.
 */
"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { URL } = require("node:url");
const crypto = require("node:crypto");
const https = require("node:https");

const PORT = Number(process.env.PORT || 3000);
const API_KEY = (process.env.ODDS_API_KEY || "").trim();
const API_BASE = process.env.ODDS_API_BASE || "https://api.the-odds-api.com/v4";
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
// ============================================================================
// v2: accounts, Stripe, paywall (stdlib crypto + https; `pg` only for the
// optional Postgres user store)
// ----------------------------------------------------------------------------
// USER STORE (v3): two backends behind one async interface
// (init / findByEmail / findById / findByCustomer / createUser /
// updateUser):
//   - Postgres, when DATABASE_URL is set: durable across redeploys and
//     restarts — this is the production store.
//   - JSON file at $DATA_DIR/users.json (default ./data/users.json) with
//     atomic writes (write temp file, then rename), used when
//     DATABASE_URL is missing or Postgres is unreachable at boot.
//     Render's filesystem is EPHEMERAL — the JSON fallback is wiped on
//     redeploys and restarts, so it remains a local-dev / safety
//     fallback only, never the production store.
// ============================================================================

const STRIPE_SECRET_KEY = (process.env.STRIPE_SECRET_KEY || "").trim();
const STRIPE_WEBHOOK_SECRET = (process.env.STRIPE_WEBHOOK_SECRET || "").trim();
const SESSION_SECRET = (process.env.SESSION_SECRET || "").trim();
const STRIPE_PRICE_ID = "price_1UsXRxGSCcS9XOBFvlSVNb09"; // blackslip subscription, $19.99/mo
const SITE_BASE = "https://blackslip.app";
const FREE_TASTE_GAMES = 3;
// The paywall is active only when the secrets it needs exist. Without them
// the server boots and serves the open board exactly like v1.
const PAYWALL_ENABLED = Boolean(STRIPE_SECRET_KEY && SESSION_SECRET);
// v4: owner free-access bypass. Comma-separated list of account emails
// that are always treated as subscribed. Parsed once at boot, trimmed
// and lowercased; account emails are stored lowercased at signup, and
// the comparison lowercases again, so matching is case-insensitive.
// Empty/unset -> empty set -> behavior is exactly v3.
const OWNER_EMAILS = new Set(
  (process.env.OWNER_EMAILS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const USERS_FILE = path.join(DATA_DIR, "users.json");
const DATABASE_URL = (process.env.DATABASE_URL || "").trim();

// ---- User store --------------------------------------------------------------
// User objects keep the v2 shape in both backends:
//   { id, email, pwHash, pwSalt, stripeCustomerId, stripeSubscriptionId,
//     subStatus, createdAt }   (createdAt is an ISO string)
let users = []; // JSON fallback only: the whole store, in memory
let pgPool = null;
let storeBackend = "json";

function loadUsers() {
  try {
    const parsed = JSON.parse(fs.readFileSync(USERS_FILE, "utf8"));
    users = Array.isArray(parsed) ? parsed : [];
  } catch {
    users = [];
  }
}
function saveUsers() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${USERS_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(users, null, 2));
  fs.renameSync(tmp, USERS_FILE); // atomic replace: a crash never half-writes
}

const USER_COLUMNS =
  'id, email, pw_hash AS "pwHash", pw_salt AS "pwSalt", ' +
  'stripe_customer_id AS "stripeCustomerId", ' +
  'stripe_subscription_id AS "stripeSubscriptionId", ' +
  'sub_status AS "subStatus", created_at AS "createdAt"';

function normalizePgUser(row) {
  if (!row) return null;
  return {
    ...row,
    // pg returns timestamptz as a Date; v2 stored an ISO string.
    createdAt:
      row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt,
  };
}

async function initUserStore() {
  if (DATABASE_URL) {
    try {
      const { Pool } = require("pg");
      // Render's external Postgres URLs need SSL; its internal URLs and
      // local Postgres do not. Enable lenient SSL for any non-local host.
      const isLocal = /@(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(DATABASE_URL);
      pgPool = new Pool({
        connectionString: DATABASE_URL,
        ssl: isLocal ? undefined : { rejectUnauthorized: false },
      });
      await pgPool.query(`
        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          email TEXT NOT NULL UNIQUE,
          pw_hash TEXT NOT NULL,
          pw_salt TEXT NOT NULL,
          stripe_customer_id TEXT,
          stripe_subscription_id TEXT,
          sub_status TEXT NOT NULL DEFAULT 'none',
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )`);
      await pgPool.query(
        "CREATE INDEX IF NOT EXISTS users_stripe_customer_id_idx ON users (stripe_customer_id)"
      );
      await pgPool.query(`
        CREATE TABLE IF NOT EXISTS record_entries (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          title TEXT NOT NULL,
          entry_date TEXT NOT NULL,
          combined_odds TEXT,
          note TEXT,
          post_url TEXT,
          ref_url TEXT,
          status TEXT NOT NULL DEFAULT 'pending',
          legs JSONB NOT NULL DEFAULT '[]',
          counted INTEGER NOT NULL DEFAULT 1,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )`);
      storeBackend = "postgres";
      console.log("User store: Postgres (DATABASE_URL set).");
      return;
    } catch (err) {
      console.error(
        `User store: Postgres unavailable (${err.message}) — falling back to the JSON file store.`
      );
      if (pgPool) {
        try { await pgPool.end(); } catch { /* already broken */ }
        pgPool = null;
      }
    }
  }
  loadUsers();
  storeBackend = "json";
  console.log(
    DATABASE_URL
      ? "User store: JSON file fallback."
      : "User store: JSON file (DATABASE_URL not set)."
  );
}

async function pgFindOne(whereClause, value) {
  const r = await pgPool.query(`SELECT ${USER_COLUMNS} FROM users WHERE ${whereClause}`, [value]);
  return normalizePgUser(r.rows[0]);
}

const findUserByEmail = async (email) =>
  pgPool ? pgFindOne("email = $1", email) : users.find((u) => u.email === email) || null;
const findUserById = async (id) =>
  pgPool ? pgFindOne("id = $1", id) : users.find((u) => u.id === id) || null;
const findUserByCustomer = async (cid) =>
  pgPool
    ? cid
      ? pgFindOne("stripe_customer_id = $1", cid)
      : null
    : users.find((u) => u.stripeCustomerId && u.stripeCustomerId === cid) || null;

async function createUser(user) {
  if (pgPool) {
    await pgPool.query(
      `INSERT INTO users (id, email, pw_hash, pw_salt, stripe_customer_id,
         stripe_subscription_id, sub_status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        user.id, user.email, user.pwHash, user.pwSalt,
        user.stripeCustomerId, user.stripeSubscriptionId,
        user.subStatus, user.createdAt,
      ]
    );
  } else {
    users.push(user);
    saveUsers();
  }
}

// Persist the mutable Stripe-link fields after checkout/webhook updates.
async function updateUser(user) {
  if (pgPool) {
    await pgPool.query(
      `UPDATE users SET stripe_customer_id = $2,
         stripe_subscription_id = $3, sub_status = $4 WHERE id = $1`,
      [user.id, user.stripeCustomerId, user.stripeSubscriptionId, user.subStatus]
    );
  } else {
    saveUsers(); // the in-memory object was already mutated in place
  }
}

// ---- Passwords (scrypt, per-user salt) ---------------------------------------
function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return { salt: salt.toString("hex"), hash: hash.toString("hex") };
}
function verifyPassword(password, user) {
  const candidate = crypto.scryptSync(password, Buffer.from(user.pwSalt, "hex"), 64);
  const stored = Buffer.from(user.pwHash, "hex");
  return candidate.length === stored.length && crypto.timingSafeEqual(candidate, stored);
}

// ---- Sessions: HMAC-signed cookie, httpOnly, 30 days --------------------------
const SESSION_COOKIE = "bs_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
function signSession(payloadObj) {
  const body = Buffer.from(JSON.stringify(payloadObj)).toString("base64url");
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(body).digest("base64url");
  return `${body}.${sig}`;
}
function readSession(req) {
  if (!SESSION_SECRET) return null;
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== SESSION_COOKIE) continue;
    const value = part.slice(eq + 1).trim();
    const dot = value.lastIndexOf(".");
    if (dot < 1) return null;
    const body = value.slice(0, dot);
    const sig = value.slice(dot + 1);
    const expected = crypto.createHmac("sha256", SESSION_SECRET).update(body).digest("base64url");
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
      const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
      if (!payload.uid || !payload.exp || payload.exp < Date.now()) return null;
      return payload;
    } catch {
      return null;
    }
  }
  return null;
}
async function sessionUser(req) {
  const s = readSession(req);
  return s ? findUserById(s.uid) : null;
}
// ---- Public record store (v6) ------------------------------------------------
// Same dual-backend pattern as users: Postgres when available, else a JSON
// file at $DATA_DIR/record.json. Entries are created/graded only by owner
// accounts (see handlers below); reads are public.
const RECORD_FILE = path.join(DATA_DIR, "record.json");
let recordEntries = []; // JSON fallback only

function loadRecord() {
  try {
    const parsed = JSON.parse(fs.readFileSync(RECORD_FILE, "utf8"));
    recordEntries = Array.isArray(parsed) ? parsed : [];
  } catch {
    recordEntries = [];
  }
}
function saveRecord() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = RECORD_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(recordEntries, null, 2));
  fs.renameSync(tmp, RECORD_FILE);
}

const RECORD_SEED = [
  {
    id: "slip-day2-2026-12-31", kind: "slip", counted: 1,
    title: "Day 2 \u2014 the model's 3-leg",
    entry_date: "Dec 31, 2026", combined_odds: "+642",
    note: "Combined +642 \u2014 $10 pays $74.18. Posted before tip-off. Grade lands here tonight, win or lose.",
    post_url: "https://x.com/blackslipapp/status/2138683650434883946", ref_url: null,
    status: "pending",
    legs: [
      { label: "Quentin Grimes \u2014 Over 11.5 Points (BetRivers +100)", result: "tonight" },
      { label: "Moussa Diabate \u2014 Under 20.5 PRA (FanDuel \u2212108)", result: "today" },
      { label: "Bennett Stirtz \u2014 Over 12.5 PRA (BetRivers \u2212108)", result: "tonight" }
    ]
  },
  {
    id: "slip-day1-2026-12-30", kind: "slip", counted: 0,
    title: "Day 1 \u2014 the builder's first slip",
    entry_date: "Dec 30, 2026", combined_odds: null,
    note: "Built by the parlay builder and placed on PrizePicks by our founder the day the site launched (Pistons 115, Pelicans 97) \u2014 before the public tracker started, so it's listed for completeness, not counted in the tracker record.",
    post_url: null, ref_url: null,
    status: "hit",
    legs: [
      { label: "Ausar Thompson \u2014 Under 25.5 PRA", result: "finished 21 \u2713" },
      { label: "Daniss Jenkins \u2014 Over 23.5 PRA", result: "finished 26 \u2713" },
      { label: "Derik Queen \u2014 Over 17.5 PRA", result: "finished 31 \u2713" }
    ]
  },
  {
    id: "check-1-2026-12-31", kind: "check", counted: 1,
    title: "Check #1 \u2014 Action Network's \u201c+21.7% edge\u201d",
    entry_date: "Dec 31, 2026", combined_odds: null,
    note: "They called it their top PRO edge at +21.7%. Our model, using every book's actual market price, grades it ~50% \u2014 a coin flip; best price \u2212102 at FanDuel. The result gets graded here either way.",
    post_url: "https://x.com/blackslipapp/status/2138699966872998214",
    ref_url: "https://x.com/ActionNetworkHQ/status/2138696048097067483",
    status: "pending",
    legs: [
      { label: "Dejounte Murray \u2014 Over 11.5 Points", result: "tonight, 9pm ET" }
    ]
  }
];

async function seedRecordIfEmpty() {
  try {
    if (pgPool) {
      const r = await pgPool.query("SELECT COUNT(*)::int AS n FROM record_entries");
      if (r.rows[0].n > 0) return;
      for (const e of RECORD_SEED) {
        await pgPool.query(
          `INSERT INTO record_entries (id, kind, title, entry_date, combined_odds, note, post_url, ref_url, status, legs, counted)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (id) DO NOTHING`,
          [e.id, e.kind, e.title, e.entry_date, e.combined_odds, e.note, e.post_url, e.ref_url, e.status, JSON.stringify(e.legs), e.counted]
        );
      }
      console.log("Record store: seeded", RECORD_SEED.length, "entries.");
    } else {
      loadRecord();
      if (recordEntries.length > 0) return;
      recordEntries = RECORD_SEED.slice();
      saveRecord();
      console.log("Record store: seeded", RECORD_SEED.length, "entries (JSON).");
    }
  } catch (err) {
    console.error("Record seed failed:", err.message);
  }
}

async function listRecordEntries() {
  if (pgPool) {
    const r = await pgPool.query(
      "SELECT id, kind, title, entry_date, combined_odds, note, post_url, ref_url, status, legs, counted FROM record_entries ORDER BY created_at DESC"
    );
    return r.rows.map((row) => ({ ...row, legs: Array.isArray(row.legs) ? row.legs : JSON.parse(row.legs || "[]") }));
  }
  loadRecord();
  return recordEntries.slice().reverse();
}

async function addRecordEntry(e) {
  if (pgPool) {
    await pgPool.query(
      `INSERT INTO record_entries (id, kind, title, entry_date, combined_odds, note, post_url, ref_url, status, legs, counted)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [e.id, e.kind, e.title, e.entry_date, e.combined_odds, e.note, e.post_url, e.ref_url, e.status, JSON.stringify(e.legs), e.counted]
    );
  } else {
    loadRecord();
    recordEntries.push(e);
    saveRecord();
  }
}

async function gradeRecordEntry(id, status, legs) {
  if (pgPool) {
    const r = await pgPool.query(
      "UPDATE record_entries SET status = $2, legs = $3 WHERE id = $1",
      [id, status, JSON.stringify(legs)]
    );
    return r.rowCount > 0;
  }
  loadRecord();
  const e = recordEntries.find((x) => x.id === id);
  if (!e) return false;
  e.status = status;
  if (Array.isArray(legs)) e.legs = legs;
  saveRecord();
  return true;
}

function recordStats(entries) {
  const slips = entries.filter((e) => e.kind === "slip" && e.counted);
  const checks = entries.filter((e) => e.kind === "check");
  const tally = (arr) => ({
    total: arr.length,
    hit: arr.filter((e) => e.status === "hit").length,
    miss: arr.filter((e) => e.status === "miss").length,
    pending: arr.filter((e) => e.status === "pending").length,
  });
  return { slips: tally(slips), checks: tally(checks), deletedOrEdited: 0 };
}

async function handleRecordGet(req, res) {
  const entries = await listRecordEntries();
  return sendJson(res, 200, { entries, stats: recordStats(entries) });
}

async function handleRecordAdd(req, res) {
  const user = await sessionUser(req);
  if (!isOwnerUser(user)) return sendJson(res, 403, { error: "owner_required" });
  const body = await readJsonBody(req);
  if (!body) return sendJson(res, 400, { error: "invalid_json" });
  const kind = body.kind === "check" ? "check" : "slip";
  const title = String(body.title || "").trim();
  if (!title) return sendJson(res, 400, { error: "title_required" });
  const e = {
    id: String(body.id || `entry-${Date.now()}`),
    kind,
    title,
    entry_date: String(body.entry_date || ""),
    combined_odds: body.combined_odds ? String(body.combined_odds) : null,
    note: body.note ? String(body.note) : null,
    post_url: body.post_url ? String(body.post_url) : null,
    ref_url: body.ref_url ? String(body.ref_url) : null,
    status: ["pending", "hit", "miss"].includes(body.status) ? body.status : "pending",
    legs: Array.isArray(body.legs) ? body.legs : [],
    counted: body.counted === 0 ? 0 : 1,
  };
  await addRecordEntry(e);
  return sendJson(res, 200, { ok: true, id: e.id });
}

async function handleRecordGrade(req, res) {
  const user = await sessionUser(req);
  if (!isOwnerUser(user)) return sendJson(res, 403, { error: "owner_required" });
  const body = await readJsonBody(req);
  if (!body) return sendJson(res, 400, { error: "invalid_json" });
  const status = ["pending", "hit", "miss"].includes(body.status) ? body.status : null;
  if (!body.id || !status) return sendJson(res, 400, { error: "id_and_status_required" });
  const ok = await gradeRecordEntry(String(body.id), status, Array.isArray(body.legs) ? body.legs : null);
  if (!ok) return sendJson(res, 404, { error: "not_found" });
  return sendJson(res, 200, { ok: true });
}

function isOwnerUser(user) {
  // v4: decided ONLY from the account's stored email (reached via the
  // signed session cookie -> user record). Never from anything the
  // client sends in a request body, header, or query string.
  return Boolean(
    user && user.email && OWNER_EMAILS.has(String(user.email).trim().toLowerCase())
  );
}
function isSubscribedUser(user) {
  // v4: owner accounts are treated as subscribed everywhere this is
  // checked (access/me, odds slicing, props gate) — no Stripe
  // subscription is needed or created for them.
  if (isOwnerUser(user)) return true;
  // past_due and canceled do NOT unlock the board; the webhook keeps
  // subStatus synced with Stripe's own status string.
  return Boolean(user && (user.subStatus === "active" || user.subStatus === "trialing"));
}
function setSessionCookie(req, res, value, maxAgeSec) {
  const secure = String(req.headers["x-forwarded-proto"] || "").includes("https") ? "; Secure" : "";
  res.setHeader(
    "Set-Cookie",
    `${SESSION_COOKIE}=${value}; HttpOnly; Path=/; Max-Age=${maxAgeSec}; SameSite=Lax${secure}`
  );
}
function startSession(req, res, userId) {
  setSessionCookie(req, res, signSession({ uid: userId, exp: Date.now() + SESSION_TTL_MS }),
    Math.floor(SESSION_TTL_MS / 1000));
}

// ---- Request body helpers ------------------------------------------------------
function readBody(req, limit = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body_too_large"));
        req.destroy();
      } else {
        chunks.push(c);
      }
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
async function readJsonBody(req) {
  const buf = await readBody(req);
  try {
    return JSON.parse(buf.toString("utf8") || "{}");
  } catch {
    return null;
  }
}

// ---- Stripe API over plain HTTPS (form-encoded, Basic auth) -------------------
function flattenForm(obj, prefix, out) {
  out = out || {};
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) {
      v.forEach((item, i) => {
        if (item && typeof item === "object") flattenForm(item, `${key}[${i}]`, out);
        else out[`${key}[${i}]`] = String(item);
      });
    } else if (v && typeof v === "object") {
      flattenForm(v, key, out);
    } else if (v !== undefined && v !== null) {
      out[key] = String(v);
    }
  }
  return out;
}
function stripeRequest(method, pathname, params) {
  return new Promise((resolve, reject) => {
    const body = new URLSearchParams(flattenForm(params || {})).toString();
    const req = https.request(
      {
        hostname: "api.stripe.com",
        path: pathname,
        method,
        headers: {
          Authorization: "Basic " + Buffer.from(`${STRIPE_SECRET_KEY}:`).toString("base64"),
          "Content-Type": "application/x-www-form-urlencoded",
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (resp) => {
        const chunks = [];
        resp.on("data", (c) => chunks.push(c));
        resp.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data;
          try {
            data = JSON.parse(text);
          } catch {
            data = { raw: text.slice(0, 500) };
          }
          resolve({ status: resp.statusCode, data });
        });
      }
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}
function stripeError(res, r) {
  const detail =
    (r.data && r.data.error && r.data.error.message) || `Stripe HTTP ${r.status}`;
  return sendJson(res, 502, { error: "stripe_error", detail });
}

// ---- Auth handlers ---------------------------------------------------------------
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function handleSignup(req, res) {
  if (!PAYWALL_ENABLED) return sendJson(res, 503, { error: "accounts_not_configured" });
  const body = await readJsonBody(req);
  if (!body) return sendJson(res, 400, { error: "invalid_json" });
  const email = String(body.email || "").trim().toLowerCase();
  const password = String(body.password || "");
  if (!EMAIL_RE.test(email)) return sendJson(res, 400, { error: "invalid_email" });
  if (password.length < 8) return sendJson(res, 400, { error: "password_too_short" });
  if (await findUserByEmail(email)) return sendJson(res, 409, { error: "email_in_use" });
  const { salt, hash } = hashPassword(password);
  const user = {
    id: crypto.randomUUID(),
    email,
    pwHash: hash,
    pwSalt: salt,
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    subStatus: "none",
    createdAt: new Date().toISOString(),
  };
  await createUser(user);
  startSession(req, res, user.id);
  // v4: an owner-email signup is subscribed from the first response.
  return sendJson(res, 200, { ok: true, subscribed: isSubscribedUser(user) });
}

async function handleLogin(req, res) {
  if (!PAYWALL_ENABLED) return sendJson(res, 503, { error: "accounts_not_configured" });
  const body = await readJsonBody(req);
  if (!body) return sendJson(res, 400, { error: "invalid_json" });
  const email = String(body.email || "").trim().toLowerCase();
  const user = await findUserByEmail(email);
  if (!user || !verifyPassword(String(body.password || ""), user)) {
    return sendJson(res, 401, { error: "invalid_credentials" });
  }
  startSession(req, res, user.id);
  return sendJson(res, 200, { ok: true, subscribed: isSubscribedUser(user) });
}

function handleLogout(req, res) {
  setSessionCookie(req, res, "", 0);
  return sendJson(res, 200, { ok: true });
}

async function handleMe(req, res) {
  const user = await sessionUser(req);
  return sendJson(res, 200, {
    loggedIn: Boolean(user),
    email: user ? user.email : null,
    subscribed: isSubscribedUser(user),
    // v4: true only for a logged-in owner account (server-side email
    // match); false for everyone else, including anonymous visitors.
    owner: isOwnerUser(user),
    paywallEnabled: PAYWALL_ENABLED,
  });
}

async function handleAccess(req, res) {
  const user = await sessionUser(req);
  return sendJson(res, 200, {
    loggedIn: Boolean(user),
    // With the paywall disabled there is nothing to unlock: report
    // subscribed=true so the frontend never gates the open board.
    subscribed: PAYWALL_ENABLED ? isSubscribedUser(user) : true,
    // v4: see handleMe.
    owner: isOwnerUser(user),
    paywallEnabled: PAYWALL_ENABLED,
  });
}

// ---- Checkout + Billing Portal -----------------------------------------------------
async function handleCheckout(req, res) {
  if (!PAYWALL_ENABLED) return sendJson(res, 503, { error: "accounts_not_configured" });
  const user = await sessionUser(req);
  if (!user) return sendJson(res, 401, { error: "login_required" });
  const params = {
    mode: "subscription",
    success_url: `${SITE_BASE}/?checkout=success`,
    cancel_url: `${SITE_BASE}/?checkout=cancelled`,
    line_items: [{ price: STRIPE_PRICE_ID, quantity: 1 }],
    metadata: { blackslip_user_id: user.id },
  };
  if (user.stripeCustomerId) params.customer = user.stripeCustomerId;
  else params.customer_email = user.email;
  let r;
  try {
    r = await stripeRequest("POST", "/v1/checkout/sessions", params);
  } catch (err) {
    return sendJson(res, 502, { error: "stripe_unreachable", detail: String(err.message || err) });
  }
  if (r.status !== 200 || !r.data || !r.data.url) return stripeError(res, r);
  // When an existing customer was passed, Stripe echoes it back; when the
  // customer is created at payment time it arrives via the webhook instead.
  if (r.data.customer && user.stripeCustomerId !== r.data.customer) {
    user.stripeCustomerId = r.data.customer;
    await updateUser(user);
  }
  return sendJson(res, 200, { url: r.data.url });
}

async function handlePortal(req, res) {
  if (!PAYWALL_ENABLED) return sendJson(res, 503, { error: "accounts_not_configured" });
  const user = await sessionUser(req);
  if (!user) return sendJson(res, 401, { error: "login_required" });
  if (!user.stripeCustomerId) return sendJson(res, 400, { error: "no_billing_account" });
  let r;
  try {
    r = await stripeRequest("POST", "/v1/billing_portal/sessions", {
      customer: user.stripeCustomerId,
      return_url: `${SITE_BASE}/`,
    });
  } catch (err) {
    return sendJson(res, 502, { error: "stripe_unreachable", detail: String(err.message || err) });
  }
  if (r.status !== 200 || !r.data || !r.data.url) return stripeError(res, r);
  return sendJson(res, 200, { url: r.data.url });
}

// ---- Stripe webhook (raw body, HMAC-verified) ---------------------------------------
function verifyStripeSignature(rawBody, sigHeader) {
  if (!sigHeader) return false;
  let t = null;
  const v1s = [];
  for (const piece of String(sigHeader).split(",")) {
    const idx = piece.indexOf("=");
    if (idx < 0) continue;
    const k = piece.slice(0, idx).trim();
    const v = piece.slice(idx + 1).trim();
    if (k === "t") t = v;
    else if (k === "v1") v1s.push(v);
  }
  if (!t || v1s.length === 0) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false; // 5-min tolerance
  const expected = crypto
    .createHmac("sha256", STRIPE_WEBHOOK_SECRET)
    .update(`${t}.`)
    .update(rawBody)
    .digest("hex");
  return v1s.some((v) => {
    const a = Buffer.from(v);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  });
}

async function handleWebhook(req, res) {
  if (!STRIPE_WEBHOOK_SECRET) return sendJson(res, 503, { error: "webhook_not_configured" });
  const raw = await readBody(req, 1024 * 1024);
  if (!verifyStripeSignature(raw, req.headers["stripe-signature"])) {
    return sendJson(res, 400, { error: "invalid_signature" });
  }
  let event;
  try {
    event = JSON.parse(raw.toString("utf8"));
  } catch {
    return sendJson(res, 400, { error: "invalid_payload" });
  }
  const obj = (event.data && event.data.object) || {};
  const customerId = typeof obj.customer === "string" ? obj.customer : obj.customer && obj.customer.id;
  let user = customerId ? await findUserByCustomer(customerId) : null;
  switch (event.type) {
    case "checkout.session.completed": {
      if (!user) {
        const email =
          (obj.customer_details && obj.customer_details.email) || obj.customer_email || null;
        if (email) user = await findUserByEmail(String(email).toLowerCase());
      }
      if (user) {
        if (customerId) user.stripeCustomerId = customerId;
        if (obj.subscription) {
          user.stripeSubscriptionId =
            typeof obj.subscription === "string" ? obj.subscription : obj.subscription.id;
        }
        // Payment completed; customer.subscription.updated will correct
        // this if Stripe reports a different status right after.
        user.subStatus = "active";
      }
      break;
    }
    case "customer.subscription.updated":
      if (user) {
        user.stripeSubscriptionId = obj.id || user.stripeSubscriptionId;
        if (obj.status) user.subStatus = obj.status;
      }
      break;
    case "customer.subscription.deleted":
      if (user) {
        user.stripeSubscriptionId = obj.id || user.stripeSubscriptionId;
        user.subStatus = "canceled";
      }
      break;
    case "invoice.payment_failed":
      if (user) user.subStatus = "past_due";
      break;
    default:
      break; // other events: acknowledged, no state change
  }
  if (user) await updateUser(user);
  return sendJson(res, 200, { received: true });
}

// ---- Paywall gate for /api/odds -------------------------------------------------------
// The full payload is fetched and cached once; the free taste is sliced at
// response time so subscribers and free visitors share the same cache.
async function gateOddsPayload(req, payload) {
  if (!PAYWALL_ENABLED || isSubscribedUser(await sessionUser(req))) return payload;
  return {
    ...payload,
    games: (payload.games || []).slice(0, FREE_TASTE_GAMES),
    meta: { ...payload.meta, paywallLimited: true },
  };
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
async function handleOdds(req, res, url) {
  const sport = url.searchParams.get("sport") || "basketball_nba";
  if (!SPORTS.has(sport)) {
    return sendJson(res, 400, { error: `Unknown sport: ${sport}` });
  }
  if (!API_KEY) return noKey(res);

  const cacheKey = `odds:${sport}`;
  const cached = cacheGet(cacheKey);
  if (cached) return sendJson(res, 200, await gateOddsPayload(req, { ...cached, meta: { ...cached.meta, cached: true } }));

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
  return sendJson(res, 200, await gateOddsPayload(req, payload));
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

async function handleProps(req, res, url) {
  const sport = url.searchParams.get("sport") || "basketball_nba";
  const market = url.searchParams.get("market") || "player_points";
  if (!SPORTS.has(sport)) {
    return sendJson(res, 400, { error: `Unknown sport: ${sport}` });
  }
  if (!PROP_MARKETS.has(market)) {
    return sendJson(res, 400, { error: `Unknown prop market: ${market}` });
  }
  if (!API_KEY) return noKey(res);
  // Paywall: props are subscribers-only (no free taste). Checked before
  // any upstream call so a gated request never spends API credits.
  if (PAYWALL_ENABLED && !isSubscribedUser(await sessionUser(req))) {
    return sendJson(res, 403, { error: "subscription_required" });
  }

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
  ".webp": "image/webp",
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
        paywallEnabled: PAYWALL_ENABLED,
        time: new Date().toISOString(),
      });
    }
    if (url.pathname === "/api/odds") return await handleOdds(req, res, url);
    if (url.pathname === "/api/props") return await handleProps(req, res, url);
    if (url.pathname === "/api/auth/signup" && req.method === "POST") return await handleSignup(req, res);
    if (url.pathname === "/api/auth/login" && req.method === "POST") return await handleLogin(req, res);
    if (url.pathname === "/api/auth/logout" && req.method === "POST") return handleLogout(req, res);
    if (url.pathname === "/api/auth/me") return await handleMe(req, res);
    if (url.pathname === "/api/access") return await handleAccess(req, res);
    if (url.pathname === "/api/checkout" && req.method === "POST") return await handleCheckout(req, res);
    if (url.pathname === "/api/portal" && req.method === "POST") return await handlePortal(req, res);
    if (url.pathname === "/api/stripe/webhook" && req.method === "POST") return await handleWebhook(req, res);
    if (url.pathname === "/api/record" && req.method === "GET") return await handleRecordGet(req, res);
    if (url.pathname === "/api/record" && req.method === "POST") return await handleRecordAdd(req, res);
    if (url.pathname === "/api/record/grade" && req.method === "POST") return await handleRecordGrade(req, res);
    if (url.pathname.startsWith("/api/")) {
      return sendJson(res, 404, { error: "Unknown API endpoint" });
    }
    return serveStatic(res, url);
  } catch (err) {
    console.error(err);
    return sendJson(res, 500, { error: "Internal server error" });
  }
});

initUserStore().then(() => seedRecordIfEmpty()).then(() => server.listen(PORT, () => {
  console.log(`blackslip. (The Odds API) running at http://localhost:${PORT}`);
  console.log(
    API_KEY
      ? "The Odds API key: configured (keyed odds + props)"
      : "The Odds API key: NOT set — odds and props will 503 (no preview on this provider). Set ODDS_API_KEY to enable."
  );
  console.log(
    PAYWALL_ENABLED
      ? "Paywall: ENABLED — accounts, checkout and subscription gating are live."
      : "Paywall: DISABLED — board serves open like v1. Set STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET and SESSION_SECRET to enable."
  );
  if (PAYWALL_ENABLED && !STRIPE_WEBHOOK_SECRET) {
    console.log("WARNING: STRIPE_WEBHOOK_SECRET is not set — webhook sync is off, so subscription status changes will not arrive.");
  }
  console.log(
    OWNER_EMAILS.size
      ? `Owner bypass: ENABLED for ${OWNER_EMAILS.size} email(s) in OWNER_EMAILS — those accounts are treated as subscribed with no Stripe subscription.`
      : "Owner bypass: off (OWNER_EMAILS not set)."
  );
  console.log(`User store backend: ${storeBackend}`);
}));
