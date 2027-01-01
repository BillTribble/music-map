/**
 * Cloudflare Worker + D1 Backend for Bill Tribble Music Map
 * - Logs Star, Unstar, Track Download (MP3 / FLAC / Audio), Qualified Play (manual vs autoplay + listened_sec),
 *   and Track Request events in D1
 * - Sends instant email notifications strictly on Track Star, Track Download, & Track Request (NEVER on Plays)
 *   with per-session & per-IP anti-spam deduplication
 * - Serves cached weighted Popularity Score (/api/popular) and aggregate Hot List (/api/hotlist)
 */

import { handleSanghaBugRequest } from "./sanghaBug.js";
import {
  flushFailedSiteContactMessages,
  handleDeliveryHealthCheck,
  handleSiteContactRequest,
} from "./siteContact.js";
import { handleAudioRangeStream, handleAwakeAudioRangeStream } from "./audioReleaseProxy.js";

const VALID_EVENT_TYPES = new Set(["star", "unstar", "download", "request", "play", "play_end"]);
const VALID_PLAY_SOURCES = new Set(["manual", "autoplay"]);
const VALID_RANGES = new Set(["today", "7d", "30d", "90d", "all"]);
const TRACK_ID_RE = /^[a-zA-Z0-9_.:-]{1,120}$/;
const SESSION_HASH_RE = /^[a-f0-9]{12,64}$/i;
const VISITOR_SEED_RE = /^[a-zA-Z0-9_.:-]{16,128}$/;
const PLAY_ID_RE = /^[a-zA-Z0-9_-]{6,64}$/;
const VISIT_ID_RE = /^[a-zA-Z0-9_.:-]{12,80}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BOT_UA_RE =
  /HeadlessChrome|PhantomJS|Playwright|Puppeteer|Selenium|Googlebot|bingbot|Baiduspider|YandexBot|DuckDuckBot|Slurp|AhrefsBot|SemrushBot|MJ12bot|DotBot|PetalBot|Bytespider|facebookexternalhit|Facebot|Twitterbot|LinkedInBot|Slackbot|Discordbot|WhatsApp|TelegramBot|Applebot|ia_archiver|curl\/|Wget\/|python-requests|python-urllib|Go-http-client|UptimeRobot/i;

const STAR_EMAIL_COOLDOWN_SEC = 12 * 3600;     // 12h per (session_hash, track_id) prevents ★/☆ toggle spam
const DOWNLOAD_EMAIL_COOLDOWN_SEC = 10 * 60;   // 10m per (session_hash, track_id, format) prevents double-click dupes
const REQUEST_EMAIL_COOLDOWN_SEC = 300;        // 5m per (session_hash, track_id, requester_email) prevents accidental double-submit
const IP_EMAIL_HOURLY_CAP = 15;                // Max 15 notification emails/hr per hashed IP
const IP_EVENTS_PER_MIN_CAP = 90;              // Max 90 event writes/min per hashed IP
const IP_DWELL_NEW_VISITS_PER_MIN_CAP = 90;    // Max 90 new dwell visits/min per hashed IP
const POPULAR_CACHE_TTL_MS = 15 * 1000;        // 15s edge/isolate cache for /api/popular (cleared on write)
const DWELL_CACHE_TTL_MS = 10 * 1000;          // 10s isolate cache for /api/dwell (cleared on write)

let schemaInitialized = false;
const initializedDbs = new WeakSet();
const devOutbox = [];
const popularCache = new Map();
const dwellCache = new Map();

function escHtml(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function stripCrLf(val, maxLen = 200) {
  return String(val ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .slice(0, maxLen);
}

async function sha256Hex(input, hexLen = 24) {
  const bytes = new TextEncoder().encode(String(input));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const arr = Array.from(new Uint8Array(digest));
  return arr.map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, hexLen);
}

function fnv1aHex(str, seedInit) {
  let h = seedInit >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function fallbackHash24(input) {
  return (
    fnv1aHex(input, 0x811c9dc5) +
    fnv1aHex("a:" + input, 0x9e3779b9) +
    fnv1aHex("b:" + input, 0x85ebca6b)
  ).slice(0, 24);
}

function parseAllowedOrigins(env) {
  const raw = String(
    env.ALLOWED_ORIGINS ||
      "https://billtribble.github.io,https://billtribble.com,https://www.billtribble.com,https://awake-in.com,https://www.awake-in.com"
  );
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

function isOriginAllowed(origin, env) {
  if (!origin) return true;
  const allowed = parseAllowedOrigins(env);
  if (allowed.has(origin)) return true;
  if (env.ALLOW_LOCALHOST_ORIGIN === "1" || env.DEV_OUTBOX_ENABLED === "1") {
    if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) {
      return true;
    }
  }
  return false;
}

function buildCorsHeaders(origin, env) {
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (origin && isOriginAllowed(origin, env)) {
    headers["Access-Control-Allow-Origin"] = origin;
  } else {
    headers["Access-Control-Allow-Origin"] = "https://lab.btribble.com";
  }
  return headers;
}

function jsonResponse(body, status = 200, corsHeaders = {}, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders,
      ...extraHeaders,
    },
  });
}

async function ensureSanghaWaitlistSchema(db) {
  if (!db) return;
  const row = await db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sangha_waitlist'`)
    .first();
  const sanghaDdl = String((row && row.sql) || "");
  if (!sanghaDdl) return;

  const needsUpdatedAt = !/\bupdated_at\b/i.test(sanghaDdl);
  const needsNotifiedAt = !/\bnotified_at\b/i.test(sanghaDdl);
  const stmts = [];
  if (needsUpdatedAt) {
    stmts.push(db.prepare(`ALTER TABLE sangha_waitlist ADD COLUMN updated_at TEXT`));
  }
  if (needsNotifiedAt) {
    stmts.push(db.prepare(`ALTER TABLE sangha_waitlist ADD COLUMN notified_at TEXT`));
  }
  if (needsUpdatedAt) {
    stmts.push(
      db.prepare(
        `UPDATE sangha_waitlist SET updated_at = created_at WHERE updated_at IS NULL OR updated_at = ''`
      )
    );
  }
  if (needsNotifiedAt) {
    // Backfill pre-existing rows on first migration so historical signups never re-send alerts
    stmts.push(
      db.prepare(`UPDATE sangha_waitlist SET notified_at = created_at WHERE notified_at IS NULL`)
    );
  }
  if (stmts.length) {
    await db.batch(stmts);
  }

  await db
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_sangha_waitlist_pending_notify ON sangha_waitlist(notified_at, created_at)`
    )
    .run();
}

async function ensureGigsListSchema(db) {
  if (!db) return;
  const row = await db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'gigs_list'`)
    .first();
  const ddl = String((row && row.sql) || "");
  if (!ddl) return;

  const needsTopics = !/\btopics\b/i.test(ddl);
  const needsNotifiedAt = !/\bnotified_at\b/i.test(ddl);
  const stmts = [];
  if (needsTopics) {
    stmts.push(db.prepare(`ALTER TABLE gigs_list ADD COLUMN topics TEXT NOT NULL DEFAULT 'gigs'`));
  }
  if (needsNotifiedAt) {
    stmts.push(db.prepare(`ALTER TABLE gigs_list ADD COLUMN notified_at TEXT`));
    stmts.push(db.prepare(`UPDATE gigs_list SET notified_at = created_at WHERE notified_at IS NULL`));
  }
  if (stmts.length) {
    await db.batch(stmts);
  }
}

async function ensureSchema(db) {
  if (!db) return;
  const isNativeD1 = Boolean(db.constructor && db.constructor.name === "D1Database");
  if ((isNativeD1 && schemaInitialized) || initializedDbs.has(db)) return;
  await db.batch([
    db.prepare(`
      CREATE TABLE IF NOT EXISTS music_map_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        track_id TEXT NOT NULL,
        track_title TEXT NOT NULL,
        era TEXT NOT NULL DEFAULT '',
        event_type TEXT NOT NULL CHECK (event_type IN ('star', 'unstar', 'download', 'request', 'play')),
        format TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT '',
        play_id TEXT NOT NULL DEFAULT '',
        listened_sec REAL NOT NULL DEFAULT 0,
        session_hash TEXT NOT NULL,
        is_owner INTEGER NOT NULL DEFAULT 0,
        ip_hash TEXT NOT NULL DEFAULT '',
        country TEXT NOT NULL DEFAULT '',
        referrer TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
      )
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS music_map_owner_sessions (
        session_hash TEXT PRIMARY KEY,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
      )
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS music_map_track_stars (
        track_id TEXT NOT NULL,
        session_hash TEXT NOT NULL,
        track_title TEXT NOT NULL,
        era TEXT NOT NULL DEFAULT '',
        is_owner INTEGER NOT NULL DEFAULT 0,
        starred_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        PRIMARY KEY (track_id, session_hash)
      )
    `),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_mm_stars_track ON music_map_track_stars(track_id)`),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS music_map_track_listeners (
        track_id TEXT NOT NULL,
        session_hash TEXT NOT NULL,
        first_played_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        last_played_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        play_count INTEGER NOT NULL DEFAULT 1,
        is_owner INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (track_id, session_hash)
      )
    `),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_mm_listeners_track ON music_map_track_listeners(track_id)`),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS music_map_track_totals (
        track_id TEXT PRIMARY KEY,
        track_title TEXT NOT NULL,
        era TEXT NOT NULL DEFAULT '',
        active_stars INTEGER NOT NULL DEFAULT 0,
        total_star_events INTEGER NOT NULL DEFAULT 0,
        total_downloads INTEGER NOT NULL DEFAULT 0,
        mp3_downloads INTEGER NOT NULL DEFAULT 0,
        flac_downloads INTEGER NOT NULL DEFAULT 0,
        total_requests INTEGER NOT NULL DEFAULT 0,
        total_plays INTEGER NOT NULL DEFAULT 0,
        manual_plays INTEGER NOT NULL DEFAULT 0,
        autoplay_plays INTEGER NOT NULL DEFAULT 0,
        unique_listeners INTEGER NOT NULL DEFAULT 0,
        total_listen_sec REAL NOT NULL DEFAULT 0,
        last_starred_at TEXT,
        last_downloaded_at TEXT,
        last_played_at TEXT,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
      )
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS music_map_email_dedup (
        dedup_key TEXT PRIMARY KEY,
        sent_at_epoch INTEGER NOT NULL,
        delivery_status TEXT NOT NULL DEFAULT ''
      )
    `),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_mm_dedup_epoch ON music_map_email_dedup(sent_at_epoch)`),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS music_map_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        track_id TEXT NOT NULL,
        track_title TEXT NOT NULL,
        era TEXT NOT NULL DEFAULT '',
        requester_email TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        session_hash TEXT NOT NULL DEFAULT '',
        country TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
      )
    `),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_mm_requests_created ON music_map_requests(created_at DESC, id DESC)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_mm_requests_track ON music_map_requests(track_id, created_at DESC)`),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS pulse_presets (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        config_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS sangha_waitlist (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email_norm TEXT NOT NULL UNIQUE,
        email_raw TEXT NOT NULL,
        platform TEXT DEFAULT NULL,
        source TEXT NOT NULL DEFAULT 'sangha-looper',
        session_hash TEXT NOT NULL DEFAULT '',
        ip_hash TEXT NOT NULL DEFAULT '',
        country TEXT NOT NULL DEFAULT '',
        is_owner INTEGER NOT NULL DEFAULT 0,
        unsubscribe_token TEXT NOT NULL,
        signup_token_hash TEXT NOT NULL DEFAULT '',
        signup_token_expires_at INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        notified_at TEXT DEFAULT NULL
      )
    `),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_sangha_waitlist_created ON sangha_waitlist(created_at DESC, id DESC)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_sangha_waitlist_owner_created ON sangha_waitlist(is_owner, created_at DESC, id DESC)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_sangha_waitlist_ip_created ON sangha_waitlist(ip_hash, created_at DESC)`),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS page_dwell_visits (
        visit_id TEXT PRIMARY KEY,
        site TEXT NOT NULL,
        page_key TEXT NOT NULL,
        page_path TEXT NOT NULL,
        page_title TEXT NOT NULL DEFAULT '',
        dwell_sec REAL NOT NULL DEFAULT 0,
        source_kind TEXT NOT NULL DEFAULT 'beacon',
        session_hash TEXT NOT NULL,
        is_owner INTEGER NOT NULL DEFAULT 0,
        ip_hash TEXT NOT NULL DEFAULT '',
        country TEXT NOT NULL DEFAULT '',
        referrer TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
      )
    `),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_dwell_owner_created ON page_dwell_visits(is_owner, created_at DESC)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_dwell_site_owner_created ON page_dwell_visits(site, is_owner, created_at DESC)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_dwell_page_owner_created ON page_dwell_visits(page_key, is_owner, created_at DESC)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_dwell_session ON page_dwell_visits(session_hash)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_dwell_ip_updated ON page_dwell_visits(ip_hash, updated_at DESC)`),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS groove_explorer_waitlist (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email_norm TEXT NOT NULL UNIQUE,
        email_raw TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'groove-explorer',
        session_hash TEXT NOT NULL DEFAULT '',
        ip_hash TEXT NOT NULL DEFAULT '',
        country TEXT NOT NULL DEFAULT '',
        is_owner INTEGER NOT NULL DEFAULT 0,
        unsubscribe_token TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        notified_at TEXT DEFAULT NULL
      )
    `),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_ge_waitlist_created ON groove_explorer_waitlist(created_at DESC, id DESC)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_ge_waitlist_owner_created ON groove_explorer_waitlist(is_owner, created_at DESC, id DESC)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_ge_waitlist_ip_created ON groove_explorer_waitlist(ip_hash, created_at DESC)`),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS gigs_list (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email_norm TEXT NOT NULL UNIQUE,
        email_raw TEXT NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        handle TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        topics TEXT NOT NULL DEFAULT 'gigs',
        source TEXT NOT NULL DEFAULT 'manual',
        session_hash TEXT NOT NULL DEFAULT '',
        ip_hash TEXT NOT NULL DEFAULT '',
        country TEXT NOT NULL DEFAULT '',
        is_owner INTEGER NOT NULL DEFAULT 0,
        unsubscribe_token TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        notified_at TEXT
      )
    `),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_gigs_list_created ON gigs_list(created_at DESC, id DESC)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_gigs_list_owner_created ON gigs_list(is_owner, created_at DESC, id DESC)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_gigs_list_ip_created ON gigs_list(ip_hash, created_at DESC)`),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS waitlist_button_clicks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product TEXT NOT NULL CHECK (product IN ('groove_explorer', 'sangha')),
        button_id TEXT NOT NULL DEFAULT '',
        session_hash TEXT NOT NULL DEFAULT '',
        ip_hash TEXT NOT NULL DEFAULT '',
        country TEXT NOT NULL DEFAULT '',
        is_owner INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
      )
    `),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_wl_clicks_prod_owner_created ON waitlist_button_clicks(product, is_owner, created_at DESC)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_wl_clicks_session ON waitlist_button_clicks(session_hash)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_wl_clicks_ip_created ON waitlist_button_clicks(ip_hash, created_at DESC)`),
    db.prepare(`
      CREATE TABLE IF NOT EXISTS sangha_platform_clicks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        platform TEXT NOT NULL CHECK (platform IN ('macos', 'windows', 'ios', 'android')),
        session_hash TEXT NOT NULL DEFAULT '',
        ip_hash TEXT NOT NULL DEFAULT '',
        country TEXT NOT NULL DEFAULT '',
        is_owner INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
      )
    `),
    db.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS idx_sangha_plat_clicks_session_plat ON sangha_platform_clicks(session_hash, platform)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_sangha_plat_clicks_owner_created ON sangha_platform_clicks(is_owner, created_at DESC)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_sangha_plat_clicks_ip_created ON sangha_platform_clicks(ip_hash, created_at DESC)`),
  ]);

  // Self-heal any legacy v1/v3 tables missing 'play' CHECK, play rollups, or 'is_owner' partitioning
  const ddlRows = await db
    .prepare(
      `SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('music_map_events', 'music_map_track_totals', 'music_map_track_stars', 'music_map_track_listeners')`
    )
    .all();
  const ddlByName = new Map(((ddlRows && ddlRows.results) || []).map((r) => [r.name, String(r.sql || "")]));

  const eventsDdl = ddlByName.get("music_map_events") || "";
  if (eventsDdl && (!eventsDdl.includes("'play'") || !eventsDdl.includes("listened_sec") || !eventsDdl.includes("play_id"))) {
    await db.batch([
      db.prepare(`DROP TABLE IF EXISTS music_map_events_v2`),
      db.prepare(`
        CREATE TABLE music_map_events_v2 (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          track_id TEXT NOT NULL,
          track_title TEXT NOT NULL,
          era TEXT NOT NULL DEFAULT '',
          event_type TEXT NOT NULL CHECK (event_type IN ('star', 'unstar', 'download', 'request', 'play')),
          format TEXT NOT NULL DEFAULT '',
          source TEXT NOT NULL DEFAULT '',
          play_id TEXT NOT NULL DEFAULT '',
          listened_sec REAL NOT NULL DEFAULT 0,
          session_hash TEXT NOT NULL,
          ip_hash TEXT NOT NULL DEFAULT '',
          country TEXT NOT NULL DEFAULT '',
          referrer TEXT NOT NULL DEFAULT '',
          note TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
        )
      `),
      db.prepare(`
        INSERT INTO music_map_events_v2 (
          id, track_id, track_title, era, event_type, format, source,
          session_hash, ip_hash, country, referrer, note, created_at
        )
        SELECT
          id, track_id, track_title, era, event_type, format, source,
          session_hash, ip_hash, country, referrer, note, created_at
        FROM music_map_events
      `),
      db.prepare(`DROP TABLE music_map_events`),
      db.prepare(`ALTER TABLE music_map_events_v2 RENAME TO music_map_events`),
    ]);
  }

  const totalsDdl = ddlByName.get("music_map_track_totals") || "";
  if (totalsDdl && !totalsDdl.includes("total_plays")) {
    const alterStmts = [
      ["total_plays", "ALTER TABLE music_map_track_totals ADD COLUMN total_plays INTEGER NOT NULL DEFAULT 0"],
      ["manual_plays", "ALTER TABLE music_map_track_totals ADD COLUMN manual_plays INTEGER NOT NULL DEFAULT 0"],
      ["autoplay_plays", "ALTER TABLE music_map_track_totals ADD COLUMN autoplay_plays INTEGER NOT NULL DEFAULT 0"],
      ["unique_listeners", "ALTER TABLE music_map_track_totals ADD COLUMN unique_listeners INTEGER NOT NULL DEFAULT 0"],
      ["total_listen_sec", "ALTER TABLE music_map_track_totals ADD COLUMN total_listen_sec REAL NOT NULL DEFAULT 0"],
      ["last_played_at", "ALTER TABLE music_map_track_totals ADD COLUMN last_played_at TEXT"],
    ]
      .filter(([col]) => !totalsDdl.includes(col))
      .map(([, sql]) => db.prepare(sql));
    if (alterStmts.length) {
      await db.batch(alterStmts);
    }
  }

  const ownerColAlters = [];
  const postMigrateDdlRows = await db
    .prepare(
      `SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('music_map_events', 'music_map_track_stars', 'music_map_track_listeners')`
    )
    .all();
  const postDdlByName = new Map(
    ((postMigrateDdlRows && postMigrateDdlRows.results) || []).map((r) => [r.name, String(r.sql || "")])
  );
  for (const tbl of ["music_map_events", "music_map_track_stars", "music_map_track_listeners"]) {
    const sqlText = postDdlByName.get(tbl) || "";
    if (sqlText && !sqlText.includes("is_owner")) {
      ownerColAlters.push(db.prepare(`ALTER TABLE ${tbl} ADD COLUMN is_owner INTEGER NOT NULL DEFAULT 0`));
    }
  }
  if (ownerColAlters.length) {
    await db.batch(ownerColAlters);
  }

  await ensureSanghaWaitlistSchema(db);
  await ensureGigsListSchema(db);

  await db.batch([
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_mm_events_created ON music_map_events(created_at DESC, id DESC)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_mm_events_track ON music_map_events(track_id, event_type)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_mm_events_ip_window ON music_map_events(ip_hash, created_at DESC)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_mm_events_play_lookup ON music_map_events(track_id, session_hash, play_id)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_mm_events_session ON music_map_events(session_hash)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_mm_events_owner_created ON music_map_events(is_owner, created_at DESC, id DESC)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_mm_stars_track_owner ON music_map_track_stars(track_id, is_owner)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_mm_listeners_track_owner ON music_map_track_listeners(track_id, is_owner)`),
  ]);

  initializedDbs.add(db);
  if (isNativeD1) {
    schemaInitialized = true;
  }
}

function normalizeFormat(rawFormat, eventType) {
  const f = stripCrLf(rawFormat, 40).toLowerCase();
  if (!f) return eventType === "download" ? "audio" : "";
  if (f.includes("flac")) return "flac";
  if (f.includes("320")) return "mp3_320";
  if (f.includes("mp3")) return "mp3";
  if (f.includes("m4a") || f.includes("aac")) return "m4a";
  if (f.includes("wav")) return "wav";
  return f.replace(/[^a-z0-9_-]/g, "").slice(0, 24) || "audio";
}

function formatHumanLabel(normFormat) {
  switch (normFormat) {
    case "mp3_320":
      return "MP3 (320 kbps)";
    case "mp3":
      return "MP3";
    case "flac":
      return "Lossless FLAC";
    case "m4a":
      return "M4A stream";
    case "wav":
      return "WAV";
    default:
      return normFormat ? normFormat.toUpperCase() : "Audio";
  }
}

function buildDeepLink(baseUrl, trackId) {
  const base = String(baseUrl || "https://musicmap.btribble.com/").replace(/\?.*$/, "");
  const sep = base.endsWith("/") ? "" : "/";
  return `${base}${sep}?track=${encodeURIComponent(trackId)}`;
}

function buildNotificationEmail(ev, totals, env) {
  const deepLink = buildDeepLink(env.MUSIC_MAP_BASE_URL, ev.track_id);
  const statsUrl = "https://lab.btribble.com/stats/";
  const fmtLabel = formatHumanLabel(ev.format);
  const eraDisplay = ev.era || "Catalog";
  const countryDisplay = ev.country || "Unknown";
  const replyTo = ev.event_type === "request" ? stripCrLf(ev.requester_email || "", 254) : "";
  const noteDisplay = stripCrLf(ev.note || "", 500);

  let subject = "";
  let headline = "";
  const extraLines = [];

  if (ev.event_type === "star") {
    subject = `Starred on Music Map: ${ev.track_title}`;
    headline = `Someone starred "${ev.track_title}"`;
    extraLines.push("Event: Track Starred");
  } else if (ev.event_type === "download") {
    subject = `Downloaded on Music Map: ${ev.track_title} (${fmtLabel})`;
    headline = `Someone downloaded "${ev.track_title}"`;
    extraLines.push(`Format: ${fmtLabel}${ev.source ? ` (${ev.source})` : ""}`);
  } else {
    subject = `Track Request on Music Map: ${ev.track_title}`;
    headline = `Track requested: "${ev.track_title}"`;
    if (replyTo) extraLines.push(`Requester: ${replyTo}`);
    extraLines.push(`Note: ${noteDisplay || "(none)"}`);
  }

  subject = stripCrLf(subject, 160);
  const reqCount = Number(totals.total_requests || 0);
  const reqSummaryText = reqCount > 0 ? ` · ${reqCount} request${reqCount === 1 ? "" : "s"}` : "";

  const textLines = [
    headline,
    "",
    `Track: ${ev.track_title}`,
    `Era: ${eraDisplay}`,
    ...extraLines,
    `Cumulative totals: ${totals.active_stars} active star${totals.active_stars === 1 ? "" : "s"} · ${totals.total_downloads} download${totals.total_downloads === 1 ? "" : "s"}${reqSummaryText}`,
    `Location: ${countryDisplay}`,
    `Time (UTC): ${ev.created_at}`,
    "",
    `Open track on Music Map: ${deepLink}`,
    `View Hot List on Stats: ${statsUrl}`,
  ];
  const text = textLines.join("\n");

  const replyMailtoHref = replyTo
    ? `mailto:${encodeURIComponent(replyTo)}?subject=${encodeURIComponent(`Re: ${ev.track_title} (Bill Tribble Music Map)`)}`
    : "";

  const html = `<!doctype html>
<html>
<body style="margin:0;padding:24px;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1f1f1f;">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:16px;padding:24px;">
    <div style="font-size:12px;font-weight:600;letter-spacing:0.04em;text-transform:uppercase;color:#0b57d0;margin-bottom:8px;">
      Bill Tribble Music Map
    </div>
    <h2 style="margin:0 0 16px 0;font-size:20px;line-height:1.35;color:#1f1f1f;">
      ${escHtml(headline)}
    </h2>
    <table role="presentation" style="width:100%;border-collapse:collapse;font-size:14px;line-height:1.6;margin-bottom:20px;">
      <tr><td style="padding:4px 0;color:#444746;width:130px;">Track</td><td style="padding:4px 0;font-weight:600;">${escHtml(ev.track_title)}</td></tr>
      <tr><td style="padding:4px 0;color:#444746;">Era</td><td style="padding:4px 0;">${escHtml(eraDisplay)}</td></tr>
      ${ev.event_type === "download" ? `<tr><td style="padding:4px 0;color:#444746;">Format</td><td style="padding:4px 0;font-weight:600;">${escHtml(fmtLabel)}</td></tr>` : ""}
      ${replyTo ? `<tr><td style="padding:4px 0;color:#444746;">Requester</td><td style="padding:4px 0;font-weight:600;"><a href="mailto:${escHtml(replyTo)}" style="color:#0b57d0;text-decoration:none;">${escHtml(replyTo)}</a></td></tr>` : ""}
      ${ev.event_type === "request" || noteDisplay ? `<tr><td style="padding:4px 0;color:#444746;">Note</td><td style="padding:4px 0;">${escHtml(noteDisplay || "—")}</td></tr>` : ""}
      <tr><td style="padding:4px 0;color:#444746;">Track totals</td><td style="padding:4px 0;font-weight:600;">${Number(totals.active_stars || 0)} star${totals.active_stars === 1 ? "" : "s"} &middot; ${Number(totals.total_downloads || 0)} download${totals.total_downloads === 1 ? "" : "s"}${reqCount > 0 ? ` &middot; ${reqCount} request${reqCount === 1 ? "" : "s"}` : ""}</td></tr>
      <tr><td style="padding:4px 0;color:#444746;">Country &middot; Time</td><td style="padding:4px 0;">${escHtml(countryDisplay)} &middot; ${escHtml(ev.created_at)}</td></tr>
    </table>
    <div style="margin-top:18px;">
      ${replyMailtoHref ? `<a href="${escHtml(replyMailtoHref)}" style="display:inline-block;padding:10px 18px;border-radius:9999px;background:#0b57d0;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;margin-right:8px;margin-bottom:8px;">Reply to requester</a>` : ""}
      <a href="${escHtml(deepLink)}" style="display:inline-block;padding:10px 18px;border-radius:9999px;background:${replyMailtoHref ? "#e8f0fe" : "#0b57d0"};color:${replyMailtoHref ? "#0b57d0" : "#ffffff"};text-decoration:none;font-size:14px;font-weight:600;margin-right:8px;margin-bottom:8px;">Open track on Music Map</a>
      <a href="${escHtml(statsUrl)}" style="display:inline-block;padding:10px 16px;border-radius:9999px;background:#e8f0fe;color:#0b57d0;text-decoration:none;font-size:14px;font-weight:600;margin-bottom:8px;">Open Stats Hot List</a>
    </div>
  </div>
</body>
</html>`;

  return {
    subject,
    headline,
    text,
    html,
    deepLink,
    statsUrl,
    replyTo,
    replyMailtoHref,
    meta: {
      event_type: ev.event_type,
      track_id: ev.track_id,
      track_title: ev.track_title,
      era: eraDisplay,
      format_label: ev.event_type === "download" ? fmtLabel : "",
      source: ev.source || "",
      requester_email: replyTo,
      note: noteDisplay,
      country: countryDisplay,
      created_at: ev.created_at,
      active_stars: Number(totals.active_stars || 0),
      total_downloads: Number(totals.total_downloads || 0),
      total_requests: Math.max(reqCount, ev.event_type === "request" ? 1 : 0),
    },
  };
}

function utf8ToBase64(str) {
  return Buffer.from(String(str ?? ""), "utf8").toString("base64");
}

function encodeMimeSubject(subject) {
  const clean = stripCrLf(subject, 160);
  if (/^[\x20-\x7E]*$/.test(clean)) {
    return clean;
  }
  return `=?UTF-8?B?${utf8ToBase64(clean)}?=`;
}

function buildMimeMessage({ from, to, replyTo, subject, text, html, unsubscribeUrl }) {
  const boundary = `btmm_${crypto.randomUUID().replace(/-/g, "")}`;
  const msgIdDomain = (String(from || "").match(/@([A-Za-z0-9.-]+)/) || [])[1] || "alerts.billtribble.com";
  const msgId = `<${crypto.randomUUID()}@${msgIdDomain}>`;
  const dateHdr = new Date().toUTCString();
  const crlfText = text.replace(/\r?\n/g, "\r\n");
  const crlfHtml = html.replace(/\r?\n/g, "\r\n");
  const cleanReplyTo = stripCrLf(replyTo || "", 254);
  const cleanUnsub = stripCrLf(unsubscribeUrl || "", 300);

  const headers = [
    `From: ${stripCrLf(from, 160)}`,
    `To: ${stripCrLf(to, 160)}`,
  ];
  if (cleanReplyTo && EMAIL_RE.test(cleanReplyTo) && !/[<>]/.test(cleanReplyTo)) {
    headers.push(`Reply-To: ${cleanReplyTo}`);
  }
  if (cleanUnsub && /^https:\/\//i.test(cleanUnsub) && !/[<>]/.test(cleanUnsub)) {
    headers.push(`List-Unsubscribe: <${cleanUnsub}>`);
    headers.push(`List-Unsubscribe-Post: List-Unsubscribe=One-Click`);
  }
  headers.push(
    `Subject: ${encodeMimeSubject(subject)}`,
    `Message-ID: ${msgId}`,
    `Date: ${dateHdr}`,
    `MIME-Version: 1.0`,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    ``,
    `--${boundary}`,
    `Content-Type: text/plain; charset="UTF-8"`,
    `Content-Transfer-Encoding: 8bit`,
    ``,
    crlfText,
    ``,
    `--${boundary}`,
    `Content-Type: text/html; charset="UTF-8"`,
    `Content-Transfer-Encoding: 8bit`,
    ``,
    crlfHtml,
    ``,
    `--${boundary}--`,
    ``
  );

  return headers.join("\r\n");
}

function parseRecipients(raw) {
  return String(raw || "")
    .split(/[,;]+/)
    .map((s) => stripCrLf(s, 160))
    .filter((s) => s.includes("@"));
}

async function sendViaSmtps(mail, recipients, env) {
  const host = stripCrLf(env.SMTP_HOST, 120);
  const port = Number(env.SMTP_PORT || 465);
  const user = stripCrLf(env.SMTP_USER, 160);
  const pass = String(env.SMTP_PASS || "");
  if (!host || !user || !pass || !recipients.length) return null;

  const { connect } = await import("cloudflare:sockets");
  const socket = connect({ hostname: host, port }, { secureTransport: "on", allowHalfOpen: false });
  const writer = socket.writable.getWriter();
  const reader = socket.readable.getReader();
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  let buf = "";

  async function readCode() {
    while (true) {
      const lines = buf.split("\r\n");
      for (let i = 0; i < lines.length - 1; i++) {
        const ln = lines[i];
        if (/^\d{3} /.test(ln)) {
          buf = lines.slice(i + 1).join("\r\n");
          return parseInt(ln.slice(0, 3), 10);
        }
      }
      const { value, done } = await reader.read();
      if (done) throw new Error("SMTP EOF");
      buf += dec.decode(value, { stream: true });
    }
  }

  async function cmd(line, expectedPrefix) {
    await writer.write(enc.encode(line + "\r\n"));
    const code = await readCode();
    if (Math.floor(code / 100) !== expectedPrefix) {
      throw new Error(`SMTP ${code}`);
    }
  }

  try {
    await readCode();
    await cmd("EHLO music-map.workers.dev", 2);
    await cmd("AUTH LOGIN", 3);
    await cmd(utf8ToBase64(user), 3);
    await cmd(utf8ToBase64(pass), 2);
    const fromAddr = user;
    await cmd(`MAIL FROM:<${fromAddr}>`, 2);
    for (const rcpt of recipients) {
      await cmd(`RCPT TO:<${rcpt}>`, 2);
    }
    await cmd("DATA", 3);
    const rawMime = buildMimeMessage({
      from: `Music Map <${fromAddr}>`,
      to: recipients.join(", "),
      replyTo: mail.replyTo,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
    }).replace(/^\./gm, "..");
    await cmd(`${rawMime}\r\n.`, 2);
    await writer.write(enc.encode("QUIT\r\n"));
    return `smtps:sent:${recipients.length}`;
  } finally {
    try { await socket.close(); } catch (_) {}
  }
}

async function deliverEmailPayload(mail, env) {
  const recipients = parseRecipients(env.NOTIFY_TO_EMAIL);
  const statuses = [];
  let deliveredAll = false;

  if (!deliveredAll && env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS && recipients.length) {
    try {
      const smtpRes = await sendViaSmtps(mail, recipients, env);
      if (smtpRes) {
        statuses.push(smtpRes);
        deliveredAll = true;
      }
    } catch (err) {
      statuses.push(`smtps:err:${String(err && err.message ? err.message : err).slice(0, 60)}`);
    }
  }

  if (!deliveredAll && env.EMAIL && typeof env.EMAIL.send === "function" && recipients.length) {
    try {
      const fromMailbox = stripCrLf(env.NOTIFY_FROM_EMAIL || `noreply@${env.EMAIL_DOMAIN || "alerts.billtribble.com"}`, 160);
      const fromName = stripCrLf(mail.fromName || "Bill Tribble Site", 80);
      const cleanFrom = fromMailbox.replace(/^.*<|>$/g, "");
      const { EmailMessage } = await import("cloudflare:email");
      let cfSent = 0;
      const cfErrors = [];
      for (const rcpt of recipients) {
        try {
          const rawMime = buildMimeMessage({
            from: `${fromName} <${cleanFrom}>`,
            to: rcpt,
            replyTo: mail.replyTo,
            subject: mail.subject,
            text: mail.text,
            html: mail.html,
          });
          const message = new EmailMessage(cleanFrom, rcpt, rawMime);
          await env.EMAIL.send(message);
          cfSent++;
        } catch (rcptErr) {
          cfErrors.push(String(rcptErr && rcptErr.message ? rcptErr.message : rcptErr).slice(0, 100));
        }
      }
      if (cfSent === recipients.length) {
        statuses.push(`cf_email:sent:${cfSent}`);
        deliveredAll = true;
      } else if (cfSent > 0) {
        statuses.push(`cf_email:partial:${cfSent}/${recipients.length}${cfErrors.length ? `:${cfErrors[0]}` : ""}`);
        deliveredAll = true;
      } else {
        statuses.push(`cf_email:err:${cfErrors[0] || "send_failed"}`);
      }
    } catch (err) {
      statuses.push(`cf_email:err:${String(err && err.message ? err.message : err).slice(0, 100)}`);
    }
  }

  if (!deliveredAll && env.RESEND_API_KEY && recipients.length) {
    const fromAddr = stripCrLf(env.SANGHA_FROM_EMAIL || env.NOTIFY_FROM_EMAIL || "Music Map <onboarding@resend.dev>", 160);
    const apiKey = String(env.RESEND_API_KEY).trim();
    const batchPayload = {
      from: fromAddr,
      to: recipients,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
      ...(mail.replyTo ? { reply_to: mail.replyTo } : {}),
    };
    const batchResp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(batchPayload),
    });
    if (batchResp.ok) {
      statuses.push(`resend:sent:${recipients.length}`);
      deliveredAll = true;
    } else if (recipients.length > 1) {
      // Fallback per-recipient in case onboarding@resend.dev only permits the verified signup address
      let okCount = 0;
      for (const rcpt of recipients) {
        const r = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            from: fromAddr,
            to: [rcpt],
            subject: mail.subject,
            text: mail.text,
            html: mail.html,
            ...(mail.replyTo ? { reply_to: mail.replyTo } : {}),
          }),
        });
        if (r.ok) okCount++;
      }
      if (okCount > 0) {
        statuses.push(`resend:partial:${okCount}/${recipients.length}`);
        if (okCount === recipients.length) deliveredAll = true;
      } else {
        statuses.push(`resend:err:${batchResp.status}`);
      }
    } else {
      statuses.push(`resend:err:${batchResp.status}`);
    }
  }

  if (!deliveredAll && env.WEB3FORMS_KEY) {
    const resp = await fetch("https://api.web3forms.com/submit", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        access_key: String(env.WEB3FORMS_KEY).trim(),
        from_name: "Bill Tribble Music Map",
        subject: mail.subject,
        message: mail.text,
        ...(mail.replyTo ? { email: mail.replyTo, replyto: mail.replyTo } : {}),
        botcheck: "",
      }),
    });
    const wj = await resp.json().catch(() => ({}));
    if (resp.ok && wj && wj.success !== false) {
      statuses.push("web3forms:sent:1");
      deliveredAll = true;
    } else {
      statuses.push(`web3forms:err:${resp.status}`);
    }
  }

  if (!deliveredAll && env.GITHUB_DISPATCH_TOKEN) {
    const ghRepo = stripCrLf(
      env.GITHUB_DISPATCH_REPO || "BillTribble/music-map-notifications",
      140
    );
    if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(ghRepo)) {
      const apiBase = stripCrLf(
        env.GITHUB_API_BASE_URL || "https://api.github.com",
        200
      ).replace(/\/+$/, "");
      try {
        const ghResp = await fetch(`${apiBase}/repos/${ghRepo}/dispatches`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${String(env.GITHUB_DISPATCH_TOKEN).trim()}`,
            Accept: "application/vnd.github+json",
            "Content-Type": "application/json",
            "User-Agent": "music-map-events-worker/1.0",
            "X-GitHub-Api-Version": "2022-11-28",
          },
          body: JSON.stringify({
            event_type: mail.dispatchEventType || "music_map_alert",
            client_payload: {
              alert: {
                subject: mail.subject,
                headline: mail.headline || mail.subject,
                deep_link: mail.deepLink,
                stats_url: mail.statsUrl || "https://lab.btribble.com/stats/",
                reply_to: mail.replyTo || "",
                reply_mailto: mail.replyMailtoHref || "",
                ...(mail.meta || {}),
              },
            },
          }),
        });
        if (ghResp.status === 204 || ghResp.ok) {
          statuses.push("github_dispatch:sent:1");
          deliveredAll = true;
        } else {
          statuses.push(`github_dispatch:err:${ghResp.status}`);
        }
      } catch (err) {
        statuses.push(
          `github_dispatch:err:${String(err && err.message ? err.message : err).slice(0, 50)}`
        );
      }
    } else {
      statuses.push("github_dispatch:err:bad_repo");
    }
  }

  if (!statuses.length && env.DEV_OUTBOX_ENABLED === "1" && env.SIMULATE_NO_TRANSPORT !== "1") {
    statuses.push(`dev_outbox:captured:${recipients.length}`);
  }

  return statuses.length ? statuses.join(",") : "no_transport_configured";
}

function isSuccessfulDelivery(deliveryStatus) {
  return /(^|,)(resend:sent:|resend:partial:|smtps:sent:|cf_email:sent:|web3forms:sent:|github_dispatch:sent:|dev_outbox:captured:)/.test(
    String(deliveryStatus || "")
  );
}

async function maybeSendNotification(ev, totals, wasNewlyStarred, env) {
  // Strictly NEVER send email notifications on play, play_end, or unstar events
  if (ev.event_type === "unstar" || ev.event_type === "play" || ev.event_type === "play_end") return;
  if (ev.event_type === "star" && !wasNewlyStarred) return;

  const nowEpoch = Math.floor(Date.now() / 1000);
  let dedupKey = "";
  let cooldownSec = 0;

  if (ev.event_type === "star") {
    dedupKey = `star:${ev.session_hash}:${ev.track_id}`;
    cooldownSec = STAR_EMAIL_COOLDOWN_SEC;
  } else if (ev.event_type === "download") {
    dedupKey = `download:${ev.session_hash}:${ev.track_id}:${ev.format || "audio"}`;
    cooldownSec = DOWNLOAD_EMAIL_COOLDOWN_SEC;
  } else if (ev.event_type === "request") {
    dedupKey = `req_v2:${ev.session_hash}:${ev.track_id}:${ev.requester_email || ""}`;
    cooldownSec = REQUEST_EMAIL_COOLDOWN_SEC;
  } else {
    return;
  }

  // Prune stale dedup entries older than 48h opportunistically
  await env.DB.prepare(`DELETE FROM music_map_email_dedup WHERE sent_at_epoch < ?`)
    .bind(nowEpoch - 48 * 3600)
    .run();

  const existing = await env.DB.prepare(
    `SELECT sent_at_epoch FROM music_map_email_dedup WHERE dedup_key = ?`
  )
    .bind(dedupKey)
    .first();

  if (existing && nowEpoch - Number(existing.sent_at_epoch || 0) < cooldownSec) {
    if (env.DEV_OUTBOX_ENABLED === "1") {
      devOutbox.push({
        suppressed: true,
        reason: "session_dedup_cooldown",
        event_type: ev.event_type,
        track_id: ev.track_id,
        track_title: ev.track_title,
        format: ev.format,
        created_at: ev.created_at,
      });
    }
    return;
  }

  // Per-IP hourly cap check (read-only before send; incremented strictly after confirmed delivery)
  let ipHourBucket = "";
  let ipSentCount = 0;
  if (ev.ip_hash) {
    ipHourBucket = `ipcap:${ev.ip_hash}:${Math.floor(nowEpoch / 3600)}`;
    const ipRow = await env.DB.prepare(
      `SELECT delivery_status FROM music_map_email_dedup WHERE dedup_key = ?`
    )
      .bind(ipHourBucket)
      .first();
    ipSentCount = ipRow ? Number(ipRow.delivery_status || 0) : 0;
    if (ipSentCount >= IP_EMAIL_HOURLY_CAP) {
      return;
    }
  }

  const mail = buildNotificationEmail(ev, totals, env);
  const deliveryStatus = await deliverEmailPayload(mail, env);
  const didDeliver = isSuccessfulDelivery(deliveryStatus);

  // Only persist cooldown & increment IP cap when an email was actually delivered
  if (didDeliver) {
    if (ipHourBucket) {
      await env.DB.prepare(
        `INSERT INTO music_map_email_dedup (dedup_key, sent_at_epoch, delivery_status)
         VALUES (?, ?, ?)
         ON CONFLICT(dedup_key) DO UPDATE SET sent_at_epoch = excluded.sent_at_epoch, delivery_status = excluded.delivery_status`
      )
        .bind(ipHourBucket, nowEpoch, String(ipSentCount + 1))
        .run();
    }
    await env.DB.prepare(
      `INSERT INTO music_map_email_dedup (dedup_key, sent_at_epoch, delivery_status)
       VALUES (?, ?, ?)
       ON CONFLICT(dedup_key) DO UPDATE SET sent_at_epoch = excluded.sent_at_epoch, delivery_status = excluded.delivery_status`
    )
      .bind(dedupKey, nowEpoch, deliveryStatus)
      .run();
  }

  if (env.DEV_OUTBOX_ENABLED === "1") {
    devOutbox.push({
      suppressed: false,
      did_deliver: didDeliver,
      delivery_status: deliveryStatus,
      to_configured: Boolean(env.NOTIFY_TO_EMAIL),
      reply_to: mail.replyTo || "",
      subject: mail.subject,
      mime_subject: encodeMimeSubject(mail.subject),
      deep_link: mail.deepLink,
      event_type: ev.event_type,
      track_id: ev.track_id,
      track_title: ev.track_title,
      era: ev.era,
      format: ev.format,
      requester_email: ev.requester_email || "",
      note: ev.note || "",
      active_stars: Number(totals.active_stars || 0),
      total_downloads: Number(totals.total_downloads || 0),
      total_requests: Number(totals.total_requests || 0),
      text: mail.text,
      html: mail.html,
      created_at: ev.created_at,
    });
    if (devOutbox.length > 100) devOutbox.shift();
  }
}

async function handlePostEvent(request, env, ctx, corsHeaders) {
  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > 8192) {
    return jsonResponse({ ok: false, error: "Payload too large" }, 413, corsHeaders);
  }

  let body;
  try {
    const rawText = await request.text();
    if (rawText.length > 8192) {
      return jsonResponse({ ok: false, error: "Payload too large" }, 413, corsHeaders);
    }
    body = JSON.parse(rawText);
  } catch (_) {
    return jsonResponse({ ok: false, error: "Invalid JSON body" }, 400, corsHeaders);
  }

  const trackId = stripCrLf(body.track_id, 120);
  const trackTitle = stripCrLf(body.track_title, 200) || trackId;
  const era = stripCrLf(body.era, 120);
  const eventType = stripCrLf(body.event_type, 24).toLowerCase();
  const source = stripCrLf(body.source, 64);
  const rawNote = stripCrLf(body.note, 500);
  const requesterEmail = stripCrLf(body.requester_email || body.email || "", 254).toLowerCase();
  const clientReferrer = stripCrLf(body.referrer || request.headers.get("referer") || "", 240);

  if (!trackId || !TRACK_ID_RE.test(trackId)) {
    return jsonResponse({ ok: false, error: "Invalid track_id" }, 400, corsHeaders);
  }
  if (!VALID_EVENT_TYPES.has(eventType)) {
    return jsonResponse({ ok: false, error: "Invalid event_type" }, 400, corsHeaders);
  }
  if (eventType === "request") {
    if (!requesterEmail || !EMAIL_RE.test(requesterEmail) || /[<>]/.test(requesterEmail)) {
      return jsonResponse({ ok: false, error: "Please enter a valid email address." }, 400, corsHeaders);
    }
  }

  const isPlayFamily = eventType === "play" || eventType === "play_end";
  const publicEventNote = eventType === "request" ? "" : rawNote.slice(0, 360);
  let playSource = "";
  let playId = "";
  let listenedSec = 0;

  if (isPlayFamily) {
    const rawSourceLower = source.toLowerCase();
    if (rawSourceLower && !VALID_PLAY_SOURCES.has(rawSourceLower)) {
      return jsonResponse({ ok: false, error: "Invalid play source" }, 400, corsHeaders);
    }
    playSource = rawSourceLower === "autoplay" ? "autoplay" : "manual";
    const rawPlayId = stripCrLf(body.play_id, 64);
    if (rawPlayId && PLAY_ID_RE.test(rawPlayId)) {
      playId = rawPlayId;
    }
    const rawListen = Number(body.listened_sec);
    listenedSec = Number.isFinite(rawListen)
      ? Math.round(Math.max(0, Math.min(3600, rawListen)) * 100) / 100
      : 0;
  }

  const format = isPlayFamily ? "" : normalizeFormat(body.format, eventType);

  const ipRaw = request.headers.get("cf-connecting-ip") || "0.0.0.0";
  const salt = String(env.IP_HASH_SALT || "btmm-d1-default-salt-v1");
  const ipHash = await sha256Hex(`${salt}:ip:${ipRaw}`, 20);

  let sessionHash = stripCrLf(body.session_hash, 64).toLowerCase();
  if (!SESSION_HASH_RE.test(sessionHash)) {
    const ua = request.headers.get("user-agent") || "";
    sessionHash = await sha256Hex(`${salt}:sess:${ipRaw}:${ua}`, 24);
  }

  const cfCountry = stripCrLf(
    (request.cf && request.cf.country) || request.headers.get("cf-ipcountry") || "",
    8
  ).toUpperCase();
  const country = cfCountry && cfCountry !== "XX" ? cfCountry : "";

  const nowDate = new Date();
  const nowIso = nowDate.toISOString().replace(/\.\d{3}Z$/, "Z");
  const oneMinAgoIso = new Date(nowDate.getTime() - 60 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

  const rateRow = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM music_map_events WHERE ip_hash = ? AND created_at >= ?`
  )
    .bind(ipHash, oneMinAgoIso)
    .first();
  if (Number((rateRow && rateRow.cnt) || 0) >= IP_EVENTS_PER_MIN_CAP) {
    return jsonResponse({ ok: false, error: "Rate limit exceeded" }, 429, corsHeaders);
  }

  const enrolledOwnerRow = await env.DB.prepare(
    `SELECT 1 AS ok FROM music_map_owner_sessions WHERE session_hash = ? LIMIT 1`
  )
    .bind(sessionHash)
    .first();
  const isOwnerRow = Boolean(body.is_owner) || Boolean(enrolledOwnerRow) ? 1 : 0;

  // Handle play completion delta (or idempotent same-play_id update) without double-counting plays
  if (isPlayFamily) {
    let existingPlay = null;
    if (playId) {
      existingPlay = await env.DB.prepare(
        `SELECT id, listened_sec, is_owner FROM music_map_events
         WHERE track_id = ? AND session_hash = ? AND play_id = ? AND event_type = 'play'
         ORDER BY id DESC LIMIT 1`
      )
        .bind(trackId, sessionHash, playId)
        .first();
    }

    if (existingPlay) {
      const prevSec = Number(existingPlay.listened_sec || 0);
      const nextSec = Math.max(prevSec, listenedSec);
      const deltaSec = Math.round(Math.max(0, nextSec - prevSec) * 100) / 100;
      const effectiveOwner = Number(existingPlay.is_owner || 0) === 1 || isOwnerRow === 1 ? 1 : 0;
      if (deltaSec > 0) {
        const deltaStmts = [
          env.DB.prepare(`UPDATE music_map_events SET listened_sec = ?, is_owner = ? WHERE id = ?`).bind(
            nextSec,
            effectiveOwner,
            existingPlay.id
          ),
          env.DB.prepare(
            `UPDATE music_map_track_listeners
             SET last_played_at = ?, is_owner = MAX(is_owner, ?)
             WHERE track_id = ? AND session_hash = ?`
          ).bind(nowIso, effectiveOwner, trackId, sessionHash),
        ];
        if (effectiveOwner === 0) {
          deltaStmts.push(
            env.DB.prepare(
              `UPDATE music_map_track_totals
               SET total_listen_sec = ROUND(total_listen_sec + ?, 2),
                   updated_at = ?
               WHERE track_id = ?`
            ).bind(deltaSec, nowIso, trackId)
          );
        }
        await env.DB.batch(deltaStmts);
        popularCache.clear();
      }
      const curTotals = (await env.DB.prepare(
        `SELECT active_stars, total_downloads, mp3_downloads, flac_downloads, total_requests,
                total_plays, manual_plays, autoplay_plays, unique_listeners, total_listen_sec
         FROM music_map_track_totals WHERE track_id = ?`
      )
        .bind(trackId)
        .first()) || {};
      return jsonResponse(
        {
          ok: true,
          track_id: trackId,
          event_type: eventType,
          is_owner: Boolean(effectiveOwner),
          play_updated: true,
          listened_sec: nextSec,
          active_stars: Number(curTotals.active_stars || 0),
          total_downloads: Number(curTotals.total_downloads || 0),
          total_plays: Number(curTotals.total_plays || 0),
          manual_plays: Number(curTotals.manual_plays || 0),
          autoplay_plays: Number(curTotals.autoplay_plays || 0),
          unique_listeners: Number(curTotals.unique_listeners || 0),
          total_listen_sec: Number(curTotals.total_listen_sec || 0),
        },
        200,
        corsHeaders
      );
    }

    if (eventType === "play_end") {
      return jsonResponse(
        {
          ok: true,
          track_id: trackId,
          event_type: "play_end",
          is_owner: Boolean(isOwnerRow),
          play_updated: false,
        },
        200,
        corsHeaders
      );
    }
  }

  // Ensure visitor track totals row exists strictly for visitor activity (is_owner = 0)
  if (isOwnerRow === 0) {
    await env.DB.prepare(
      `INSERT INTO music_map_track_totals (track_id, track_title, era, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(track_id) DO UPDATE SET
         track_title = excluded.track_title,
         era = CASE WHEN excluded.era != '' THEN excluded.era ELSE music_map_track_totals.era END,
         updated_at = excluded.updated_at`
    )
      .bind(trackId, trackTitle, era, nowIso)
      .run();
  }

  let wasNewlyStarred = false;

  if (eventType === "star") {
    const insRes = await env.DB.prepare(
      `INSERT OR IGNORE INTO music_map_track_stars (track_id, session_hash, track_title, era, is_owner, starred_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
      .bind(trackId, sessionHash, trackTitle, era, isOwnerRow, nowIso)
      .run();
    wasNewlyStarred = Boolean(insRes && insRes.meta && Number(insRes.meta.changes) > 0);
    if (!wasNewlyStarred && isOwnerRow === 1) {
      await env.DB.prepare(
        `UPDATE music_map_track_stars SET is_owner = 1 WHERE track_id = ? AND session_hash = ?`
      )
        .bind(trackId, sessionHash)
        .run();
    }

    if (isOwnerRow === 0) {
      await env.DB.prepare(
        `UPDATE music_map_track_totals
         SET active_stars = (SELECT COUNT(*) FROM music_map_track_stars WHERE track_id = ? AND is_owner = 0),
             total_star_events = total_star_events + ?,
             last_starred_at = ?,
             updated_at = ?
         WHERE track_id = ?`
      )
        .bind(trackId, wasNewlyStarred ? 1 : 0, nowIso, nowIso, trackId)
        .run();
    }
  } else if (eventType === "unstar") {
    await env.DB.prepare(
      `DELETE FROM music_map_track_stars WHERE track_id = ? AND session_hash = ?`
    )
      .bind(trackId, sessionHash)
      .run();

    if (isOwnerRow === 0) {
      await env.DB.prepare(
        `UPDATE music_map_track_totals
         SET active_stars = (SELECT COUNT(*) FROM music_map_track_stars WHERE track_id = ? AND is_owner = 0),
             updated_at = ?
         WHERE track_id = ?`
      )
        .bind(trackId, nowIso, trackId)
        .run();
    }
  } else if (eventType === "download") {
    if (isOwnerRow === 0) {
      const isFlac = format === "flac" ? 1 : 0;
      const isMp3 = format === "mp3" || format === "mp3_320" ? 1 : 0;
      await env.DB.prepare(
        `UPDATE music_map_track_totals
         SET total_downloads = total_downloads + 1,
             mp3_downloads = mp3_downloads + ?,
             flac_downloads = flac_downloads + ?,
             last_downloaded_at = ?,
             updated_at = ?
         WHERE track_id = ?`
      )
        .bind(isMp3, isFlac, nowIso, nowIso, trackId)
        .run();
    }
  } else if (eventType === "request") {
    await env.DB.prepare(
      `INSERT INTO music_map_requests
         (track_id, track_title, era, requester_email, note, session_hash, country, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(trackId, trackTitle, era, requesterEmail, rawNote, sessionHash, country, nowIso)
      .run();

    if (isOwnerRow === 0) {
      await env.DB.prepare(
        `UPDATE music_map_track_totals
         SET total_requests = total_requests + 1,
             updated_at = ?
         WHERE track_id = ?`
      )
        .bind(nowIso, trackId)
        .run();
    }
  } else if (eventType === "play") {
    const isManual = playSource === "manual" ? 1 : 0;
    const isAutoplay = playSource === "autoplay" ? 1 : 0;

    await env.DB.prepare(
      `INSERT INTO music_map_track_listeners (track_id, session_hash, first_played_at, last_played_at, play_count, is_owner)
       VALUES (?, ?, ?, ?, 1, ?)
       ON CONFLICT(track_id, session_hash) DO UPDATE SET
         last_played_at = excluded.last_played_at,
         play_count = music_map_track_listeners.play_count + 1,
         is_owner = MAX(music_map_track_listeners.is_owner, excluded.is_owner)`
    )
      .bind(trackId, sessionHash, nowIso, nowIso, isOwnerRow)
      .run();

    if (isOwnerRow === 0) {
      await env.DB.prepare(
        `UPDATE music_map_track_totals
         SET total_plays = total_plays + 1,
             manual_plays = manual_plays + ?,
             autoplay_plays = autoplay_plays + ?,
             unique_listeners = (SELECT COUNT(*) FROM music_map_track_listeners WHERE track_id = ? AND is_owner = 0),
             total_listen_sec = ROUND(total_listen_sec + ?, 2),
             last_played_at = ?,
             updated_at = ?
         WHERE track_id = ?`
      )
        .bind(isManual, isAutoplay, trackId, listenedSec, nowIso, nowIso, trackId)
        .run();
    }
  }

  await env.DB.prepare(
    `INSERT INTO music_map_events
       (track_id, track_title, era, event_type, format, source, play_id, listened_sec, session_hash, is_owner, ip_hash, country, referrer, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      trackId,
      trackTitle,
      era,
      eventType,
      format,
      eventType === "play" ? playSource : source,
      playId,
      listenedSec,
      sessionHash,
      isOwnerRow,
      ipHash,
      country,
      clientReferrer,
      publicEventNote,
      nowIso
    )
    .run();

  popularCache.clear();

  const totals = (await env.DB.prepare(
    `SELECT active_stars, total_star_events, total_downloads, mp3_downloads, flac_downloads, total_requests,
            total_plays, manual_plays, autoplay_plays, unique_listeners, total_listen_sec
     FROM music_map_track_totals
     WHERE track_id = ?`
  )
    .bind(trackId)
    .first()) || {
    active_stars: 0,
    total_star_events: 0,
    total_downloads: 0,
    mp3_downloads: 0,
    flac_downloads: 0,
    total_requests: 0,
    total_plays: 0,
    manual_plays: 0,
    autoplay_plays: 0,
    unique_listeners: 0,
    total_listen_sec: 0,
  };

  // Strictly NEVER trigger email notifications on play / unstar events.
  // Passive owner-session browsing (star / download with is_owner = 1) suppresses self-alerts,
  // while explicit Track Requests (eventType === "request") ALWAYS notify so owner tests & all requests deliver.
  const shouldNotify =
    eventType === "request" ||
    (isOwnerRow === 0 && (eventType === "star" || eventType === "download"));
  if (shouldNotify) {
    const eventRecord = {
      track_id: trackId,
      track_title: trackTitle,
      era,
      event_type: eventType,
      format,
      source,
      session_hash: sessionHash,
      ip_hash: ipHash,
      country,
      requester_email: requesterEmail,
      note: rawNote,
      created_at: nowIso,
    };

    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(
        maybeSendNotification(eventRecord, totals, wasNewlyStarred, env).catch(() => {})
      );
    } else {
      await maybeSendNotification(eventRecord, totals, wasNewlyStarred, env).catch(() => {});
    }
  }

  return jsonResponse(
    {
      ok: true,
      track_id: trackId,
      event_type: eventType,
      is_owner: Boolean(isOwnerRow),
      active_stars: Number(totals.active_stars || 0),
      total_downloads: Number(totals.total_downloads || 0),
      mp3_downloads: Number(totals.mp3_downloads || 0),
      flac_downloads: Number(totals.flac_downloads || 0),
      total_requests: Number(totals.total_requests || 0),
      total_plays: Number(totals.total_plays || 0),
      manual_plays: Number(totals.manual_plays || 0),
      autoplay_plays: Number(totals.autoplay_plays || 0),
      unique_listeners: Number(totals.unique_listeners || 0),
      total_listen_sec: Number(totals.total_listen_sec || 0),
    },
    200,
    corsHeaders
  );
}

function normalizeRangeKey(raw) {
  const r = String(raw || "all").toLowerCase();
  return VALID_RANGES.has(r) ? r : "all";
}

function rangeToSinceIso(rangeKey) {
  const nowMs = Date.now();
  switch (rangeKey) {
    case "today":
      return new Date(nowMs - 24 * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    case "7d":
      return new Date(nowMs - 7 * 86400 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    case "30d":
      return new Date(nowMs - 30 * 86400 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    case "90d":
      return new Date(nowMs - 90 * 86400 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    default:
      return "1970-01-01T00:00:00Z";
  }
}

function computePopularityScore({
  stars = 0,
  downloads = 0,
  uniqueListeners = 0,
  manualPlays = 0,
  autoplayPlays = 0,
}) {
  const raw =
    Number(stars || 0) * 5 +
    Number(downloads || 0) * 4 +
    Number(uniqueListeners || 0) * 2 +
    Number(manualPlays || 0) * 1.5 +
    Number(autoplayPlays || 0) * 0.5;
  return Math.round(raw * 100) / 100;
}

function normalizeAudience(raw) {
  return String(raw || "visitors").toLowerCase() === "owner" ? "owner" : "visitors";
}

const OWNER_TOTALS_CTE_BODY = `
  owner_ev_all AS (
    SELECT
      track_id,
      MAX(track_title) AS track_title,
      MAX(CASE WHEN era != '' THEN era ELSE NULL END) AS era,
      SUM(CASE WHEN event_type = 'star' THEN 1 ELSE 0 END) AS total_star_events,
      SUM(CASE WHEN event_type = 'download' THEN 1 ELSE 0 END) AS total_downloads,
      SUM(CASE WHEN event_type = 'download' AND format IN ('mp3', 'mp3_320') THEN 1 ELSE 0 END) AS mp3_downloads,
      SUM(CASE WHEN event_type = 'download' AND format = 'flac' THEN 1 ELSE 0 END) AS flac_downloads,
      SUM(CASE WHEN event_type = 'request' THEN 1 ELSE 0 END) AS total_requests,
      SUM(CASE WHEN event_type = 'play' THEN 1 ELSE 0 END) AS total_plays,
      SUM(CASE WHEN event_type = 'play' AND source != 'autoplay' THEN 1 ELSE 0 END) AS manual_plays,
      SUM(CASE WHEN event_type = 'play' AND source = 'autoplay' THEN 1 ELSE 0 END) AS autoplay_plays,
      COUNT(DISTINCT CASE WHEN event_type = 'play' THEN session_hash END) AS unique_listeners,
      ROUND(COALESCE(SUM(CASE WHEN event_type = 'play' THEN listened_sec ELSE 0 END), 0), 2) AS total_listen_sec,
      MAX(CASE WHEN event_type = 'star' THEN created_at END) AS last_starred_at,
      MAX(CASE WHEN event_type = 'download' THEN created_at END) AS last_downloaded_at,
      MAX(CASE WHEN event_type = 'play' THEN created_at END) AS last_played_at,
      MAX(created_at) AS updated_at
    FROM music_map_events
    WHERE is_owner = 1
    GROUP BY track_id
  ),
  owner_stars_all AS (
    SELECT
      track_id,
      MAX(track_title) AS star_title,
      MAX(CASE WHEN era != '' THEN era ELSE NULL END) AS star_era,
      COUNT(*) AS active_stars,
      MAX(starred_at) AS latest_star_at
    FROM music_map_track_stars
    WHERE is_owner = 1
    GROUP BY track_id
  ),
  owner_track_ids AS (
    SELECT track_id FROM owner_ev_all
    UNION
    SELECT track_id FROM owner_stars_all
  ),
  owner_totals AS (
    SELECT
      ids.track_id,
      COALESCE(e.track_title, s.star_title, ids.track_id) AS track_title,
      COALESCE(e.era, s.star_era, '') AS era,
      COALESCE(s.active_stars, 0) AS active_stars,
      COALESCE(e.total_star_events, 0) AS total_star_events,
      COALESCE(e.total_downloads, 0) AS total_downloads,
      COALESCE(e.mp3_downloads, 0) AS mp3_downloads,
      COALESCE(e.flac_downloads, 0) AS flac_downloads,
      COALESCE(e.total_requests, 0) AS total_requests,
      COALESCE(e.total_plays, 0) AS total_plays,
      COALESCE(e.manual_plays, 0) AS manual_plays,
      COALESCE(e.autoplay_plays, 0) AS autoplay_plays,
      COALESCE(e.unique_listeners, 0) AS unique_listeners,
      COALESCE(e.total_listen_sec, 0) AS total_listen_sec,
      COALESCE(e.last_starred_at, s.latest_star_at) AS last_starred_at,
      e.last_downloaded_at,
      e.last_played_at,
      COALESCE(e.updated_at, s.latest_star_at) AS updated_at
    FROM owner_track_ids ids
    LEFT JOIN owner_ev_all e ON e.track_id = ids.track_id
    LEFT JOIN owner_stars_all s ON s.track_id = ids.track_id
  )
`;

async function handleGetPopular(request, url, env, corsHeaders) {
  const audience = normalizeAudience(url.searchParams.get("audience"));
  const isOwnerVal = audience === "owner" ? 1 : 0;
  const rangeKey = normalizeRangeKey(url.searchParams.get("range"));
  const rawLimit = parseInt(url.searchParams.get("limit") || "200", 10);
  const limit = Math.max(1, Math.min(600, Number.isFinite(rawLimit) ? rawLimit : 200));
  const bypassCache =
    url.searchParams.get("fresh") === "1" ||
    /(no-cache|no-store)/i.test(request.headers.get("cache-control") || "");

  const cacheKey = `${audience}:${rangeKey}:${limit}`;
  const nowMs = Date.now();
  if (!bypassCache && popularCache.has(cacheKey)) {
    const hit = popularCache.get(cacheKey);
    if (nowMs - hit.cachedAtMs < POPULAR_CACHE_TTL_MS) {
      return jsonResponse(hit.payload, 200, corsHeaders, {
        "Cache-Control": "public, max-age=15, stale-while-revalidate=45",
      });
    }
    popularCache.delete(cacheKey);
  }

  const generatedAt = new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, "Z");
  let tracks = [];
  let summary = {
    active_tracks: 0,
    plays: 0,
    manual_plays: 0,
    autoplay_plays: 0,
    unique_listeners: 0,
    listened_sec: 0,
    stars: 0,
    downloads: 0,
  };

  const totalsSourceSql = audience === "owner" ? "owner_totals" : "music_map_track_totals";
  const allTimePrefixCte = audience === "owner" ? `WITH ${OWNER_TOTALS_CTE_BODY}` : "";

  if (rangeKey === "all") {
    const [rowsRes, uniqueRow] = await Promise.all([
      env.DB.prepare(
        `${allTimePrefixCte}
         SELECT
           track_id,
           track_title,
           era,
           active_stars,
           total_downloads,
           mp3_downloads,
           flac_downloads,
           total_requests,
           total_plays,
           manual_plays,
           autoplay_plays,
           unique_listeners,
           total_listen_sec,
           last_starred_at,
           last_downloaded_at,
           last_played_at,
           updated_at
         FROM ${totalsSourceSql}
         WHERE (active_stars > 0 OR total_downloads > 0 OR total_plays > 0)
         ORDER BY (active_stars * 5.0 + total_downloads * 4.0 + unique_listeners * 2.0 + manual_plays * 1.5 + autoplay_plays * 0.5) DESC,
                  total_plays DESC,
                  active_stars DESC,
                  total_downloads DESC,
                  updated_at DESC
         LIMIT ?`
      )
        .bind(limit)
        .all(),
      env.DB.prepare(
        `SELECT COUNT(DISTINCT session_hash) AS unique_listeners
         FROM music_map_track_listeners
         WHERE is_owner = ?`
      )
        .bind(isOwnerVal)
        .first(),
    ]);

    const rawRows = (rowsRes && rowsRes.results) || [];
    tracks = rawRows.map((r, idx) => {
      const stars = Number(r.active_stars || 0);
      const downloads = Number(r.total_downloads || 0);
      const uniqueListeners = Number(r.unique_listeners || 0);
      const manualPlays = Number(r.manual_plays || 0);
      const autoplayPlays = Number(r.autoplay_plays || 0);
      const plays = Number(r.total_plays || 0);
      const listenedSec = Math.round(Number(r.total_listen_sec || 0) * 100) / 100;
      const score = computePopularityScore({
        stars,
        downloads,
        uniqueListeners,
        manualPlays,
        autoplayPlays,
      });
      summary.plays += plays;
      summary.manual_plays += manualPlays;
      summary.autoplay_plays += autoplayPlays;
      summary.listened_sec += listenedSec;
      summary.stars += stars;
      summary.downloads += downloads;
      return {
        rank: idx + 1,
        track_id: r.track_id,
        track_title: r.track_title,
        era: r.era || "",
        popularity_score: score,
        all_time_popularity_score: score,
        plays,
        manual_plays: manualPlays,
        autoplay_plays: autoplayPlays,
        unique_listeners: uniqueListeners,
        listened_sec: listenedSec,
        stars,
        downloads,
        mp3_downloads: Number(r.mp3_downloads || 0),
        flac_downloads: Number(r.flac_downloads || 0),
        active_stars: stars,
        total_downloads: downloads,
        total_plays: plays,
        total_listen_sec: listenedSec,
        last_starred_at: r.last_starred_at || null,
        last_downloaded_at: r.last_downloaded_at || null,
        last_played_at: r.last_played_at || null,
        updated_at: r.updated_at || null,
        url: buildDeepLink(env.MUSIC_MAP_BASE_URL, r.track_id),
      };
    });
    summary.active_tracks = tracks.length;
    summary.listened_sec = Math.round(summary.listened_sec * 100) / 100;
    summary.unique_listeners = Number((uniqueRow && uniqueRow.unique_listeners) || 0);
  } else {
    const sinceIso = rangeToSinceIso(rangeKey);
    const windowCtePrefix = audience === "owner" ? `WITH ${OWNER_TOTALS_CTE_BODY},` : "WITH";
    const [rowsRes, uniqueWinRow] = await Promise.all([
      env.DB.prepare(
        `${windowCtePrefix}
         win_events AS (
           SELECT
             track_id,
             SUM(CASE WHEN event_type = 'download' THEN 1 ELSE 0 END) AS win_downloads,
             SUM(CASE WHEN event_type = 'download' AND format IN ('mp3', 'mp3_320') THEN 1 ELSE 0 END) AS win_mp3_downloads,
             SUM(CASE WHEN event_type = 'download' AND format = 'flac' THEN 1 ELSE 0 END) AS win_flac_downloads,
             SUM(CASE WHEN event_type = 'play' THEN 1 ELSE 0 END) AS win_plays,
             SUM(CASE WHEN event_type = 'play' AND source != 'autoplay' THEN 1 ELSE 0 END) AS win_manual_plays,
             SUM(CASE WHEN event_type = 'play' AND source = 'autoplay' THEN 1 ELSE 0 END) AS win_autoplay_plays,
             COUNT(DISTINCT CASE WHEN event_type = 'play' THEN session_hash END) AS win_unique_listeners,
             ROUND(COALESCE(SUM(CASE WHEN event_type = 'play' THEN listened_sec ELSE 0 END), 0), 2) AS win_listen_sec
           FROM music_map_events
           WHERE is_owner = ? AND created_at >= ?
           GROUP BY track_id
         ),
         win_stars AS (
           SELECT track_id, COUNT(*) AS win_stars
           FROM music_map_track_stars
           WHERE is_owner = ? AND starred_at >= ?
           GROUP BY track_id
         )
         SELECT
           t.track_id,
           t.track_title,
           t.era,
           t.active_stars,
           t.total_downloads,
           t.mp3_downloads,
           t.flac_downloads,
           t.total_plays,
           t.manual_plays AS all_manual_plays,
           t.autoplay_plays AS all_autoplay_plays,
           t.unique_listeners AS all_unique_listeners,
           t.total_listen_sec,
           t.last_starred_at,
           t.last_downloaded_at,
           t.last_played_at,
           t.updated_at,
           COALESCE(ws.win_stars, 0) AS win_stars,
           COALESCE(we.win_downloads, 0) AS win_downloads,
           COALESCE(we.win_mp3_downloads, 0) AS win_mp3_downloads,
           COALESCE(we.win_flac_downloads, 0) AS win_flac_downloads,
           COALESCE(we.win_plays, 0) AS win_plays,
           COALESCE(we.win_manual_plays, 0) AS win_manual_plays,
           COALESCE(we.win_autoplay_plays, 0) AS win_autoplay_plays,
           COALESCE(we.win_unique_listeners, 0) AS win_unique_listeners,
           COALESCE(we.win_listen_sec, 0) AS win_listen_sec
         FROM ${totalsSourceSql} t
         LEFT JOIN win_events we ON we.track_id = t.track_id
         LEFT JOIN win_stars ws ON ws.track_id = t.track_id
         WHERE (COALESCE(ws.win_stars, 0) > 0 OR COALESCE(we.win_downloads, 0) > 0 OR COALESCE(we.win_plays, 0) > 0)
         ORDER BY (COALESCE(ws.win_stars, 0) * 5.0 + COALESCE(we.win_downloads, 0) * 4.0 + COALESCE(we.win_unique_listeners, 0) * 2.0 + COALESCE(we.win_manual_plays, 0) * 1.5 + COALESCE(we.win_autoplay_plays, 0) * 0.5) DESC,
                  COALESCE(we.win_plays, 0) DESC,
                  COALESCE(ws.win_stars, 0) DESC,
                  COALESCE(we.win_downloads, 0) DESC,
                  t.updated_at DESC
         LIMIT ?`
      )
        .bind(isOwnerVal, sinceIso, isOwnerVal, sinceIso, limit)
        .all(),
      env.DB.prepare(
        `SELECT COUNT(DISTINCT session_hash) AS unique_listeners
         FROM music_map_events
         WHERE is_owner = ? AND event_type = 'play' AND created_at >= ?`
      )
        .bind(isOwnerVal, sinceIso)
        .first(),
    ]);

    const rawRows = (rowsRes && rowsRes.results) || [];
    tracks = rawRows.map((r, idx) => {
      const stars = Number(r.win_stars || 0);
      const downloads = Number(r.win_downloads || 0);
      const uniqueListeners = Number(r.win_unique_listeners || 0);
      const manualPlays = Number(r.win_manual_plays || 0);
      const autoplayPlays = Number(r.win_autoplay_plays || 0);
      const plays = Number(r.win_plays || 0);
      const listenedSec = Math.round(Number(r.win_listen_sec || 0) * 100) / 100;
      const score = computePopularityScore({
        stars,
        downloads,
        uniqueListeners,
        manualPlays,
        autoplayPlays,
      });
      const allScore = computePopularityScore({
        stars: Number(r.active_stars || 0),
        downloads: Number(r.total_downloads || 0),
        uniqueListeners: Number(r.all_unique_listeners || 0),
        manualPlays: Number(r.all_manual_plays || 0),
        autoplayPlays: Number(r.all_autoplay_plays || 0),
      });
      summary.plays += plays;
      summary.manual_plays += manualPlays;
      summary.autoplay_plays += autoplayPlays;
      summary.listened_sec += listenedSec;
      summary.stars += stars;
      summary.downloads += downloads;
      return {
        rank: idx + 1,
        track_id: r.track_id,
        track_title: r.track_title,
        era: r.era || "",
        popularity_score: score,
        all_time_popularity_score: allScore,
        plays,
        manual_plays: manualPlays,
        autoplay_plays: autoplayPlays,
        unique_listeners: uniqueListeners,
        listened_sec: listenedSec,
        stars,
        downloads,
        mp3_downloads: Number(r.win_mp3_downloads || 0),
        flac_downloads: Number(r.win_flac_downloads || 0),
        active_stars: Number(r.active_stars || 0),
        total_downloads: Number(r.total_downloads || 0),
        total_plays: Number(r.total_plays || 0),
        total_listen_sec: Math.round(Number(r.total_listen_sec || 0) * 100) / 100,
        last_starred_at: r.last_starred_at || null,
        last_downloaded_at: r.last_downloaded_at || null,
        last_played_at: r.last_played_at || null,
        updated_at: r.updated_at || null,
        url: buildDeepLink(env.MUSIC_MAP_BASE_URL, r.track_id),
      };
    });
    summary.active_tracks = tracks.length;
    summary.listened_sec = Math.round(summary.listened_sec * 100) / 100;
    summary.unique_listeners = Number((uniqueWinRow && uniqueWinRow.unique_listeners) || 0);
  }

  const payload = {
    ok: true,
    generated_at: generatedAt,
    audience,
    range: rangeKey,
    formula: "active_stars*5 + total_downloads*4 + unique_listeners*2 + manual_plays*1.5 + autoplay_plays*0.5",
    summary,
    tracks,
  };

  if (popularCache.size >= 32) {
    const oldestKey = popularCache.keys().next().value;
    if (oldestKey !== undefined) popularCache.delete(oldestKey);
  }
  popularCache.set(cacheKey, { cachedAtMs: nowMs, payload });

  return jsonResponse(payload, 200, corsHeaders, {
    "Cache-Control": bypassCache || audience === "owner" ? "no-store" : "public, max-age=15, stale-while-revalidate=45",
  });
}

async function handleGetHotlist(url, env, corsHeaders) {
  const audience = normalizeAudience(url.searchParams.get("audience"));
  const isOwnerVal = audience === "owner" ? 1 : 0;
  const rangeKey = normalizeRangeKey(url.searchParams.get("range"));
  const rawLimit = parseInt(url.searchParams.get("limit") || "40", 10);
  const limit = Math.max(1, Math.min(100, Number.isFinite(rawLimit) ? rawLimit : 40));
  const sinceIso = rangeToSinceIso(rangeKey);
  const generatedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

  const totalsSourceSql = audience === "owner" ? "owner_totals" : "music_map_track_totals";
  const aggCtePrefix = audience === "owner" ? `WITH ${OWNER_TOTALS_CTE_BODY}` : "";
  const topCtePrefix = audience === "owner" ? `WITH ${OWNER_TOTALS_CTE_BODY},` : "WITH";

  const [aggTotals, windowAgg, uniqueRow, uniqueListenersRow, topRows, recentRows] = await Promise.all([
    env.DB.prepare(
      `${aggCtePrefix}
       SELECT
         COALESCE(SUM(active_stars), 0) AS active_stars,
         COALESCE(SUM(total_star_events), 0) AS total_star_events,
         COALESCE(SUM(total_downloads), 0) AS total_downloads,
         COALESCE(SUM(mp3_downloads), 0) AS mp3_downloads,
         COALESCE(SUM(flac_downloads), 0) AS flac_downloads,
         COALESCE(SUM(total_requests), 0) AS total_requests,
         COALESCE(SUM(total_plays), 0) AS total_plays,
         COALESCE(SUM(manual_plays), 0) AS manual_plays,
         COALESCE(SUM(autoplay_plays), 0) AS autoplay_plays,
         ROUND(COALESCE(SUM(total_listen_sec), 0), 2) AS total_listen_sec
       FROM ${totalsSourceSql}`
    ).first(),
    env.DB.prepare(
      `SELECT
         (SELECT COUNT(*) FROM music_map_track_stars WHERE is_owner = ? AND starred_at >= ?) AS window_stars,
         COALESCE(SUM(CASE WHEN event_type = 'download' THEN 1 ELSE 0 END), 0) AS window_downloads,
         COALESCE(SUM(CASE WHEN event_type = 'download' AND format IN ('mp3', 'mp3_320') THEN 1 ELSE 0 END), 0) AS window_mp3_downloads,
         COALESCE(SUM(CASE WHEN event_type = 'download' AND format = 'flac' THEN 1 ELSE 0 END), 0) AS window_flac_downloads,
         COALESCE(SUM(CASE WHEN event_type = 'request' THEN 1 ELSE 0 END), 0) AS window_requests,
         COALESCE(SUM(CASE WHEN event_type = 'play' THEN 1 ELSE 0 END), 0) AS window_plays,
         COALESCE(SUM(CASE WHEN event_type = 'play' AND source != 'autoplay' THEN 1 ELSE 0 END), 0) AS window_manual_plays,
         COALESCE(SUM(CASE WHEN event_type = 'play' AND source = 'autoplay' THEN 1 ELSE 0 END), 0) AS window_autoplay_plays,
         COUNT(DISTINCT CASE WHEN event_type = 'play' THEN session_hash END) AS window_unique_listeners,
         ROUND(COALESCE(SUM(CASE WHEN event_type = 'play' THEN listened_sec ELSE 0 END), 0), 2) AS window_listen_sec
       FROM music_map_events
       WHERE is_owner = ? AND created_at >= ?`
    )
      .bind(isOwnerVal, sinceIso, isOwnerVal, sinceIso)
      .first(),
    env.DB.prepare(
      `SELECT COUNT(DISTINCT session_hash) AS unique_visitors
       FROM music_map_events
       WHERE is_owner = ?`
    )
      .bind(isOwnerVal)
      .first(),
    env.DB.prepare(
      `SELECT COUNT(DISTINCT session_hash) AS unique_listeners
       FROM music_map_track_listeners
       WHERE is_owner = ?`
    )
      .bind(isOwnerVal)
      .first(),
    env.DB.prepare(
      `${topCtePrefix}
       win_events AS (
         SELECT
           track_id,
           SUM(CASE WHEN event_type = 'download' THEN 1 ELSE 0 END) AS window_downloads,
           SUM(CASE WHEN event_type = 'play' THEN 1 ELSE 0 END) AS window_plays,
           SUM(CASE WHEN event_type = 'play' AND source != 'autoplay' THEN 1 ELSE 0 END) AS window_manual_plays,
           SUM(CASE WHEN event_type = 'play' AND source = 'autoplay' THEN 1 ELSE 0 END) AS window_autoplay_plays,
           COUNT(DISTINCT CASE WHEN event_type = 'play' THEN session_hash END) AS window_unique_listeners,
           ROUND(COALESCE(SUM(CASE WHEN event_type = 'play' THEN listened_sec ELSE 0 END), 0), 2) AS window_listen_sec
         FROM music_map_events
         WHERE is_owner = ? AND created_at >= ?
         GROUP BY track_id
       ),
       win_stars AS (
         SELECT track_id, COUNT(*) AS window_stars
         FROM music_map_track_stars
         WHERE is_owner = ? AND starred_at >= ?
         GROUP BY track_id
       )
       SELECT
         t.track_id,
         t.track_title,
         t.era,
         t.active_stars,
         t.total_downloads,
         t.mp3_downloads,
         t.flac_downloads,
         t.total_requests,
         t.total_plays,
         t.manual_plays,
         t.autoplay_plays,
         t.unique_listeners,
         t.total_listen_sec,
         t.last_starred_at,
         t.last_downloaded_at,
         t.last_played_at,
         t.updated_at,
         COALESCE(ws.window_stars, 0) AS window_stars,
         COALESCE(we.window_downloads, 0) AS window_downloads,
         COALESCE(we.window_plays, 0) AS window_plays,
         COALESCE(we.window_manual_plays, 0) AS window_manual_plays,
         COALESCE(we.window_autoplay_plays, 0) AS window_autoplay_plays,
         COALESCE(we.window_unique_listeners, 0) AS window_unique_listeners,
         COALESCE(we.window_listen_sec, 0) AS window_listen_sec
       FROM ${totalsSourceSql} t
       LEFT JOIN win_events we ON we.track_id = t.track_id
       LEFT JOIN win_stars ws ON ws.track_id = t.track_id
       WHERE (t.active_stars > 0 OR t.total_downloads > 0 OR t.total_requests > 0 OR t.total_plays > 0)
       ORDER BY (t.active_stars * 5.0 + t.total_downloads * 4.0 + t.unique_listeners * 2.0 + t.manual_plays * 1.5 + t.autoplay_plays * 0.5 + t.total_requests * 2.0) DESC,
                t.active_stars DESC,
                t.total_downloads DESC,
                t.total_plays DESC,
                t.updated_at DESC
       LIMIT ?`
    )
      .bind(isOwnerVal, sinceIso, isOwnerVal, sinceIso, limit)
      .all(),
    env.DB.prepare(
      `SELECT id, event_type, track_id, track_title, era, format, source, listened_sec, country, created_at
       FROM music_map_events
       WHERE is_owner = ? AND event_type IN ('star', 'download', 'request', 'play')
       ORDER BY id DESC
       LIMIT 40`
    )
      .bind(isOwnerVal)
      .all(),
  ]);

  const topTracks = ((topRows && topRows.results) || []).map((r) => {
    const activeStars = Number(r.active_stars || 0);
    const totalDownloads = Number(r.total_downloads || 0);
    const totalPlays = Number(r.total_plays || 0);
    const manualPlays = Number(r.manual_plays || 0);
    const autoplayPlays = Number(r.autoplay_plays || 0);
    const uniqueListeners = Number(r.unique_listeners || 0);
    const totalListenSec = Math.round(Number(r.total_listen_sec || 0) * 100) / 100;
    const winStars = Number(r.window_stars || 0);
    const winDownloads = Number(r.window_downloads || 0);
    const winPlays = Number(r.window_plays || 0);
    const winManualPlays = Number(r.window_manual_plays || 0);
    const winAutoplayPlays = Number(r.window_autoplay_plays || 0);
    const winUniqueListeners = Number(r.window_unique_listeners || 0);
    const winListenSec = Math.round(Number(r.window_listen_sec || 0) * 100) / 100;

    return {
      track_id: r.track_id,
      track_title: r.track_title,
      era: r.era || "",
      popularity_score: computePopularityScore({
        stars: activeStars,
        downloads: totalDownloads,
        uniqueListeners,
        manualPlays,
        autoplayPlays,
      }),
      window_popularity_score: computePopularityScore({
        stars: winStars,
        downloads: winDownloads,
        uniqueListeners: winUniqueListeners,
        manualPlays: winManualPlays,
        autoplayPlays: winAutoplayPlays,
      }),
      active_stars: activeStars,
      total_downloads: totalDownloads,
      mp3_downloads: Number(r.mp3_downloads || 0),
      flac_downloads: Number(r.flac_downloads || 0),
      total_requests: Number(r.total_requests || 0),
      total_plays: totalPlays,
      manual_plays: manualPlays,
      autoplay_plays: autoplayPlays,
      unique_listeners: uniqueListeners,
      total_listen_sec: totalListenSec,
      window_stars: winStars,
      window_downloads: winDownloads,
      window_plays: winPlays,
      window_manual_plays: winManualPlays,
      window_autoplay_plays: winAutoplayPlays,
      window_unique_listeners: winUniqueListeners,
      window_listen_sec: winListenSec,
      last_starred_at: r.last_starred_at || null,
      last_downloaded_at: r.last_downloaded_at || null,
      last_played_at: r.last_played_at || null,
      updated_at: r.updated_at || null,
      url: buildDeepLink(env.MUSIC_MAP_BASE_URL, r.track_id),
    };
  });

  const recentEvents = ((recentRows && recentRows.results) || []).map((e) => ({
    id: Number(e.id),
    event_type: e.event_type,
    track_id: e.track_id,
    track_title: e.track_title,
    era: e.era || "",
    format: e.format || "",
    format_label: e.event_type === "download" ? formatHumanLabel(e.format) : "",
    source: e.source || "",
    listened_sec: Math.round(Number(e.listened_sec || 0) * 100) / 100,
    country: e.country || "",
    created_at: e.created_at,
    url: buildDeepLink(env.MUSIC_MAP_BASE_URL, e.track_id),
  }));

  return jsonResponse(
    {
      ok: true,
      generated_at: generatedAt,
      audience,
      range: rangeKey,
      summary: {
        active_stars: Number((aggTotals && aggTotals.active_stars) || 0),
        total_star_events: Number((aggTotals && aggTotals.total_star_events) || 0),
        total_downloads: Number((aggTotals && aggTotals.total_downloads) || 0),
        mp3_downloads: Number((aggTotals && aggTotals.mp3_downloads) || 0),
        flac_downloads: Number((aggTotals && aggTotals.flac_downloads) || 0),
        total_requests: Number((aggTotals && aggTotals.total_requests) || 0),
        total_plays: Number((aggTotals && aggTotals.total_plays) || 0),
        manual_plays: Number((aggTotals && aggTotals.manual_plays) || 0),
        autoplay_plays: Number((aggTotals && aggTotals.autoplay_plays) || 0),
        total_listen_sec: Math.round(Number((aggTotals && aggTotals.total_listen_sec) || 0) * 100) / 100,
        unique_visitors: Number((uniqueRow && uniqueRow.unique_visitors) || 0),
        unique_listeners: Number((uniqueListenersRow && uniqueListenersRow.unique_listeners) || 0),
        window_stars: Number((windowAgg && windowAgg.window_stars) || 0),
        window_downloads: Number((windowAgg && windowAgg.window_downloads) || 0),
        window_mp3_downloads: Number((windowAgg && windowAgg.window_mp3_downloads) || 0),
        window_flac_downloads: Number((windowAgg && windowAgg.window_flac_downloads) || 0),
        window_requests: Number((windowAgg && windowAgg.window_requests) || 0),
        window_plays: Number((windowAgg && windowAgg.window_plays) || 0),
        window_manual_plays: Number((windowAgg && windowAgg.window_manual_plays) || 0),
        window_autoplay_plays: Number((windowAgg && windowAgg.window_autoplay_plays) || 0),
        window_unique_listeners: Number((windowAgg && windowAgg.window_unique_listeners) || 0),
        window_listen_sec: Math.round(Number((windowAgg && windowAgg.window_listen_sec) || 0) * 100) / 100,
      },
      top_tracks: topTracks,
      recent_events: recentEvents,
    },
    200,
    corsHeaders
  );
}

async function recomputeVisitorTrackTotals(db, trackIds) {
  if (!trackIds || trackIds.length === 0) return;
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const stmts = [];
  for (const trackId of trackIds) {
    stmts.push(
      db.prepare(
        `UPDATE music_map_track_totals
         SET active_stars = (SELECT COUNT(*) FROM music_map_track_stars s WHERE s.track_id = music_map_track_totals.track_id AND s.is_owner = 0),
             total_star_events = (SELECT COUNT(*) FROM music_map_events e WHERE e.track_id = music_map_track_totals.track_id AND e.is_owner = 0 AND e.event_type = 'star'),
             total_downloads = (SELECT COUNT(*) FROM music_map_events e WHERE e.track_id = music_map_track_totals.track_id AND e.is_owner = 0 AND e.event_type = 'download'),
             mp3_downloads = (SELECT COUNT(*) FROM music_map_events e WHERE e.track_id = music_map_track_totals.track_id AND e.is_owner = 0 AND e.event_type = 'download' AND e.format IN ('mp3', 'mp3_320')),
             flac_downloads = (SELECT COUNT(*) FROM music_map_events e WHERE e.track_id = music_map_track_totals.track_id AND e.is_owner = 0 AND e.event_type = 'download' AND e.format = 'flac'),
             total_requests = (SELECT COUNT(*) FROM music_map_events e WHERE e.track_id = music_map_track_totals.track_id AND e.is_owner = 0 AND e.event_type = 'request'),
             total_plays = (SELECT COUNT(*) FROM music_map_events e WHERE e.track_id = music_map_track_totals.track_id AND e.is_owner = 0 AND e.event_type = 'play'),
             manual_plays = (SELECT COUNT(*) FROM music_map_events e WHERE e.track_id = music_map_track_totals.track_id AND e.is_owner = 0 AND e.event_type = 'play' AND e.source != 'autoplay'),
             autoplay_plays = (SELECT COUNT(*) FROM music_map_events e WHERE e.track_id = music_map_track_totals.track_id AND e.is_owner = 0 AND e.event_type = 'play' AND e.source = 'autoplay'),
             unique_listeners = (SELECT COUNT(*) FROM music_map_track_listeners l WHERE l.track_id = music_map_track_totals.track_id AND l.is_owner = 0),
             total_listen_sec = (SELECT ROUND(COALESCE(SUM(e.listened_sec), 0), 2) FROM music_map_events e WHERE e.track_id = music_map_track_totals.track_id AND e.is_owner = 0 AND e.event_type = 'play'),
             last_starred_at = (SELECT MAX(e.created_at) FROM music_map_events e WHERE e.track_id = music_map_track_totals.track_id AND e.is_owner = 0 AND e.event_type = 'star'),
             last_downloaded_at = (SELECT MAX(e.created_at) FROM music_map_events e WHERE e.track_id = music_map_track_totals.track_id AND e.is_owner = 0 AND e.event_type = 'download'),
             last_played_at = (SELECT MAX(e.created_at) FROM music_map_events e WHERE e.track_id = music_map_track_totals.track_id AND e.is_owner = 0 AND e.event_type = 'play'),
             updated_at = ?
         WHERE track_id = ?`
      ).bind(nowIso, trackId)
    );
    stmts.push(
      db.prepare(
        `DELETE FROM music_map_track_totals
         WHERE track_id = ?
           AND active_stars = 0
           AND total_star_events = 0
           AND total_downloads = 0
           AND total_requests = 0
           AND total_plays = 0`
      ).bind(trackId)
    );
  }
  await db.batch(stmts);
}

async function parseSessionIdPayload(request, corsHeaders) {
  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > 4096) {
    return { errorResp: jsonResponse({ ok: false, error: "Payload too large" }, 413, corsHeaders) };
  }
  let body;
  try {
    const rawText = await request.text();
    if (rawText.length > 4096) {
      return { errorResp: jsonResponse({ ok: false, error: "Payload too large" }, 413, corsHeaders) };
    }
    body = JSON.parse(rawText);
  } catch (_) {
    return { errorResp: jsonResponse({ ok: false, error: "Invalid JSON body" }, 400, corsHeaders) };
  }

  const rawSessionId = stripCrLf((body && (body.session_id || body.visitor_seed)) || "", 128);
  if (!rawSessionId || !VISITOR_SEED_RE.test(rawSessionId)) {
    return { errorResp: jsonResponse({ ok: false, error: "Valid session_id is required" }, 400, corsHeaders) };
  }

  const domainInput = `btmm-session-v1:${rawSessionId}`;
  const primaryHash = (await sha256Hex(domainInput, 24)).toLowerCase();
  const fallbackHash = fallbackHash24(domainInput).toLowerCase();
  return { body, rawSessionId, primaryHash, fallbackHash };
}

async function findAffectedSessionTracks(db, primaryHash, fallbackHash) {
  const affectedRes = await db
    .prepare(
      `SELECT DISTINCT track_id FROM (
         SELECT track_id FROM music_map_events WHERE session_hash IN (?, ?)
         UNION
         SELECT track_id FROM music_map_track_stars WHERE session_hash IN (?, ?)
         UNION
         SELECT track_id FROM music_map_track_listeners WHERE session_hash IN (?, ?)
       )`
    )
    .bind(primaryHash, fallbackHash, primaryHash, fallbackHash, primaryHash, fallbackHash)
    .all();

  return ((affectedRes && affectedRes.results) || [])
    .map((r) => String((r && r.track_id) || "").trim())
    .filter(Boolean);
}

async function handleEnrollOwnerSession(request, env, corsHeaders) {
  const parsed = await parseSessionIdPayload(request, corsHeaders);
  if (parsed.errorResp) return parsed.errorResp;
  const { body, primaryHash, fallbackHash } = parsed;
  const targetIsOwner = body && body.is_owner === false ? 0 : 1;
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

  let migratedEvents = 0;
  let migratedWaitlist = 0;
  let migratedDwell = 0;
  let migratedClicks = 0;
  let affectedTrackIds = [];

  if (targetIsOwner === 1) {
    affectedTrackIds = await findAffectedSessionTracks(env.DB, primaryHash, fallbackHash);
    const batchRes = await env.DB.batch([
      env.DB.prepare(
        `INSERT OR IGNORE INTO music_map_owner_sessions (session_hash, created_at) VALUES (?, ?)`
      ).bind(primaryHash, nowIso),
      env.DB.prepare(
        `INSERT OR IGNORE INTO music_map_owner_sessions (session_hash, created_at) VALUES (?, ?)`
      ).bind(fallbackHash, nowIso),
      env.DB.prepare(
        `UPDATE music_map_events SET is_owner = 1 WHERE session_hash IN (?, ?) AND is_owner = 0`
      ).bind(primaryHash, fallbackHash),
      env.DB.prepare(
        `UPDATE music_map_track_stars SET is_owner = 1 WHERE session_hash IN (?, ?) AND is_owner = 0`
      ).bind(primaryHash, fallbackHash),
      env.DB.prepare(
        `UPDATE music_map_track_listeners SET is_owner = 1 WHERE session_hash IN (?, ?) AND is_owner = 0`
      ).bind(primaryHash, fallbackHash),
      env.DB.prepare(
        `UPDATE sangha_waitlist SET is_owner = 1 WHERE session_hash IN (?, ?) AND is_owner = 0`
      ).bind(primaryHash, fallbackHash),
      env.DB.prepare(
        `UPDATE page_dwell_visits SET is_owner = 1 WHERE session_hash IN (?, ?) AND is_owner = 0`
      ).bind(primaryHash, fallbackHash),
      env.DB.prepare(
        `UPDATE groove_explorer_waitlist SET is_owner = 1 WHERE session_hash IN (?, ?) AND is_owner = 0`
      ).bind(primaryHash, fallbackHash),
      env.DB.prepare(
        `UPDATE waitlist_button_clicks SET is_owner = 1 WHERE session_hash IN (?, ?) AND is_owner = 0`
      ).bind(primaryHash, fallbackHash),
      env.DB.prepare(
        `UPDATE sangha_platform_clicks SET is_owner = 1 WHERE session_hash IN (?, ?) AND is_owner = 0`
      ).bind(primaryHash, fallbackHash),
      env.DB.prepare(
        `UPDATE gigs_list SET is_owner = 1 WHERE session_hash IN (?, ?) AND is_owner = 0`
      ).bind(primaryHash, fallbackHash),
    ]);
    migratedEvents = Number((batchRes[2] && batchRes[2].meta && batchRes[2].meta.changes) || 0);
    migratedWaitlist =
      Number((batchRes[5] && batchRes[5].meta && batchRes[5].meta.changes) || 0) +
      Number((batchRes[7] && batchRes[7].meta && batchRes[7].meta.changes) || 0);
    migratedDwell = Number((batchRes[6] && batchRes[6].meta && batchRes[6].meta.changes) || 0);
    migratedClicks =
      Number((batchRes[8] && batchRes[8].meta && batchRes[8].meta.changes) || 0) +
      Number((batchRes[9] && batchRes[9].meta && batchRes[9].meta.changes) || 0);
    await recomputeVisitorTrackTotals(env.DB, affectedTrackIds);
  } else {
    await env.DB.prepare(`DELETE FROM music_map_owner_sessions WHERE session_hash IN (?, ?)`).bind(
      primaryHash,
      fallbackHash
    ).run();
  }

  popularCache.clear();
  dwellCache.clear();

  return jsonResponse(
    {
      ok: true,
      is_owner: Boolean(targetIsOwner),
      migrated_events: migratedEvents,
      migrated_waitlist: migratedWaitlist,
      migrated_dwell: migratedDwell,
      migrated_clicks: migratedClicks,
      affected_tracks: affectedTrackIds.length,
    },
    200,
    corsHeaders
  );
}

async function handlePurgeOwnSession(request, env, corsHeaders) {
  const parsed = await parseSessionIdPayload(request, corsHeaders);
  if (parsed.errorResp) return parsed.errorResp;
  const { body, primaryHash, fallbackHash } = parsed;

  const affectedTrackIds = await findAffectedSessionTracks(env.DB, primaryHash, fallbackHash);

  const stmts = [
    env.DB.prepare(`DELETE FROM music_map_track_stars WHERE session_hash IN (?, ?)`).bind(
      primaryHash,
      fallbackHash
    ),
    env.DB.prepare(`DELETE FROM music_map_track_listeners WHERE session_hash IN (?, ?)`).bind(
      primaryHash,
      fallbackHash
    ),
    env.DB.prepare(
      `DELETE FROM music_map_events
       WHERE session_hash IN (?, ?) AND event_type IN ('play', 'star', 'unstar', 'download')`
    ).bind(primaryHash, fallbackHash),
    env.DB.prepare(
      `DELETE FROM music_map_email_dedup
       WHERE dedup_key LIKE ? OR dedup_key LIKE ? OR dedup_key LIKE ? OR dedup_key LIKE ?`
    ).bind(
      `star:${primaryHash}:%`,
      `download:${primaryHash}:%`,
      `star:${fallbackHash}:%`,
      `download:${fallbackHash}:%`
    ),
    env.DB.prepare(`DELETE FROM page_dwell_visits WHERE session_hash IN (?, ?)`).bind(
      primaryHash,
      fallbackHash
    ),
    env.DB.prepare(`DELETE FROM waitlist_button_clicks WHERE session_hash IN (?, ?)`).bind(
      primaryHash,
      fallbackHash
    ),
    env.DB.prepare(`DELETE FROM sangha_platform_clicks WHERE session_hash IN (?, ?)`).bind(
      primaryHash,
      fallbackHash
    ),
  ];

  if (body && body.unenroll === true) {
    stmts.push(
      env.DB.prepare(`DELETE FROM music_map_owner_sessions WHERE session_hash IN (?, ?)`).bind(
        primaryHash,
        fallbackHash
      )
    );
  }

  const delBatch = await env.DB.batch(stmts);
  const deletedStars = Number((delBatch[0] && delBatch[0].meta && delBatch[0].meta.changes) || 0);
  const deletedListeners = Number((delBatch[1] && delBatch[1].meta && delBatch[1].meta.changes) || 0);
  const deletedEvents = Number((delBatch[2] && delBatch[2].meta && delBatch[2].meta.changes) || 0);
  const deletedDwell = Number((delBatch[4] && delBatch[4].meta && delBatch[4].meta.changes) || 0);
  const deletedClicks = Number((delBatch[5] && delBatch[5].meta && delBatch[5].meta.changes) || 0);

  await recomputeVisitorTrackTotals(env.DB, affectedTrackIds);
  popularCache.clear();
  dwellCache.clear();

  return jsonResponse(
    {
      ok: true,
      purged: deletedEvents + deletedStars + deletedListeners + deletedDwell + deletedClicks > 0,
      deleted_events: deletedEvents,
      deleted_stars: deletedStars,
      deleted_listeners: deletedListeners,
      deleted_dwell: deletedDwell,
      deleted_clicks: deletedClicks,
      affected_tracks: affectedTrackIds.length,
    },
    200,
    corsHeaders
  );
}

const pulsePresetRateMap = new Map();

function isPulsePresetOriginAllowed(origin, env) {
  if (!origin) return true;
  if (isOriginAllowed(origin, env)) return true;
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) return true;
  return false;
}

function buildPulsePresetCorsHeaders(origin, env) {
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (origin && isPulsePresetOriginAllowed(origin, env)) {
    headers["Access-Control-Allow-Origin"] = origin;
  } else {
    headers["Access-Control-Allow-Origin"] = "https://lab.btribble.com";
  }
  return headers;
}

const PULSE_PRESET_SCHEMA_VERSION = 7;
const DEFAULT_PULSE_PRESET_TUNING = Object.freeze({
  mode: "line_dots",
  lineStrength: 1.25,
  dotSpeed: 0.2,
  reverseMix: 0.65,
  dirOscAmount: 0.75,
  dirOscFreq: 0.18,
  dirOscPinch: 0.4,
  colorCount: 3,
  targetPulseSpeed: 0.25,
  pulseGlow: 0.35,
  dotSize: 1.05,
  dotSizePulseAmt: 0.5,
  dotSizePulseFreq: 0.65,
  dotSpacing: 0.9,
});

function sanitizePulsePresetPayload(raw, opts = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const src = raw.preset && typeof raw.preset === "object" && !Array.isArray(raw.preset) ? raw.preset : raw;
  const clampRound = (val, min, max, def) => {
    if (val === undefined || val === null || val === "" || typeof val === "boolean") return def;
    const n = Number(val);
    if (!Number.isFinite(n)) return def;
    return Math.round(Math.max(min, Math.min(max, n)) * 1000) / 1000;
  };
  const hasAny =
    src.mode !== undefined ||
    src.lineStrength !== undefined ||
    src.dotSpeed !== undefined ||
    src.reverseMix !== undefined ||
    src.dirOscAmount !== undefined ||
    src.dirOscFreq !== undefined ||
    src.dirOscPinch !== undefined ||
    src.colorCount !== undefined ||
    src.targetPulseSpeed !== undefined ||
    src.pulseGlow !== undefined ||
    src.dotSize !== undefined ||
    src.dotSizePulseAmt !== undefined ||
    src.dotSizePulseFreq !== undefined ||
    src.dotSpacing !== undefined;
  if (!hasAny) return null;
  const rawMode = typeof src.mode === "string" ? src.mode.trim() : "";
  const mode = rawMode === "line_sheen" ? "line_sheen" : DEFAULT_PULSE_PRESET_TUNING.mode;
  const rawVersion = Number(src.version);
  const version = opts && opts.preserveVersion
    ? (Number.isFinite(rawVersion) && rawVersion >= 1 ? Math.round(rawVersion) : PULSE_PRESET_SCHEMA_VERSION)
    : (Number.isFinite(rawVersion) && rawVersion >= PULSE_PRESET_SCHEMA_VERSION ? Math.round(rawVersion) : PULSE_PRESET_SCHEMA_VERSION);
  return {
    version,
    mode,
    lineStrength: clampRound(src.lineStrength, 0, 3, DEFAULT_PULSE_PRESET_TUNING.lineStrength),
    dotSpeed: clampRound(src.dotSpeed, 0, 4, DEFAULT_PULSE_PRESET_TUNING.dotSpeed),
    reverseMix: clampRound(src.reverseMix, 0, 1, DEFAULT_PULSE_PRESET_TUNING.reverseMix),
    dirOscAmount: clampRound(src.dirOscAmount, 0, 1, DEFAULT_PULSE_PRESET_TUNING.dirOscAmount),
    dirOscFreq: clampRound(src.dirOscFreq, 0.02, 0.6, DEFAULT_PULSE_PRESET_TUNING.dirOscFreq),
    dirOscPinch: clampRound(src.dirOscPinch, 0, 1, DEFAULT_PULSE_PRESET_TUNING.dirOscPinch),
    colorCount: clampRound(src.colorCount, 1, 6, DEFAULT_PULSE_PRESET_TUNING.colorCount),
    targetPulseSpeed: clampRound(src.targetPulseSpeed, 0, 4, DEFAULT_PULSE_PRESET_TUNING.targetPulseSpeed),
    pulseGlow: clampRound(src.pulseGlow, 0, 4, DEFAULT_PULSE_PRESET_TUNING.pulseGlow),
    dotSize: clampRound(src.dotSize, 0.35, 3, DEFAULT_PULSE_PRESET_TUNING.dotSize),
    dotSizePulseAmt: clampRound(src.dotSizePulseAmt, 0, 1, DEFAULT_PULSE_PRESET_TUNING.dotSizePulseAmt),
    dotSizePulseFreq: clampRound(src.dotSizePulseFreq, 0.05, 8, DEFAULT_PULSE_PRESET_TUNING.dotSizePulseFreq),
    dotSpacing: clampRound(src.dotSpacing, 0.4, 3, DEFAULT_PULSE_PRESET_TUNING.dotSpacing),
  };
}

async function handlePulsePreset(request, origin, env) {
  const cors = buildPulsePresetCorsHeaders(origin, env);
  if (origin && !isPulsePresetOriginAllowed(origin, env)) {
    return jsonResponse({ ok: false, error: "Forbidden origin" }, 403, cors);
  }
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: cors });
  }
  try {
    await ensureSchema(env.DB);
  } catch (err) {
    return jsonResponse(
      { ok: false, error: "Database initialization error", detail: String(err && err.message ? err.message : err) },
      500,
      cors
    );
  }

  if (request.method === "GET") {
    const row = await env.DB.prepare(
      `SELECT config_json, updated_at FROM pulse_presets WHERE id = 1`
    ).first();
    if (!row || !row.config_json) {
      return jsonResponse({ ok: true, preset: null, updated_at: null }, 200, cors);
    }
    let parsed = null;
    try {
      parsed = JSON.parse(row.config_json);
    } catch (_) {
      parsed = null;
    }
    const hydrated = parsed ? (sanitizePulsePresetPayload(parsed, { preserveVersion: true }) || parsed) : null;
    return jsonResponse(
      {
        ok: true,
        preset: hydrated,
        updated_at: row.updated_at || null,
      },
      200,
      cors
    );
  }

  if (request.method === "POST") {
    const ipRaw = request.headers.get("cf-connecting-ip") || "anon";
    const ipKey = await sha256Hex(`${env.IP_HASH_SALT || "btmm"}:${ipRaw}`, 16);
    const nowMin = Math.floor(Date.now() / 60000);
    const bucket = pulsePresetRateMap.get(ipKey);
    if (bucket && bucket.min === nowMin) {
      if (bucket.count >= 30) {
        return jsonResponse({ ok: false, error: "Rate limit exceeded" }, 429, cors);
      }
      bucket.count += 1;
    } else {
      if (pulsePresetRateMap.size > 512) pulsePresetRateMap.clear();
      pulsePresetRateMap.set(ipKey, { min: nowMin, count: 1 });
    }

    let rawText = "";
    try {
      rawText = await request.text();
    } catch (_) {
      return jsonResponse({ ok: false, error: "Invalid request body" }, 400, cors);
    }
    if (!rawText || rawText.length > 4096) {
      return jsonResponse({ ok: false, error: "Payload empty or too large" }, 400, cors);
    }
    let parsed = null;
    try {
      parsed = JSON.parse(rawText);
    } catch (_) {
      return jsonResponse({ ok: false, error: "Invalid JSON" }, 400, cors);
    }
    const preset = sanitizePulsePresetPayload(parsed);
    if (!preset) {
      return jsonResponse({ ok: false, error: "Missing valid pulse tuning fields" }, 400, cors);
    }
    const updatedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    const configJson = JSON.stringify(preset);
    await env.DB.prepare(
      `INSERT INTO pulse_presets (id, config_json, updated_at)
       VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         config_json = excluded.config_json,
         updated_at = excluded.updated_at`
    )
      .bind(configJson, updatedAt)
      .run();

    return jsonResponse(
      {
        ok: true,
        preset,
        updated_at: updatedAt,
      },
      200,
      cors
    );
  }

  return jsonResponse({ ok: false, error: "Method not allowed" }, 405, cors);
}

// ----------------------------------------------------------------------------
// Sangha Looper Early Access Waitlist (/api/sangha-interest & /api/sangha-waitlist)
// ----------------------------------------------------------------------------
const SANGHA_EMAIL_RE = /^[^\s@<>,"';:\\]+@[^\s@<>,"';:\\]+\.[a-zA-Z]{2,}$/;
const SANGHA_SIGNUP_TOKEN_RE = /^[a-f0-9]{32,64}$/i;
const SANGHA_IP_HOURLY_SIGNUP_CAP = 5;
const SANGHA_SIGNUP_TOKEN_TTL_SEC = 1800; // 30m capability window for Step-2 platform chip
const SANGHA_PLATFORM_SETTLE_SEC = 30;    // 30s settle after Step-2 platform chip selection
const SANGHA_DEFERRED_NOTIFY_SEC = 5 * 60; // 5m timer before sending with "Not selected"
const SANGHA_FLUSH_BATCH_LIMIT = 25;
const VALID_SANGHA_PLATFORMS = new Map([
  ["macos", "macOS"],
  ["windows", "Windows"],
  ["ios", "iOS"],
  ["android", "Android"],
]);

function getNowDate(env, overrideMs) {
  if (typeof overrideMs === "number" && Number.isFinite(overrideMs) && overrideMs > 0) {
    return new Date(overrideMs);
  }
  if (env && env.__TEST_NOW_MS !== undefined && env.__TEST_NOW_MS !== null && env.__TEST_NOW_MS !== "") {
    const n = Number(env.__TEST_NOW_MS);
    if (Number.isFinite(n) && n > 0) {
      return new Date(n);
    }
  }
  return new Date();
}

function toIsoSec(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function randomHexToken(byteLen = 16) {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  return Array.from(buf)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function timingSafeEqualStr(a, b) {
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(`tse-v1:${String(a)}`)),
    crypto.subtle.digest("SHA-256", enc.encode(`tse-v1:${String(b)}`)),
  ]);
  const ua = new Uint8Array(da);
  const ub = new Uint8Array(db);
  let diff = String(a).length === String(b).length ? 0 : 1;
  for (let i = 0; i < ua.length; i++) {
    diff |= ua[i] ^ ub[i];
  }
  return diff === 0;
}

async function verifyOwnerWaitlistAuth(request, env) {
  const rawAuth = String(request.headers.get("authorization") || "").trim();
  if (!rawAuth) {
    return { provided: false, valid: false };
  }
  const m = /^Bearer\s+([A-Za-z0-9._~+/-]{20,256})$/i.exec(rawAuth);
  if (!m) {
    return { provided: true, valid: false };
  }
  const candidate = m[1].trim();
  const expected = String(env.STATS_OWNER_AUTH_TOKEN || "").trim();
  if (!expected) {
    return { provided: true, valid: false };
  }
  const ok = await timingSafeEqualStr(candidate, expected);
  return { provided: true, valid: ok };
}

const SANGHA_LATEST_RELEASE_URL = "https://releases.btribble.com/latest";
const SANGHA_RELEASES_PAGE_URL = "https://releases.btribble.com/";
const SANGHA_IOS_TESTFLIGHT_URL = "https://testflight.apple.com/join/7U3ZHuk9";
const WORKER_PUBLIC_ORIGIN = "https://music-map-events.billtribble.workers.dev";
const UNSUB_TOKEN_RE = /^[a-f0-9]{16,64}$/i;

const UNSUB_LIST_META = {
  sangha: { table: "sangha_waitlist", label: "Sangha Looper", home: "https://sangha.btribble.com/" },
  groove: { table: "groove_explorer_waitlist", label: "Groove Explorer", home: "https://groove.btribble.com/" },
  mailing: { table: "gigs_list", label: "Bill Tribble updates", home: "https://billtribble.com/" },
};

function buildUnsubscribeUrl(listKey, token) {
  const cleanTok = String(token || "").trim();
  if (!UNSUB_TOKEN_RE.test(cleanTok)) return "";
  const key = Object.prototype.hasOwnProperty.call(UNSUB_LIST_META, listKey) ? listKey : "sangha";
  return `${WORKER_PUBLIC_ORIGIN}/api/unsubscribe?list=${encodeURIComponent(key)}&token=${encodeURIComponent(cleanTok)}`;
}

function renderUnsubscribeHtml(title, bodyHtml, homeUrl) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex" />
  <title>${escHtml(title)}</title>
  <style>
    body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #0d0e14; color: #f2f4f8; font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; padding: 24px; }
    .card { max-width: 440px; width: 100%; background: #161822; border: 1px solid rgba(255,255,255,0.08); border-radius: 16px; padding: 28px; }
    h1 { margin: 0 0 10px; font-size: 20px; font-weight: 600; }
    p { margin: 0 0 20px; font-size: 14px; line-height: 1.55; color: #b4bccb; }
    button { appearance: none; border: 0; border-radius: 999px; background: #57dee3; color: #0a0c10; font-family: inherit; font-size: 14px; font-weight: 600; padding: 11px 22px; cursor: pointer; }
    button:hover { opacity: 0.92; }
    a { color: #57dee3; text-decoration: none; font-size: 14px; }
    a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <main class="card">
    <h1>${escHtml(title)}</h1>
    ${bodyHtml}
    ${homeUrl ? `<p style="margin-top:20px;margin-bottom:0"><a href="${escHtml(homeUrl)}">&larr; Back to site</a></p>` : ""}
  </main>
</body>
</html>`;
}

async function handleUnsubscribeRequest(request, url, env) {
  let listParam = String(url.searchParams.get("list") || "").trim().toLowerCase();
  let token = String(url.searchParams.get("token") || "").trim();

  if (request.method === "POST") {
    const ct = String(request.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("application/x-www-form-urlencoded")) {
      const formText = await request.text().catch(() => "");
      const params = new URLSearchParams(formText);
      if (!listParam && params.get("list")) listParam = String(params.get("list")).trim().toLowerCase();
      if (!token && params.get("token")) token = String(params.get("token")).trim();
    }
  }

  const wantsJson = String(request.headers.get("accept") || "").includes("application/json");
  const htmlHeaders = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  };

  if (!UNSUB_TOKEN_RE.test(token)) {
    if (wantsJson) return jsonResponse({ ok: false, error: "Invalid unsubscribe token" }, 400);
    return new Response(
      renderUnsubscribeHtml(
        "Link not valid",
        "<p>This unsubscribe link is missing or no longer valid.</p>",
        "https://sangha.btribble.com/"
      ),
      { status: 400, headers: htmlHeaders }
    );
  }

  const candidateKeys = Object.prototype.hasOwnProperty.call(UNSUB_LIST_META, listParam)
    ? [listParam]
    : ["sangha", "groove", "mailing"];

  let matchedKey = null;
  for (const key of candidateKeys) {
    const meta = UNSUB_LIST_META[key];
    const row = await env.DB.prepare(`SELECT id FROM ${meta.table} WHERE unsubscribe_token = ? LIMIT 1`)
      .bind(token)
      .first();
    if (row) {
      matchedKey = key;
      break;
    }
  }

  if (request.method === "GET") {
    if (!matchedKey) {
      return new Response(
        renderUnsubscribeHtml(
          "Already unsubscribed",
          "<p>You're already unsubscribed (or this link is no longer active).</p>",
          (UNSUB_LIST_META[listParam] && UNSUB_LIST_META[listParam].home) || "https://sangha.btribble.com/"
        ),
        { status: 200, headers: htmlHeaders }
      );
    }
    const meta = UNSUB_LIST_META[matchedKey];
    const bodyHtml = `<p>Stop receiving email updates about ${escHtml(meta.label)}?</p>
<form method="POST" action="/api/unsubscribe">
  <input type="hidden" name="list" value="${escHtml(matchedKey)}" />
  <input type="hidden" name="token" value="${escHtml(token)}" />
  <button type="submit">Unsubscribe</button>
</form>`;
    return new Response(renderUnsubscribeHtml(`Unsubscribe from ${meta.label}`, bodyHtml, meta.home), {
      status: 200,
      headers: htmlHeaders,
    });
  }

  // POST: delete matching row (handles both confirmation button and RFC 8058 one-click clients)
  let deleted = false;
  let targetMeta = UNSUB_LIST_META[listParam] || UNSUB_LIST_META.sangha;
  if (matchedKey) {
    targetMeta = UNSUB_LIST_META[matchedKey];
    await env.DB.prepare(`DELETE FROM ${targetMeta.table} WHERE unsubscribe_token = ?`).bind(token).run();
    deleted = true;
  }

  if (wantsJson) {
    return jsonResponse({ ok: true, unsubscribed: true, removed: deleted }, 200);
  }
  return new Response(
    renderUnsubscribeHtml(
      "You've been unsubscribed",
      `<p>We won't email you about ${escHtml(targetMeta.label)} again.</p>`,
      targetMeta.home
    ),
    { status: 200, headers: htmlHeaders }
  );
}

async function sendSanghaDownloadLinkEmail(emailRaw, platform, env, unsubscribeToken = "") {
  if (!emailRaw) return false;

  const fromMailbox = stripCrLf(
    (env && (env.SANGHA_FROM_EMAIL || env.NOTIFY_FROM_EMAIL)) ||
      `noreply@${(env && env.EMAIL_DOMAIN) || "alerts.billtribble.com"}`,
    160
  );
  const cfFrom = stripCrLf(
    (env && env.NOTIFY_FROM_EMAIL) ||
      `noreply@${(env && env.EMAIL_DOMAIN) || "alerts.billtribble.com"}`,
    160
  ).replace(/^.*<|>$/g, "");
  const replyTo = stripCrLf((env && env.NOTIFY_TO_EMAIL) || "bill@btribble.com", 160);
  const unsubscribeUrl = buildUnsubscribeUrl("sangha", unsubscribeToken);
  const unsubText = unsubscribeUrl
    ? `\n\nDon't want updates about Sangha Looper? Unsubscribe: ${unsubscribeUrl}`
    : "";
  const unsubHtml = unsubscribeUrl
    ? `\n  <p style="font-size:11px;color:#888;margin-top:20px">You received this because you requested Sangha Looper updates. <a href="${unsubscribeUrl}" style="color:#888;text-decoration:underline">Unsubscribe</a></p>`
    : "";
  const logoHeaderHtml = `\n  <div style="margin:0 0 18px"><a href="https://sangha.btribble.com/" style="text-decoration:none;color:#1d1d1f;display:inline-block"><img src="https://sangha.btribble.com/assets/sangha-logo.png" alt="Sangha Looper" width="44" height="44" style="display:inline-block;vertical-align:middle;border:0;border-radius:10px;width:44px;height:44px"><span style="display:inline-block;vertical-align:middle;margin-left:10px;font-size:17px;font-weight:600;letter-spacing:-0.01em;color:#1d1d1f">Sangha Looper</span></a></div>`;
  const normPlatform = String(platform || "").trim().toLowerCase();
  const isIos = normPlatform === "ios";
  const isNonMac = normPlatform && normPlatform !== "macos" && VALID_SANGHA_PLATFORMS.has(normPlatform);
  const platformLabel = isNonMac ? VALID_SANGHA_PLATFORMS.get(normPlatform) : "macOS";

  let subject;
  let text;
  let html;

  if (isIos) {
    subject = "Your Sangha Looper iOS beta link";
    text = [
      "Hi there,",
      "",
      "Thanks for trying out Sangha Looper on iOS!",
      "",
      "Here's your TestFlight invite link (open it on your iPhone or iPad with Apple's free TestFlight app):",
      "",
      SANGHA_IOS_TESTFLIGHT_URL,
      "",
      "This is my first self-released music software, and I'm really glad to have you on board. I'd love to hear where you are in the world and a bit about your music making — plus any links you can share if you feel inclined!",
      "",
      "Feel free to just reply to this email with any thoughts, questions, or bug reports.",
      "",
      "Warmly,",
      "",
      "Bill.",
      "",
      "-------",
      "",
      "My own music and other projects - billtribble.com",
    ].join("\n") + unsubText;

    html = `<div style="font-family:Inter,system-ui,-apple-system,sans-serif;line-height:1.6;color:#1d1d1f;max-width:560px">${logoHeaderHtml}
  <p>Hi there,</p>
  <p>Thanks for trying out Sangha Looper on iOS!</p>
  <p>Here's your TestFlight invite link (open it on your iPhone or iPad with Apple's free TestFlight app):</p>
  <p><a href="${SANGHA_IOS_TESTFLIGHT_URL}" style="color:#008489;font-weight:600">${SANGHA_IOS_TESTFLIGHT_URL}</a></p>
  <p>This is my first self-released music software, and I'm really glad to have you on board. I'd love to hear where you are in the world and a bit about your music making — plus any links you can share if you feel inclined!</p>
  <p>Feel free to just reply to this email with any thoughts, questions, or bug reports.</p>
  <p>Warmly,</p>
  <p>Bill.</p>
  <p style="color:#888;margin:18px 0 8px">-------</p>
  <p style="font-size:13px;color:#555">My own music and other projects - <a href="https://billtribble.com" style="color:#008489">billtribble.com</a></p>${unsubHtml}
</div>`;
  } else if (isNonMac) {
    const platArticle = /^[aeiou]/i.test(platformLabel) ? "an" : "a";
    subject = `Sangha Looper for ${platformLabel} — you're on the list`;
    text = [
      "Hi there,",
      "",
      "Thanks for your interest in Sangha Looper!",
      "",
      `I've noted that you want to loop on ${platformLabel} — right now Sangha is available on macOS and iOS (TestFlight), and seeing which platforms people ask for helps me decide what to build next. I'll email you as soon as ${platArticle} ${platformLabel} version is ready.`,
      "",
      `(If you ever want to try it on a Mac in the meantime, the macOS releases live at ${SANGHA_RELEASES_PAGE_URL}.)`,
      "",
      "I'd love to hear where you are in the world and a bit about your music making — plus any links you can share if you feel inclined!",
      "",
      "Please do get in touch.",
      "",
      "Warmly,",
      "",
      "Bill.",
      "",
      "-------",
      "",
      "My own music and other projects - billtribble.com",
    ].join("\n") + unsubText;

    html = `<div style="font-family:Inter,system-ui,-apple-system,sans-serif;line-height:1.6;color:#1d1d1f;max-width:560px">${logoHeaderHtml}
  <p>Hi there,</p>
  <p>Thanks for your interest in Sangha Looper!</p>
  <p>I've noted that you want to loop on ${escHtml(platformLabel)} — right now Sangha is available on macOS and iOS (TestFlight), and seeing which platforms people ask for helps me decide what to build next. I'll email you as soon as ${platArticle} ${escHtml(platformLabel)} version is ready.</p>
  <p>(If you ever want to try it on a Mac in the meantime, the macOS releases live at <a href="${SANGHA_RELEASES_PAGE_URL}" style="color:#008489">${SANGHA_RELEASES_PAGE_URL}</a>.)</p>
  <p>I'd love to hear where you are in the world and a bit about your music making — plus any links you can share if you feel inclined!</p>
  <p>Please do get in touch.</p>
  <p>Warmly,</p>
  <p>Bill.</p>
  <p style="color:#888;margin:18px 0 8px">-------</p>
  <p style="font-size:13px;color:#555">My own music and other projects - <a href="https://billtribble.com" style="color:#008489">billtribble.com</a></p>${unsubHtml}
</div>`;
  } else {
    subject = "Your copy of Sangha Looper";
    text = [
      "Hi there,",
      "",
      "Thanks for trying out Sangha Looper!",
      "",
      "You can grab the latest macOS release here:",
      "",
      SANGHA_RELEASES_PAGE_URL,
      "",
      "This is my first self-released music software, and I'm really glad to have you on board. I'd love to hear where you are in the world and a bit about your music making — plus any links you can share if you feel inclined!",
      "",
      "Feel free to just reply to this email with any thoughts, questions, or bug reports.",
      "",
      "Warmly,",
      "",
      "Bill.",
      "",
      "-------",
      "",
      "My own music and other projects - billtribble.com",
    ].join("\n") + unsubText;

    html = `<div style="font-family:Inter,system-ui,-apple-system,sans-serif;line-height:1.6;color:#1d1d1f;max-width:560px">${logoHeaderHtml}
  <p>Hi there,</p>
  <p>Thanks for trying out Sangha Looper!</p>
  <p>You can grab the latest macOS release here:</p>
  <p><a href="${SANGHA_RELEASES_PAGE_URL}" style="color:#008489;font-weight:600">${SANGHA_RELEASES_PAGE_URL}</a></p>
  <p>This is my first self-released music software, and I'm really glad to have you on board. I'd love to hear where you are in the world and a bit about your music making — plus any links you can share if you feel inclined!</p>
  <p>Feel free to just reply to this email with any thoughts, questions, or bug reports.</p>
  <p>Warmly,</p>
  <p>Bill.</p>
  <p style="color:#888;margin:18px 0 8px">-------</p>
  <p style="font-size:13px;color:#555">My own music and other projects - <a href="https://billtribble.com" style="color:#008489">billtribble.com</a></p>${unsubHtml}
</div>`;
  }

  // Primary transport: Resend API if configured (supports arbitrary external recipients)
  const apiKey = String((env && env.RESEND_API_KEY) || "").trim();
  if (apiKey) {
    try {
      const payload = { from: fromMailbox, to: [emailRaw], subject, text, html };
      if (replyTo) payload.reply_to = replyTo;
      if (unsubscribeUrl) {
        payload.headers = {
          "List-Unsubscribe": `<${unsubscribeUrl}>`,
          "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        };
      }
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });
      if (res.ok) return true;
      const errBody = await res.text().catch(() => "");
      console.error("[sangha-welcome-email] resend failed:", res.status, errBody.slice(0, 200));
    } catch (err) {
      console.error("[sangha-welcome-email] resend failed:", String((err && err.message) || err));
    }
  }

  // Fallback transport: Cloudflare Email Sending native binding (verified sender domain alerts.billtribble.com)
  if (env && env.EMAIL && typeof env.EMAIL.send === "function") {
    try {
      const { EmailMessage } = await import("cloudflare:email");
      const rawMime = buildMimeMessage({
        from: `Bill Tribble <${cfFrom}>`,
        to: emailRaw,
        replyTo,
        subject,
        text,
        html,
        unsubscribeUrl,
      });
      await env.EMAIL.send(new EmailMessage(cfFrom, emailRaw, rawMime));
      return true;
    } catch (err) {
      console.error("[sangha-welcome-email] cf_email failed:", String((err && err.message) || err));
    }
  }
  return false;
}

function buildSanghaWaitlistEmail(rec) {
  const ownerPrefix = rec.is_owner ? "[Owner test] " : "";
  const subject = `${ownerPrefix}✉ Sangha early access: ${rec.email_raw}`;
  const headline = `${ownerPrefix}New Sangha Looper early-access signup`;
  const deepLink = "https://sangha.btribble.com/#early-access";
  const statsUrl = "https://lab.btribble.com/stats/";
  const platformLabel = rec.platform
    ? VALID_SANGHA_PLATFORMS.get(rec.platform) || rec.platform
    : "Not selected";
  const replyMailtoHref = `mailto:${encodeURIComponent(rec.email_raw)}?subject=${encodeURIComponent(
    "Sangha Looper — Early Access"
  )}`;

  const text = [
    headline,
    `Subscriber: ${rec.email_raw}`,
    `Platform preference: ${platformLabel}`,
    `Audience: ${rec.is_owner ? "Owner test (is_owner=1)" : "Visitor"}`,
    `Source: ${rec.source}`,
    `Visitor waitlist total: ${rec.visitor_total}`,
    `Country / Time: ${rec.country || "Unknown"} · ${rec.created_at}`,
    `Stats: ${statsUrl}`,
  ].join("\n");

  const html = `<div style="font-family:Inter,system-ui,sans-serif;line-height:1.5;color:#1d1d1f">
    <h2 style="margin:0 0 12px">${escHtml(headline)}</h2>
    <p><strong>Subscriber:</strong> <a href="${escHtml(replyMailtoHref)}">${escHtml(rec.email_raw)}</a></p>
    <p><strong>Platform preference:</strong> ${escHtml(platformLabel)}</p>
    <p><strong>Audience:</strong> ${escHtml(rec.is_owner ? "Owner test (excluded from Visitor stats)" : "Visitor")}</p>
    <p><strong>Visitor waitlist:</strong> ${Number(rec.visitor_total || 0)}</p>
    <p><strong>Country · Time:</strong> ${escHtml(rec.country || "Unknown")} · ${escHtml(rec.created_at)}</p>
    <p><a href="${escHtml(statsUrl)}">Open /stats/ Waitlist</a> · <a href="${escHtml(deepLink)}">Open Sangha Looper</a></p>
  </div>`;

  return {
    dispatchEventType: "sangha_waitlist",
    subject,
    headline,
    deepLink,
    statsUrl,
    replyTo: rec.email_raw,
    replyMailtoHref,
    text,
    html,
    meta: {
      event_type: "sangha_waitlist",
      email: rec.email_raw,
      platform: rec.platform || "",
      platform_label: platformLabel,
      source: rec.source || "sangha-looper",
      country: rec.country || "",
      is_owner: rec.is_owner ? 1 : 0,
      visitor_total: Number(rec.visitor_total || 0),
      created_at: rec.created_at,
    },
  };
}

function getD1Changes(runRes) {
  if (!runRes) return 0;
  if (runRes.meta && typeof runRes.meta.changes === "number") {
    return runRes.meta.changes;
  }
  if (typeof runRes.changes === "number") {
    return runRes.changes;
  }
  return 0;
}

async function claimAndNotifySanghaWaitlistRow(emailNorm, env, opts = {}) {
  const nowDate = getNowDate(env, opts.nowMs);
  const nowMs = nowDate.getTime();
  const claimedIso = toIsoSec(nowDate);
  const requireDueWindow = opts.requireDueWindow !== false;

  let claimRes;
  if (requireDueWindow) {
    const settleCutoffIso = toIsoSec(new Date(nowMs - SANGHA_PLATFORM_SETTLE_SEC * 1000));
    const fiveMinCutoffIso = toIsoSec(new Date(nowMs - SANGHA_DEFERRED_NOTIFY_SEC * 1000));
    claimRes = await env.DB.prepare(
      `UPDATE sangha_waitlist
       SET notified_at = ?
       WHERE email_norm = ?
         AND notified_at IS NULL
         AND (
           (COALESCE(platform, '') != '' AND updated_at <= ?)
           OR created_at <= ?
         )`
    )
      .bind(claimedIso, emailNorm, settleCutoffIso, fiveMinCutoffIso)
      .run();
  } else {
    claimRes = await env.DB.prepare(
      `UPDATE sangha_waitlist
       SET notified_at = ?
       WHERE email_norm = ?
         AND notified_at IS NULL`
    )
      .bind(claimedIso, emailNorm)
      .run();
  }

  if (getD1Changes(claimRes) <= 0) {
    return { claimed: false, delivered: false };
  }

  const [row, totalRow] = await Promise.all([
    env.DB.prepare(
      `SELECT id, email_norm, email_raw, platform, source, country, is_owner, created_at
       FROM sangha_waitlist
       WHERE email_norm = ?
       LIMIT 1`
    )
      .bind(emailNorm)
      .first(),
    env.DB.prepare(`SELECT COUNT(*) AS cnt FROM sangha_waitlist WHERE is_owner = 0`).first(),
  ]);

  if (!row) {
    return { claimed: true, delivered: false };
  }

  const rec = {
    email_norm: row.email_norm,
    email_raw: row.email_raw,
    platform: row.platform || "",
    source: row.source || "sangha-looper",
    country: row.country || "",
    is_owner: Number(row.is_owner || 0),
    visitor_total: Number((totalRow && totalRow.cnt) || 0),
    created_at: row.created_at,
  };

  let deliveryStatus = "";
  let didDeliver = false;
  let platformLabel = "Not selected";
  try {
    const mail = buildSanghaWaitlistEmail(rec);
    platformLabel = mail.meta.platform_label;
    deliveryStatus = await deliverEmailPayload(mail, env);
    didDeliver = isSuccessfulDelivery(deliveryStatus);
    if (env.DEV_OUTBOX_ENABLED === "1") {
      devOutbox.push({
        suppressed: false,
        did_deliver: didDeliver,
        delivery_status: deliveryStatus,
        event_type: "sangha_waitlist",
        email: rec.email_raw,
        platform: rec.platform || null,
        platform_label: platformLabel,
        is_owner: rec.is_owner ? 1 : 0,
        subject: mail.subject,
        created_at: rec.created_at,
      });
      if (devOutbox.length > 100) devOutbox.shift();
    }
  } catch (err) {
    deliveryStatus = `exception:${String(err && err.message ? err.message : err).slice(0, 80)}`;
    didDeliver = false;
  }

  if (!didDeliver) {
    await env.DB.prepare(
      `UPDATE sangha_waitlist SET notified_at = NULL WHERE email_norm = ? AND notified_at = ?`
    )
      .bind(emailNorm, claimedIso)
      .run();
    return { claimed: true, delivered: false, deliveryStatus };
  }

  return { claimed: true, delivered: true, deliveryStatus, platform_label: platformLabel };
}

async function flushDueSanghaWaitlistNotifications(env, nowOverrideMs) {
  if (!env || !env.DB) return { checked: 0, sent: 0, failed: 0 };
  await ensureSchema(env.DB);

  const nowDate = getNowDate(env, nowOverrideMs);
  const nowMs = nowDate.getTime();
  const settleCutoffIso = toIsoSec(new Date(nowMs - SANGHA_PLATFORM_SETTLE_SEC * 1000));
  const fiveMinCutoffIso = toIsoSec(new Date(nowMs - SANGHA_DEFERRED_NOTIFY_SEC * 1000));

  const dueRes = await env.DB.prepare(
    `SELECT email_norm
     FROM sangha_waitlist
     WHERE notified_at IS NULL
       AND (
         (COALESCE(platform, '') != '' AND updated_at <= ?)
         OR created_at <= ?
       )
     ORDER BY created_at ASC, id ASC
     LIMIT ?`
  )
    .bind(settleCutoffIso, fiveMinCutoffIso, SANGHA_FLUSH_BATCH_LIMIT)
    .all();

  const candidates = (dueRes && dueRes.results) || [];
  let sent = 0;
  let failed = 0;
  for (const row of candidates) {
    if (!row || !row.email_norm) continue;
    const res = await claimAndNotifySanghaWaitlistRow(row.email_norm, env, {
      nowMs,
      requireDueWindow: true,
    });
    if (res.delivered) {
      sent++;
    } else if (res.claimed) {
      failed++;
    }
  }
  return { checked: candidates.length, sent, failed };
}

function scheduleSanghaWaitlistFlush(env, ctx) {
  const work = flushDueSanghaWaitlistNotifications(env).catch(() => {});
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(work);
  }
  return work;
}

async function handlePostSanghaInterest(request, env, ctx, corsHeaders) {
  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > 4096) {
    return jsonResponse({ ok: false, error: "Payload too large" }, 413, corsHeaders);
  }

  let body;
  try {
    const rawText = await request.text();
    if (rawText.length > 4096) {
      return jsonResponse({ ok: false, error: "Payload too large" }, 413, corsHeaders);
    }
    body = JSON.parse(rawText);
  } catch (_) {
    return jsonResponse({ ok: false, error: "Invalid JSON body" }, 400, corsHeaders);
  }

  // Silently 200-drop bots filling hidden honeypot fields
  const honeypot = stripCrLf((body && (body.website || body.company)) || "", 200);
  if (honeypot) {
    return jsonResponse(
      { ok: true, status: "created", signup_token: randomHexToken(16), platform: null },
      200,
      corsHeaders
    );
  }

  const emailRaw = stripCrLf((body && body.email) || "", 254);
  const emailNorm = emailRaw.toLowerCase();
  const domainPart = emailNorm.split("@")[1] || "";
  if (
    !emailNorm ||
    emailNorm.length > 254 ||
    !SANGHA_EMAIL_RE.test(emailNorm) ||
    domainPart.includes("..") ||
    domainPart.startsWith(".") ||
    domainPart.endsWith(".")
  ) {
    return jsonResponse({ ok: false, error: "Please enter a valid email address." }, 400, corsHeaders);
  }

  const nowDate = getNowDate(env);
  const nowEpoch = Math.floor(nowDate.getTime() / 1000);
  const nowIso = toIsoSec(nowDate);

  const rawSignupToken = stripCrLf((body && body.signup_token) || "", 128);
  const rawPlatform = stripCrLf((body && body.platform) || "", 32).toLowerCase();

  // Step 2: Progressive 1-tap platform chip update gated by Step-1 capability signup_token
  if (rawSignupToken) {
    if (!SANGHA_SIGNUP_TOKEN_RE.test(rawSignupToken)) {
      return jsonResponse({ ok: false, error: "Invalid signup token" }, 403, corsHeaders);
    }
    if (!rawPlatform || !VALID_SANGHA_PLATFORMS.has(rawPlatform)) {
      return jsonResponse({ ok: false, error: "Invalid platform selection" }, 400, corsHeaders);
    }

    const row = await env.DB.prepare(
      `SELECT id, platform, signup_token_hash, signup_token_expires_at
       FROM sangha_waitlist
       WHERE email_norm = ?
       LIMIT 1`
    )
      .bind(emailNorm)
      .first();

    if (!row || !row.signup_token_hash || nowEpoch > Number(row.signup_token_expires_at || 0)) {
      return jsonResponse(
        { ok: false, error: "Signup session expired. Please submit your email again." },
        403,
        corsHeaders
      );
    }

    const storedHashStr = String(row.signup_token_hash);
    const isFillOnly = storedHashStr.startsWith("fillonly:");
    const expectedHex = isFillOnly ? storedHashStr.slice("fillonly:".length) : storedHashStr;
    const candidateHex = await sha256Hex(`sangha-signup-tok-v1:${rawSignupToken.toLowerCase()}`, 64);
    const tokenOk = await timingSafeEqualStr(candidateHex, expectedHex);
    if (!tokenOk) {
      return jsonResponse(
        { ok: false, error: "Signup session expired. Please submit your email again." },
        403,
        corsHeaders
      );
    }

    // Never overwrite an already-saved platform from a duplicate email submission; never send a 2nd email
    if (!isFillOnly || !row.platform) {
      await env.DB.prepare(`UPDATE sangha_waitlist SET platform = ?, updated_at = ? WHERE id = ?`)
        .bind(rawPlatform, nowIso, row.id)
        .run();
    }

    scheduleSanghaWaitlistFlush(env, ctx);

    return jsonResponse(
      {
        ok: true,
        status: "updated",
        platform: rawPlatform,
        platform_label: VALID_SANGHA_PLATFORMS.get(rawPlatform),
      },
      200,
      corsHeaders
    );
  }

  // Step 1: Initial email capture
  let initialPlatform = null;
  if (rawPlatform) {
    if (!VALID_SANGHA_PLATFORMS.has(rawPlatform)) {
      return jsonResponse({ ok: false, error: "Invalid platform selection" }, 400, corsHeaders);
    }
    initialPlatform = rawPlatform;
  }

  const source = stripCrLf((body && body.source) || "sangha-looper", 64) || "sangha-looper";
  const ipRaw = request.headers.get("cf-connecting-ip") || "0.0.0.0";
  const salt = String(env.IP_HASH_SALT || "btmm-d1-default-salt-v1");
  const ipHash = await sha256Hex(`${salt}:ip:${ipRaw}`, 20);

  let sessionHash = stripCrLf((body && body.session_hash) || "", 64).toLowerCase();
  let fallbackSessHash = "";
  const rawSeed = stripCrLf((body && (body.session_id || body.visitor_seed)) || "", 128);
  if (rawSeed && VISITOR_SEED_RE.test(rawSeed)) {
    const domainInput = `btmm-session-v1:${rawSeed}`;
    sessionHash = (await sha256Hex(domainInput, 24)).toLowerCase();
    fallbackSessHash = fallbackHash24(domainInput).toLowerCase();
  } else if (!SESSION_HASH_RE.test(sessionHash)) {
    const ua = request.headers.get("user-agent") || "";
    sessionHash = await sha256Hex(`${salt}:sess:${ipRaw}:${ua}`, 24);
  }

  const cfCountry = stripCrLf(
    (request.cf && request.cf.country) || request.headers.get("cf-ipcountry") || "",
    8
  ).toUpperCase();
  const country = cfCountry && cfCountry !== "XX" ? cfCountry : "";

  const enrolledOwnerRow = fallbackSessHash
    ? await env.DB.prepare(
        `SELECT 1 AS ok FROM music_map_owner_sessions WHERE session_hash IN (?, ?) LIMIT 1`
      )
        .bind(sessionHash, fallbackSessHash)
        .first()
    : await env.DB.prepare(
        `SELECT 1 AS ok FROM music_map_owner_sessions WHERE session_hash = ? LIMIT 1`
      )
        .bind(sessionHash)
        .first();

  const clientOwnerFlag =
    body && (body.is_owner === true || body.is_owner === 1 || body.is_owner === "1");
  const isOwnerEmail =
    emailNorm === "bill@btribble.com" ||
    emailNorm === "billinfant@gmail.com" ||
    /^bill\+[^@]+@btribble\.com$/.test(emailNorm) ||
    /^billinfant\+[^@]+@gmail\.com$/.test(emailNorm);
  const isOwnerVal = clientOwnerFlag || Boolean(enrolledOwnerRow) || isOwnerEmail ? 1 : 0;

  const existing = await env.DB.prepare(
    `SELECT id, platform, is_owner, unsubscribe_token, updated_at, notified_at FROM sangha_waitlist WHERE email_norm = ? LIMIT 1`
  )
    .bind(emailNorm)
    .first();

  const signupToken = randomHexToken(16);
  const rawTokHash = await sha256Hex(`sangha-signup-tok-v1:${signupToken}`, 64);
  const expiresAt = nowEpoch + SANGHA_SIGNUP_TOKEN_TTL_SEC;

  if (existing) {
    // Duplicate email: never fire a duplicate owner notification or leak prior platform; guard existing platform with fillonly.
    // For iOS TestFlight, still email the invite link (rate-limited per IP) so prior macOS / iOS waitlist signups get it immediately.
    const storedHash = existing.platform ? `fillonly:${rawTokHash}` : rawTokHash;
    const nextIsOwner = Number(existing.is_owner || 0) === 1 || isOwnerVal === 1 ? 1 : 0;
    const nextPlatform = existing.platform || initialPlatform || null;
    let welcomeEmailSent = false;

    if (initialPlatform === "ios") {
      const oneHourAgoIso = new Date(nowDate.getTime() - 3600 * 1000)
        .toISOString()
        .replace(/\.\d{3}Z$/, "Z");
      const rateRow = await env.DB.prepare(
        `SELECT COUNT(*) AS cnt FROM sangha_waitlist WHERE ip_hash = ? AND updated_at >= ?`
      )
        .bind(ipHash, oneHourAgoIso)
        .first();
      if (Number((rateRow && rateRow.cnt) || 0) >= SANGHA_IP_HOURLY_SIGNUP_CAP) {
        return jsonResponse(
          { ok: false, error: "Too many requests from this network. Please try again later." },
          429,
          corsHeaders
        );
      }
      welcomeEmailSent = await sendSanghaDownloadLinkEmail(emailRaw, "ios", env, existing.unsubscribe_token);
    }

    const nextUpdatedAt =
      nextPlatform !== (existing.platform || null) || initialPlatform === "ios"
        ? nowIso
        : existing.updated_at || nowIso;
    await env.DB.prepare(
      `UPDATE sangha_waitlist
       SET platform = ?, is_owner = ?, signup_token_hash = ?, signup_token_expires_at = ?, updated_at = ?
       WHERE id = ?`
    )
      .bind(nextPlatform, nextIsOwner, storedHash, expiresAt, nextUpdatedAt, existing.id)
      .run();

    scheduleSanghaWaitlistFlush(env, ctx);

    return jsonResponse(
      {
        ok: true,
        status: "created",
        signup_token: signupToken,
        platform: null,
        download_url: SANGHA_LATEST_RELEASE_URL,
        welcome_email_sent: welcomeEmailSent,
      },
      200,
      corsHeaders
    );
  }

  // Per-IP rate limit on new waitlist signups (max 5/hr per hashed IP)
  const oneHourAgoIso = new Date(nowDate.getTime() - 3600 * 1000)
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z");
  const rateRow = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM sangha_waitlist WHERE ip_hash = ? AND created_at >= ?`
  )
    .bind(ipHash, oneHourAgoIso)
    .first();
  if (Number((rateRow && rateRow.cnt) || 0) >= SANGHA_IP_HOURLY_SIGNUP_CAP) {
    return jsonResponse(
      { ok: false, error: "Too many signups from this network. Please try again later." },
      429,
      corsHeaders
    );
  }

  const unsubscribeToken = randomHexToken(16);
  await env.DB.prepare(
    `INSERT INTO sangha_waitlist (
       email_norm, email_raw, platform, source, session_hash, ip_hash, country,
       is_owner, unsubscribe_token, signup_token_hash, signup_token_expires_at,
       created_at, updated_at, notified_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
  )
    .bind(
      emailNorm,
      emailRaw,
      initialPlatform,
      source,
      sessionHash,
      ipHash,
      country,
      isOwnerVal,
      unsubscribeToken,
      rawTokHash,
      expiresAt,
      nowIso,
      nowIso
    )
    .run();

  // Hold notification while platform is empty (waits for Step-2 30s settle or 5-min Cron expiry);
  // if a single-shot caller supplied a valid platform up front, claim & send atomically.
  if (initialPlatform) {
    const immediateTask = claimAndNotifySanghaWaitlistRow(emailNorm, env, {
      nowMs: nowDate.getTime(),
      requireDueWindow: false,
    }).catch(() => {});
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(immediateTask);
    } else {
      await immediateTask;
    }
  }
  scheduleSanghaWaitlistFlush(env, ctx);

  const welcomeEmailSent = await sendSanghaDownloadLinkEmail(emailRaw, initialPlatform, env, unsubscribeToken);

  return jsonResponse(
    {
      ok: true,
      status: "created",
      signup_token: signupToken,
      platform: initialPlatform,
      download_url: SANGHA_LATEST_RELEASE_URL,
      welcome_email_sent: welcomeEmailSent,
    },
    200,
    corsHeaders
  );
}

function emptyPlatformCounts() {
  return { macos: 0, windows: 0, ios: 0, android: 0, unspecified: 0 };
}

function accumulatePlatformCounts(rows) {
  const out = emptyPlatformCounts();
  for (const r of rows || []) {
    const rawKey = String((r && r.platform) || "").toLowerCase();
    const cnt = Number((r && r.cnt) || 0);
    if (Object.prototype.hasOwnProperty.call(out, rawKey) && rawKey !== "unspecified") {
      out[rawKey] += cnt;
    } else {
      out.unspecified += cnt;
    }
  }
  return out;
}

const WAITLIST_CLICK_IP_HOURLY_CAP = 60;
const WAITLIST_CLICK_BUTTON_ID_RE = /^[a-zA-Z0-9_.:-]{0,64}$/;

function normalizeWaitlistClickProduct(raw) {
  const val = String(raw || "").trim().toLowerCase();
  if (val === "groove_explorer" || val === "groove-explorer") return "groove_explorer";
  if (val === "sangha" || val === "sangha-looper" || val === "sangha_looper") return "sangha";
  return "";
}

function computeWaitlistConversionRate(signups, clicks) {
  const s = Number(signups || 0);
  const c = Number(clicks || 0);
  if (!Number.isFinite(c) || c <= 0 || !Number.isFinite(s) || s < 0) return null;
  return Math.round((s / c) * 1000) / 10;
}

async function queryWaitlistClickCounts(db, product, isOwnerVal, rangeKey, sinceIso) {
  const [totalRow, winRow] = await Promise.all([
    db
      .prepare(`SELECT COUNT(*) AS cnt FROM waitlist_button_clicks WHERE product = ? AND is_owner = ?`)
      .bind(product, isOwnerVal)
      .first(),
    rangeKey === "all"
      ? Promise.resolve(null)
      : db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM waitlist_button_clicks WHERE product = ? AND is_owner = ? AND created_at >= ?`
          )
          .bind(product, isOwnerVal, sinceIso)
          .first(),
  ]);
  const clicksTotal = Number((totalRow && totalRow.cnt) || 0);
  const clicksWindow = rangeKey === "all" ? clicksTotal : Number((winRow && winRow.cnt) || 0);
  return { clicksTotal, clicksWindow };
}

async function handlePostWaitlistClick(request, env, corsHeaders) {
  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > 2048) {
    return jsonResponse({ ok: false, error: "Payload too large" }, 413, corsHeaders);
  }

  let body;
  try {
    const rawText = await request.text();
    if (!rawText || rawText.length > 2048) {
      return jsonResponse({ ok: false, error: "Invalid payload size" }, 400, corsHeaders);
    }
    body = JSON.parse(rawText);
  } catch (_) {
    return jsonResponse({ ok: false, error: "Invalid JSON body" }, 400, corsHeaders);
  }

  const ua = request.headers.get("user-agent") || "";
  const allowLocalTestBot =
    (env.ALLOW_LOCALHOST_ORIGIN === "1" || env.DEV_OUTBOX_ENABLED === "1") &&
    Boolean(body && body.allow_test_bot === true);
  if (BOT_UA_RE.test(ua) && !allowLocalTestBot) {
    return jsonResponse({ ok: true, ignored: "bot" }, 200, corsHeaders);
  }

  const product = normalizeWaitlistClickProduct(body && body.product);
  if (!product) {
    return jsonResponse({ ok: false, error: "Invalid product" }, 400, corsHeaders);
  }

  const rawButtonId = stripCrLf((body && body.button_id) || "", 64);
  const buttonId = WAITLIST_CLICK_BUTTON_ID_RE.test(rawButtonId) ? rawButtonId : "";

  const ipRaw = request.headers.get("cf-connecting-ip") || "0.0.0.0";
  const salt = String(env.IP_HASH_SALT || "btmm-d1-default-salt-v1");
  const ipHash = await sha256Hex(`${salt}:ip:${ipRaw}`, 20);

  const rawSessionId = stripCrLf((body && (body.session_id || body.visitor_seed)) || "", 128);
  let sessionHash = "";
  let fallbackSessionHash = "";
  if (rawSessionId && VISITOR_SEED_RE.test(rawSessionId)) {
    const domainInput = `btmm-session-v1:${rawSessionId}`;
    sessionHash = (await sha256Hex(domainInput, 24)).toLowerCase();
    fallbackSessionHash = fallbackHash24(domainInput).toLowerCase();
  } else {
    sessionHash = (await sha256Hex(`${salt}:sess:${ipRaw}:${ua}`, 24)).toLowerCase();
    fallbackSessionHash = sessionHash;
  }

  const cfCountry = stripCrLf(
    (request.cf && request.cf.country) || request.headers.get("cf-ipcountry") || "",
    8
  ).toUpperCase();
  const country = cfCountry && cfCountry !== "XX" ? cfCountry : "";

  const nowDate = new Date();
  const nowIso = nowDate.toISOString().replace(/\.\d{3}Z$/, "Z");
  const oneHourAgoIso = new Date(nowDate.getTime() - 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

  const [rateRow, enrolledOwnerRow] = await Promise.all([
    env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM waitlist_button_clicks WHERE ip_hash = ? AND created_at >= ?`
    )
      .bind(ipHash, oneHourAgoIso)
      .first(),
    env.DB.prepare(`SELECT 1 AS ok FROM music_map_owner_sessions WHERE session_hash IN (?, ?) LIMIT 1`)
      .bind(sessionHash, fallbackSessionHash)
      .first(),
  ]);

  if (Number((rateRow && rateRow.cnt) || 0) >= WAITLIST_CLICK_IP_HOURLY_CAP) {
    return jsonResponse({ ok: false, error: "Rate limit exceeded" }, 429, corsHeaders);
  }

  const isOwnerRow = Boolean(body && body.is_owner) || Boolean(enrolledOwnerRow) ? 1 : 0;

  await env.DB.prepare(
    `INSERT INTO waitlist_button_clicks (
       product, button_id, session_hash, ip_hash, country, is_owner, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(product, buttonId, sessionHash, ipHash, country, isOwnerRow, nowIso)
    .run();

  return jsonResponse(
    {
      ok: true,
      product,
      button_id: buttonId,
      is_owner: Boolean(isOwnerRow),
    },
    200,
    corsHeaders
  );
}

function emptySanghaPlatformClickCounts() {
  return { macos: 0, windows: 0, ios: 0, android: 0, total: 0 };
}

function accumulateSanghaPlatformClicks(rows) {
  const out = emptySanghaPlatformClickCounts();
  for (const r of rows || []) {
    const key = String((r && r.platform) || "").toLowerCase();
    const cnt = Math.max(0, Number((r && r.cnt) || 0));
    if (VALID_SANGHA_PLATFORMS.has(key)) {
      out[key] += cnt;
      out.total += cnt;
    }
  }
  return out;
}

async function querySanghaPlatformClicks(db, isOwnerVal, rangeKey, sinceIso) {
  const [allRes, winRes] = await Promise.all([
    db
      .prepare(
        `SELECT platform, COUNT(*) AS cnt
         FROM sangha_platform_clicks
         WHERE is_owner = ?
         GROUP BY platform`
      )
      .bind(isOwnerVal)
      .all(),
    rangeKey === "all"
      ? Promise.resolve(null)
      : db
          .prepare(
            `SELECT platform, COUNT(*) AS cnt
             FROM sangha_platform_clicks
             WHERE is_owner = ? AND created_at >= ?
             GROUP BY platform`
          )
          .bind(isOwnerVal, sinceIso)
          .all(),
  ]);
  const all = accumulateSanghaPlatformClicks((allRes && allRes.results) || []);
  const windowCounts =
    rangeKey === "all" ? { ...all } : accumulateSanghaPlatformClicks((winRes && winRes.results) || []);
  return { all, window: windowCounts };
}

async function handlePostSanghaPlatformClick(request, env, corsHeaders) {
  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > 2048) {
    return jsonResponse({ ok: false, error: "Payload too large" }, 413, corsHeaders);
  }

  let body;
  try {
    const rawText = await request.text();
    if (!rawText || rawText.length > 2048) {
      return jsonResponse({ ok: false, error: "Invalid payload size" }, 400, corsHeaders);
    }
    body = JSON.parse(rawText);
  } catch (_) {
    return jsonResponse({ ok: false, error: "Invalid JSON body" }, 400, corsHeaders);
  }

  const ua = request.headers.get("user-agent") || "";
  const allowLocalTestBot =
    (env.ALLOW_LOCALHOST_ORIGIN === "1" || env.DEV_OUTBOX_ENABLED === "1") &&
    Boolean(body && body.allow_test_bot === true);
  if (BOT_UA_RE.test(ua) && !allowLocalTestBot) {
    return jsonResponse({ ok: true, ignored: "bot" }, 200, corsHeaders);
  }

  const platform = stripCrLf((body && body.platform) || "", 32).toLowerCase();
  if (!platform || !VALID_SANGHA_PLATFORMS.has(platform)) {
    return jsonResponse({ ok: false, error: "Invalid platform selection" }, 400, corsHeaders);
  }

  const ipRaw = request.headers.get("cf-connecting-ip") || "0.0.0.0";
  const salt = String(env.IP_HASH_SALT || "btmm-d1-default-salt-v1");
  const ipHash = await sha256Hex(`${salt}:ip:${ipRaw}`, 20);

  const rawSessionId = stripCrLf((body && (body.session_id || body.visitor_seed)) || "", 128);
  let sessionHash = "";
  let fallbackSessionHash = "";
  if (rawSessionId && VISITOR_SEED_RE.test(rawSessionId)) {
    const domainInput = `btmm-session-v1:${rawSessionId}`;
    sessionHash = (await sha256Hex(domainInput, 24)).toLowerCase();
    fallbackSessionHash = fallbackHash24(domainInput).toLowerCase();
  } else {
    sessionHash = (await sha256Hex(`${salt}:sess:${ipRaw}:${ua}`, 24)).toLowerCase();
    fallbackSessionHash = sessionHash;
  }

  const cfCountry = stripCrLf(
    (request.cf && request.cf.country) || request.headers.get("cf-ipcountry") || "",
    8
  ).toUpperCase();
  const country = cfCountry && cfCountry !== "XX" ? cfCountry : "";

  const nowDate = new Date();
  const nowIso = nowDate.toISOString().replace(/\.\d{3}Z$/, "Z");
  const oneHourAgoIso = new Date(nowDate.getTime() - 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

  const [rateRow, enrolledOwnerRow] = await Promise.all([
    env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM sangha_platform_clicks WHERE ip_hash = ? AND created_at >= ?`
    )
      .bind(ipHash, oneHourAgoIso)
      .first(),
    env.DB.prepare(`SELECT 1 AS ok FROM music_map_owner_sessions WHERE session_hash IN (?, ?) LIMIT 1`)
      .bind(sessionHash, fallbackSessionHash)
      .first(),
  ]);

  if (Number((rateRow && rateRow.cnt) || 0) >= WAITLIST_CLICK_IP_HOURLY_CAP) {
    return jsonResponse({ ok: false, error: "Rate limit exceeded" }, 429, corsHeaders);
  }

  const isOwnerRow = Boolean(body && body.is_owner) || Boolean(enrolledOwnerRow) ? 1 : 0;

  await env.DB.prepare(
    `INSERT INTO sangha_platform_clicks (
       platform, session_hash, ip_hash, country, is_owner, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_hash, platform) DO UPDATE SET
       updated_at = excluded.updated_at,
       is_owner = MAX(is_owner, excluded.is_owner)`
  )
    .bind(platform, sessionHash, ipHash, country, isOwnerRow, nowIso, nowIso)
    .run();

  return jsonResponse(
    {
      ok: true,
      platform,
      is_owner: Boolean(isOwnerRow),
    },
    200,
    corsHeaders
  );
}

async function handleGetSanghaWaitlist(request, url, env, corsHeaders) {
  const auth = await verifyOwnerWaitlistAuth(request, env);
  const requireAuth = url.searchParams.get("require_auth") === "1";

  if (auth.provided && !auth.valid) {
    return jsonResponse({ ok: false, error: "Unauthorized" }, 401, corsHeaders);
  }
  if (requireAuth && !auth.valid) {
    return jsonResponse({ ok: false, error: "Owner authentication required" }, 401, corsHeaders);
  }

  const audience = normalizeAudience(url.searchParams.get("audience"));
  const isOwnerVal = audience === "owner" ? 1 : 0;
  const rangeKey = normalizeRangeKey(url.searchParams.get("range"));
  const sinceIso = rangeToSinceIso(rangeKey);
  const windowOnly = url.searchParams.get("window_only") === "1";
  const generatedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

  const [totalRow, winRow, platAllRes, platWinRes, clickStats, platformClickStats] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) AS cnt FROM sangha_waitlist WHERE is_owner = ?`)
      .bind(isOwnerVal)
      .first(),
    rangeKey === "all"
      ? Promise.resolve(null)
      : env.DB.prepare(
          `SELECT COUNT(*) AS cnt FROM sangha_waitlist WHERE is_owner = ? AND created_at >= ?`
        )
          .bind(isOwnerVal, sinceIso)
          .first(),
    env.DB.prepare(
      `SELECT COALESCE(platform, '') AS platform, COUNT(*) AS cnt
       FROM sangha_waitlist
       WHERE is_owner = ?
       GROUP BY COALESCE(platform, '')`
    )
      .bind(isOwnerVal)
      .all(),
    rangeKey === "all"
      ? Promise.resolve(null)
      : env.DB.prepare(
          `SELECT COALESCE(platform, '') AS platform, COUNT(*) AS cnt
           FROM sangha_waitlist
           WHERE is_owner = ? AND created_at >= ?
           GROUP BY COALESCE(platform, '')`
        )
          .bind(isOwnerVal, sinceIso)
          .all(),
    queryWaitlistClickCounts(env.DB, "sangha", isOwnerVal, rangeKey, sinceIso),
    querySanghaPlatformClicks(env.DB, isOwnerVal, rangeKey, sinceIso),
  ]);

  const total = Number((totalRow && totalRow.cnt) || 0);
  const windowCount = rangeKey === "all" ? total : Number((winRow && winRow.cnt) || 0);
  const { clicksTotal, clicksWindow } = clickStats;
  const conversionRate = computeWaitlistConversionRate(total, clicksTotal);
  const windowConversionRate = computeWaitlistConversionRate(windowCount, clicksWindow);
  const byPlatform = accumulatePlatformCounts((platAllRes && platAllRes.results) || []);
  const windowByPlatform =
    rangeKey === "all"
      ? { ...byPlatform }
      : accumulatePlatformCounts((platWinRes && platWinRes.results) || []);

  // STRICT PII GATE: Unauthenticated callers NEVER receive raw email addresses
  if (!auth.valid) {
    return jsonResponse(
      {
        ok: true,
        authenticated: false,
        generated_at: generatedAt,
        audience,
        range: rangeKey,
        total,
        window_count: windowCount,
        clicks_total: clicksTotal,
        clicks_window: clicksWindow,
        conversion_rate: conversionRate,
        window_conversion_rate: windowConversionRate,
        by_platform: byPlatform,
        window_by_platform: windowByPlatform,
        platform_clicks: platformClickStats.all,
        window_platform_clicks: platformClickStats.window,
      },
      200,
      corsHeaders
    );
  }

  const signupsSql = windowOnly && rangeKey !== "all"
    ? `SELECT id, email_raw, platform, source, country, is_owner, created_at, updated_at
       FROM sangha_waitlist
       WHERE is_owner = ? AND created_at >= ?
       ORDER BY created_at DESC, id DESC
       LIMIT 500`
    : `SELECT id, email_raw, platform, source, country, is_owner, created_at, updated_at
       FROM sangha_waitlist
       WHERE is_owner = ?
       ORDER BY created_at DESC, id DESC
       LIMIT 500`;

  const rowsRes =
    windowOnly && rangeKey !== "all"
      ? await env.DB.prepare(signupsSql).bind(isOwnerVal, sinceIso).all()
      : await env.DB.prepare(signupsSql).bind(isOwnerVal).all();

  const signups = ((rowsRes && rowsRes.results) || []).map((r) => ({
    id: Number(r.id),
    email: r.email_raw,
    platform: r.platform || null,
    platform_label: r.platform ? VALID_SANGHA_PLATFORMS.get(r.platform) || r.platform : null,
    source: r.source || "sangha-looper",
    country: r.country || "",
    is_owner: Number(r.is_owner || 0),
    in_window: rangeKey === "all" ? true : String(r.created_at || "") >= sinceIso,
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));

  return jsonResponse(
    {
      ok: true,
      authenticated: true,
      generated_at: generatedAt,
      audience,
      range: rangeKey,
      total,
      window_count: windowCount,
      clicks_total: clicksTotal,
      clicks_window: clicksWindow,
      conversion_rate: conversionRate,
      window_conversion_rate: windowConversionRate,
      by_platform: byPlatform,
      window_by_platform: windowByPlatform,
      platform_clicks: platformClickStats.all,
      window_platform_clicks: platformClickStats.window,
      signups,
    },
    200,
    corsHeaders
  );
}

// ----------------------------------------------------------------------------
// Groove Explorer Max for Live Waitlist (/api/groove-explorer-interest & /api/groove-explorer-waitlist)
// ----------------------------------------------------------------------------
const GROOVE_EXPLORER_IP_HOURLY_SIGNUP_CAP = 5;

function buildGrooveExplorerWaitlistEmail(rec) {
  const ownerPrefix = rec.is_owner ? "[Owner test] " : "";
  const subject = `${ownerPrefix}✉ Groove Explorer Max for Live: ${rec.email_raw}`;
  const headline = `${ownerPrefix}New Groove Explorer Max for Live waitlist signup`;
  const deepLink = "https://lab.btribble.com/groove-explorer/";
  const statsUrl = "https://lab.btribble.com/stats/";
  const replyMailtoHref = `mailto:${encodeURIComponent(rec.email_raw)}?subject=${encodeURIComponent(
    "Groove Explorer — Max for Live Plugin"
  )}`;

  const text = [
    headline,
    `Subscriber: ${rec.email_raw}`,
    `Audience: ${rec.is_owner ? "Owner test (is_owner=1)" : "Visitor"}`,
    `Source: ${rec.source}`,
    `Visitor waitlist total: ${rec.visitor_total}`,
    `Country / Time: ${rec.country || "Unknown"} · ${rec.created_at}`,
    `Stats: ${statsUrl}`,
  ].join("\n");

  const html = `<div style="font-family:Inter,system-ui,sans-serif;line-height:1.5;color:#1d1d1f">
    <h2 style="margin:0 0 12px">${escHtml(headline)}</h2>
    <p><strong>Subscriber:</strong> <a href="${escHtml(replyMailtoHref)}">${escHtml(rec.email_raw)}</a></p>
    <p><strong>Audience:</strong> ${escHtml(rec.is_owner ? "Owner test (excluded from Visitor stats)" : "Visitor")}</p>
    <p><strong>Visitor waitlist:</strong> ${Number(rec.visitor_total || 0)}</p>
    <p><strong>Country · Time:</strong> ${escHtml(rec.country || "Unknown")} · ${escHtml(rec.created_at)}</p>
    <p><a href="${escHtml(statsUrl)}">Open /stats/ Waitlist</a> · <a href="${escHtml(deepLink)}">Open Groove Explorer</a></p>
  </div>`;

  return {
    dispatchEventType: "groove_explorer_waitlist",
    subject,
    headline,
    deepLink,
    statsUrl,
    replyTo: rec.email_raw,
    replyMailtoHref,
    text,
    html,
    meta: {
      event_type: "groove_explorer_waitlist",
      email: rec.email_raw,
      source: rec.source || "groove-explorer",
      country: rec.country || "",
      is_owner: rec.is_owner ? 1 : 0,
      visitor_total: Number(rec.visitor_total || 0),
      created_at: rec.created_at,
    },
  };
}

async function claimAndNotifyGrooveExplorerWaitlistRow(emailNorm, env, opts = {}) {
  const nowDate = getNowDate(env, opts.nowMs);
  const claimedIso = toIsoSec(nowDate);

  const claimRes = await env.DB.prepare(
    `UPDATE groove_explorer_waitlist
     SET notified_at = ?
     WHERE email_norm = ?
       AND notified_at IS NULL`
  )
    .bind(claimedIso, emailNorm)
    .run();

  if (getD1Changes(claimRes) <= 0) {
    return { claimed: false, delivered: false };
  }

  const [row, totalRow] = await Promise.all([
    env.DB.prepare(
      `SELECT id, email_norm, email_raw, source, country, is_owner, created_at
       FROM groove_explorer_waitlist
       WHERE email_norm = ?
       LIMIT 1`
    )
      .bind(emailNorm)
      .first(),
    env.DB.prepare(`SELECT COUNT(*) AS cnt FROM groove_explorer_waitlist WHERE is_owner = 0`).first(),
  ]);

  if (!row) {
    return { claimed: true, delivered: false };
  }

  const rec = {
    email_norm: row.email_norm,
    email_raw: row.email_raw,
    source: row.source || "groove-explorer",
    country: row.country || "",
    is_owner: Number(row.is_owner || 0),
    visitor_total: Number((totalRow && totalRow.cnt) || 0),
    created_at: row.created_at,
  };

  let deliveryStatus = "";
  let didDeliver = false;
  try {
    const mail = buildGrooveExplorerWaitlistEmail(rec);
    deliveryStatus = await deliverEmailPayload(mail, env);
    didDeliver = isSuccessfulDelivery(deliveryStatus);
    if (env.DEV_OUTBOX_ENABLED === "1") {
      devOutbox.push({
        suppressed: false,
        did_deliver: didDeliver,
        delivery_status: deliveryStatus,
        event_type: "groove_explorer_waitlist",
        email: rec.email_raw,
        is_owner: rec.is_owner ? 1 : 0,
        subject: mail.subject,
        created_at: rec.created_at,
      });
      if (devOutbox.length > 100) devOutbox.shift();
    }
  } catch (err) {
    deliveryStatus = `exception:${String(err && err.message ? err.message : err).slice(0, 80)}`;
    didDeliver = false;
  }

  if (!didDeliver) {
    await env.DB.prepare(
      `UPDATE groove_explorer_waitlist SET notified_at = NULL WHERE email_norm = ? AND notified_at = ?`
    )
      .bind(emailNorm, claimedIso)
      .run();
    return { claimed: true, delivered: false, deliveryStatus };
  }

  return { claimed: true, delivered: true, deliveryStatus };
}

async function flushDueGrooveExplorerWaitlistNotifications(env, nowOverrideMs) {
  if (!env || !env.DB) return { checked: 0, sent: 0, failed: 0 };
  await ensureSchema(env.DB);

  const nowDate = getNowDate(env, nowOverrideMs);
  const nowMs = nowDate.getTime();
  const dueRes = await env.DB.prepare(
    `SELECT email_norm
     FROM groove_explorer_waitlist
     WHERE notified_at IS NULL
     ORDER BY created_at ASC, id ASC
     LIMIT ?`
  )
    .bind(SANGHA_FLUSH_BATCH_LIMIT)
    .all();

  const candidates = (dueRes && dueRes.results) || [];
  let sent = 0;
  let failed = 0;
  for (const row of candidates) {
    if (!row || !row.email_norm) continue;
    const res = await claimAndNotifyGrooveExplorerWaitlistRow(row.email_norm, env, { nowMs });
    if (res.delivered) {
      sent++;
    } else if (res.claimed) {
      failed++;
    }
  }
  return { checked: candidates.length, sent, failed };
}

function scheduleGrooveExplorerWaitlistFlush(env, ctx) {
  const work = flushDueGrooveExplorerWaitlistNotifications(env).catch(() => {});
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(work);
  }
  return work;
}

async function handlePostGrooveExplorerInterest(request, env, ctx, corsHeaders) {
  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > 4096) {
    return jsonResponse({ ok: false, error: "Payload too large" }, 413, corsHeaders);
  }

  let body;
  try {
    const rawText = await request.text();
    if (rawText.length > 4096) {
      return jsonResponse({ ok: false, error: "Payload too large" }, 413, corsHeaders);
    }
    body = JSON.parse(rawText);
  } catch (_) {
    return jsonResponse({ ok: false, error: "Invalid JSON body" }, 400, corsHeaders);
  }

  // Silently 200-drop bots filling hidden honeypot fields
  const honeypot = stripCrLf((body && (body.website || body.company)) || "", 200);
  if (honeypot) {
    return jsonResponse({ ok: true, status: "created" }, 200, corsHeaders);
  }

  const emailRaw = stripCrLf((body && body.email) || "", 254);
  const emailNorm = emailRaw.toLowerCase();
  const domainPart = emailNorm.split("@")[1] || "";
  if (
    !emailNorm ||
    emailNorm.length > 254 ||
    !SANGHA_EMAIL_RE.test(emailNorm) ||
    domainPart.includes("..") ||
    domainPart.startsWith(".") ||
    domainPart.endsWith(".")
  ) {
    return jsonResponse({ ok: false, error: "Please enter a valid email address." }, 400, corsHeaders);
  }

  const nowDate = getNowDate(env);
  const nowIso = toIsoSec(nowDate);
  const source = stripCrLf((body && body.source) || "groove-explorer", 64) || "groove-explorer";
  const ipRaw = request.headers.get("cf-connecting-ip") || "0.0.0.0";
  const salt = String(env.IP_HASH_SALT || "btmm-d1-default-salt-v1");
  const ipHash = await sha256Hex(`${salt}:ip:${ipRaw}`, 20);

  let sessionHash = stripCrLf((body && body.session_hash) || "", 64).toLowerCase();
  let fallbackSessHash = "";
  const rawSeed = stripCrLf((body && (body.session_id || body.visitor_seed)) || "", 128);
  if (rawSeed && VISITOR_SEED_RE.test(rawSeed)) {
    const domainInput = `btmm-session-v1:${rawSeed}`;
    sessionHash = (await sha256Hex(domainInput, 24)).toLowerCase();
    fallbackSessHash = fallbackHash24(domainInput).toLowerCase();
  } else if (!SESSION_HASH_RE.test(sessionHash)) {
    const ua = request.headers.get("user-agent") || "";
    sessionHash = await sha256Hex(`${salt}:sess:${ipRaw}:${ua}`, 24);
  }

  const cfCountry = stripCrLf(
    (request.cf && request.cf.country) || request.headers.get("cf-ipcountry") || "",
    8
  ).toUpperCase();
  const country = cfCountry && cfCountry !== "XX" ? cfCountry : "";

  const enrolledOwnerRow = fallbackSessHash
    ? await env.DB.prepare(
        `SELECT 1 AS ok FROM music_map_owner_sessions WHERE session_hash IN (?, ?) LIMIT 1`
      )
        .bind(sessionHash, fallbackSessHash)
        .first()
    : await env.DB.prepare(
        `SELECT 1 AS ok FROM music_map_owner_sessions WHERE session_hash = ? LIMIT 1`
      )
        .bind(sessionHash)
        .first();

  const clientOwnerFlag =
    body && (body.is_owner === true || body.is_owner === 1 || body.is_owner === "1");
  const isOwnerEmail =
    emailNorm === "bill@btribble.com" ||
    emailNorm === "billinfant@gmail.com" ||
    /^bill\+[^@]+@btribble\.com$/.test(emailNorm) ||
    /^billinfant\+[^@]+@gmail\.com$/.test(emailNorm);
  const isOwnerVal = clientOwnerFlag || Boolean(enrolledOwnerRow) || isOwnerEmail ? 1 : 0;

  const existing = await env.DB.prepare(
    `SELECT id, is_owner, updated_at, notified_at FROM groove_explorer_waitlist WHERE email_norm = ? LIMIT 1`
  )
    .bind(emailNorm)
    .first();

  if (existing) {
    // Duplicate email: never send a duplicate notification or leak prior signup state
    const nextIsOwner = Number(existing.is_owner || 0) === 1 || isOwnerVal === 1 ? 1 : 0;
    if (nextIsOwner !== Number(existing.is_owner || 0)) {
      await env.DB.prepare(
        `UPDATE groove_explorer_waitlist SET is_owner = ?, updated_at = ? WHERE id = ?`
      )
        .bind(nextIsOwner, nowIso, existing.id)
        .run();
    }
    return jsonResponse({ ok: true, status: "created" }, 200, corsHeaders);
  }

  // Per-IP rate limit on new signups (max 5/hr per hashed IP)
  const oneHourAgoIso = toIsoSec(new Date(nowDate.getTime() - 3600 * 1000));
  const rateRow = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM groove_explorer_waitlist WHERE ip_hash = ? AND created_at >= ?`
  )
    .bind(ipHash, oneHourAgoIso)
    .first();
  if (Number((rateRow && rateRow.cnt) || 0) >= GROOVE_EXPLORER_IP_HOURLY_SIGNUP_CAP) {
    return jsonResponse(
      { ok: false, error: "Too many signups from this network. Please try again later." },
      429,
      corsHeaders
    );
  }

  const unsubscribeToken = randomHexToken(16);
  const insRes = await env.DB.prepare(
    `INSERT OR IGNORE INTO groove_explorer_waitlist (
       email_norm, email_raw, source, session_hash, ip_hash, country,
       is_owner, unsubscribe_token, created_at, updated_at, notified_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
  )
    .bind(
      emailNorm,
      emailRaw,
      source,
      sessionHash,
      ipHash,
      country,
      isOwnerVal,
      unsubscribeToken,
      nowIso,
      nowIso
    )
    .run();

  if (getD1Changes(insRes) > 0) {
    const notifyTask = claimAndNotifyGrooveExplorerWaitlistRow(emailNorm, env, {
      nowMs: nowDate.getTime(),
    }).catch(() => {});
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(notifyTask);
    } else {
      await notifyTask;
    }
  }

  return jsonResponse({ ok: true, status: "created" }, 200, corsHeaders);
}

async function handleGetGrooveExplorerWaitlist(request, url, env, corsHeaders) {
  const auth = await verifyOwnerWaitlistAuth(request, env);
  const requireAuth = url.searchParams.get("require_auth") === "1";

  if (auth.provided && !auth.valid) {
    return jsonResponse({ ok: false, error: "Unauthorized" }, 401, corsHeaders);
  }
  if (requireAuth && !auth.valid) {
    return jsonResponse({ ok: false, error: "Owner authentication required" }, 401, corsHeaders);
  }

  const audience = normalizeAudience(url.searchParams.get("audience"));
  const isOwnerVal = audience === "owner" ? 1 : 0;
  const rangeKey = normalizeRangeKey(url.searchParams.get("range"));
  const sinceIso = rangeToSinceIso(rangeKey);
  const windowOnly = url.searchParams.get("window_only") === "1";
  const generatedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

  const [totalRow, winRow, clickStats] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) AS cnt FROM groove_explorer_waitlist WHERE is_owner = ?`)
      .bind(isOwnerVal)
      .first(),
    rangeKey === "all"
      ? Promise.resolve(null)
      : env.DB.prepare(
          `SELECT COUNT(*) AS cnt FROM groove_explorer_waitlist WHERE is_owner = ? AND created_at >= ?`
        )
          .bind(isOwnerVal, sinceIso)
          .first(),
    queryWaitlistClickCounts(env.DB, "groove_explorer", isOwnerVal, rangeKey, sinceIso),
  ]);

  const total = Number((totalRow && totalRow.cnt) || 0);
  const windowCount = rangeKey === "all" ? total : Number((winRow && winRow.cnt) || 0);
  const { clicksTotal, clicksWindow } = clickStats;
  const conversionRate = computeWaitlistConversionRate(total, clicksTotal);
  const windowConversionRate = computeWaitlistConversionRate(windowCount, clicksWindow);

  // STRICT PII GATE: Unauthenticated callers NEVER receive raw email addresses
  if (!auth.valid) {
    return jsonResponse(
      {
        ok: true,
        authenticated: false,
        generated_at: generatedAt,
        audience,
        range: rangeKey,
        total,
        window_count: windowCount,
        clicks_total: clicksTotal,
        clicks_window: clicksWindow,
        conversion_rate: conversionRate,
        window_conversion_rate: windowConversionRate,
      },
      200,
      corsHeaders
    );
  }

  const signupsSql =
    windowOnly && rangeKey !== "all"
      ? `SELECT id, email_raw, source, country, is_owner, created_at, updated_at
         FROM groove_explorer_waitlist
         WHERE is_owner = ? AND created_at >= ?
         ORDER BY created_at DESC, id DESC
         LIMIT 500`
      : `SELECT id, email_raw, source, country, is_owner, created_at, updated_at
         FROM groove_explorer_waitlist
         WHERE is_owner = ?
         ORDER BY created_at DESC, id DESC
         LIMIT 500`;

  const rowsRes =
    windowOnly && rangeKey !== "all"
      ? await env.DB.prepare(signupsSql).bind(isOwnerVal, sinceIso).all()
      : await env.DB.prepare(signupsSql).bind(isOwnerVal).all();

  const signups = ((rowsRes && rowsRes.results) || []).map((r) => ({
    id: Number(r.id),
    email: r.email_raw,
    source: r.source || "groove-explorer",
    country: r.country || "",
    is_owner: Number(r.is_owner || 0),
    in_window: rangeKey === "all" ? true : String(r.created_at || "") >= sinceIso,
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));

  return jsonResponse(
    {
      ok: true,
      authenticated: true,
      generated_at: generatedAt,
      audience,
      range: rangeKey,
      total,
      window_count: windowCount,
      clicks_total: clicksTotal,
      clicks_window: clicksWindow,
      conversion_rate: conversionRate,
      window_conversion_rate: windowConversionRate,
      signups,
    },
    200,
    corsHeaders
  );
}

const MAILING_LIST_VALID_TOPICS = ["apps", "gigs", "writing"];

function normalizeMailingTopics(raw, fallback = "gigs") {
  if (raw === undefined || raw === null) return fallback;
  let items = [];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === "string") {
    items = raw.split(/[,\s]+/);
  } else {
    return fallback;
  }
  const set = new Set();
  for (const item of items) {
    const t = String(item || "").trim().toLowerCase();
    if (t === "apps" || t === "musical_apps" || t === "musical-apps" || t === "music-apps") {
      set.add("apps");
    } else if (t === "gigs" || t === "events") {
      set.add("gigs");
    } else if (t === "writing" || t === "blog" || t === "posts" || t === "essays") {
      set.add("writing");
    } else if (t === "both") {
      set.add("apps");
      set.add("gigs");
    } else if (t === "all") {
      set.add("apps");
      set.add("gigs");
      set.add("writing");
    }
  }
  const ordered = MAILING_LIST_VALID_TOPICS.filter((t) => set.has(t));
  return ordered.join(",");
}

function parseMailingTopicsList(topicsStr) {
  const norm = normalizeMailingTopics(topicsStr, "gigs");
  return norm ? norm.split(",") : ["gigs"];
}

function formatMailingTopicsLabel(topicsStr) {
  const list = parseMailingTopicsList(topicsStr);
  const labels = list.map((t) => {
    if (t === "apps") return "Music apps";
    if (t === "writing") return "Writing";
    return "Gigs";
  });
  if (labels.length === 0) return "Gigs";
  if (labels.length === 1) return labels[0];
  if (labels.length === 2) return `${labels[0]} & ${labels[1]}`;
  return `${labels.slice(0, -1).join(", ")} & ${labels[labels.length - 1]}`;
}

function buildMailingListSignupEmail(rec) {
  const ownerPrefix = rec.is_owner ? "[Owner test] " : "";
  const topicsLabel = formatMailingTopicsLabel(rec.topics);
  const actionWord = rec.is_update ? "updated" : "joined";
  const subject = `${ownerPrefix}✉ Mailing list (${topicsLabel}): ${rec.email_raw}`;
  const headline = `${ownerPrefix}${rec.email_raw} ${actionWord} the mailing list (${topicsLabel})`;
  const statsUrl = "https://lab.btribble.com/stats/";
  const replyMailtoHref = `mailto:${encodeURIComponent(rec.email_raw)}?subject=${encodeURIComponent(
    "Thanks for signing up — Bill Tribble"
  )}`;

  const text = [
    headline,
    `Subscriber: ${rec.email_raw}`,
    `Topics: ${topicsLabel}`,
    `Audience: ${rec.is_owner ? "Owner test (is_owner=1)" : "Visitor"}`,
    `Source: ${rec.source}`,
    `Visitor list total: ${rec.visitor_total}`,
    `Country / Time: ${rec.country || "Unknown"} · ${rec.created_at}`,
    `Stats: ${statsUrl}`,
  ].join("\n");

  const html = `<div style="font-family:Inter,system-ui,sans-serif;line-height:1.5;color:#1d1d1f">
    <h2 style="margin:0 0 12px">${escHtml(headline)}</h2>
    <p><strong>Subscriber:</strong> <a href="${escHtml(replyMailtoHref)}">${escHtml(rec.email_raw)}</a></p>
    <p><strong>Topics:</strong> ${escHtml(topicsLabel)}</p>
    <p><strong>Audience:</strong> ${escHtml(rec.is_owner ? "Owner test (excluded from Visitor stats)" : "Visitor")}</p>
    <p><strong>Visitor list total:</strong> ${Number(rec.visitor_total || 0)}</p>
    <p><strong>Source · Country · Time:</strong> ${escHtml(rec.source || "billtribble.com")} · ${escHtml(rec.country || "Unknown")} · ${escHtml(rec.created_at)}</p>
    <p><a href="${escHtml(statsUrl)}">Open /stats/ Mailing list</a></p>
  </div>`;

  return {
    dispatchEventType: "mailing_list_signup",
    subject,
    headline,
    deepLink: "https://billtribble.com/#mailing-list",
    statsUrl,
    replyTo: rec.email_raw,
    replyMailtoHref,
    text,
    html,
    meta: {
      event_type: "mailing_list_signup",
      email: rec.email_raw,
      topics: rec.topics,
      source: rec.source || "billtribble.com",
      country: rec.country || "",
      is_owner: rec.is_owner ? 1 : 0,
      visitor_total: Number(rec.visitor_total || 0),
      created_at: rec.created_at,
    },
  };
}

async function handlePostGigsList(request, env, corsHeaders, ctx) {
  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > 4096) {
    return jsonResponse({ ok: false, error: "Payload too large" }, 413, corsHeaders);
  }

  let body;
  try {
    const rawText = await request.text();
    if (rawText.length > 4096) {
      return jsonResponse({ ok: false, error: "Payload too large" }, 413, corsHeaders);
    }
    body = JSON.parse(rawText);
  } catch (_) {
    return jsonResponse({ ok: false, error: "Invalid JSON body" }, 400, corsHeaders);
  }

  const honeypot = stripCrLf((body && (body.website || body.company)) || "", 200);
  if (honeypot) {
    return jsonResponse({ ok: true, status: "created" }, 200, corsHeaders);
  }

  const emailRaw = stripCrLf((body && body.email) || "", 254);
  const emailNorm = emailRaw.toLowerCase();
  const domainPart = emailNorm.split("@")[1] || "";
  if (
    !emailNorm ||
    emailNorm.length > 254 ||
    !SANGHA_EMAIL_RE.test(emailNorm) ||
    domainPart.includes("..") ||
    domainPart.startsWith(".") ||
    domainPart.endsWith(".")
  ) {
    return jsonResponse({ ok: false, error: "Please enter a valid email address." }, 400, corsHeaders);
  }

  const topicsProvided = body && body.topics !== undefined && body.topics !== null;
  const normalizedTopics = topicsProvided
    ? normalizeMailingTopics(body.topics, "")
    : "gigs";
  if (topicsProvided && !normalizedTopics) {
    return jsonResponse(
      { ok: false, error: "Please pick at least one option (Music apps, Gigs, or Writing)." },
      400,
      corsHeaders
    );
  }

  const auth = await verifyOwnerWaitlistAuth(request, env);
  const nowDate = getNowDate(env);
  const nowIso = toIsoSec(nowDate);
  const name = stripCrLf((body && body.name) || "", 120);
  const handle = stripCrLf((body && body.handle) || "", 80);
  const note = stripCrLf((body && body.note) || "", 280);
  const source = stripCrLf((body && body.source) || "manual", 64) || "manual";
  const ipRaw = request.headers.get("cf-connecting-ip") || "0.0.0.0";
  const salt = String(env.IP_HASH_SALT || "btmm-d1-default-salt-v1");
  const ipHash = await sha256Hex(`${salt}:ip:${ipRaw}`, 20);

  let sessionHash = stripCrLf((body && body.session_hash) || "", 64).toLowerCase();
  let fallbackSessHash = "";
  const rawSeed = stripCrLf((body && (body.session_id || body.visitor_seed)) || "", 128);
  if (rawSeed && VISITOR_SEED_RE.test(rawSeed)) {
    const domainInput = `btmm-session-v1:${rawSeed}`;
    sessionHash = (await sha256Hex(domainInput, 24)).toLowerCase();
    fallbackSessHash = fallbackHash24(domainInput).toLowerCase();
  } else if (!SESSION_HASH_RE.test(sessionHash)) {
    const ua = request.headers.get("user-agent") || "";
    sessionHash = await sha256Hex(`${salt}:sess:${ipRaw}:${ua}`, 24);
  }

  const cfCountry = stripCrLf(
    (body && body.country) ||
      (request.cf && request.cf.country) ||
      request.headers.get("cf-ipcountry") ||
      "",
    8
  ).toUpperCase();
  const country = cfCountry && cfCountry !== "XX" ? cfCountry : "";

  const clientOwnerFlag =
    body && (body.is_owner === true || body.is_owner === 1 || body.is_owner === "1");
  const isOwnerVal = clientOwnerFlag ? 1 : 0;

  const existing = await env.DB.prepare(
    `SELECT id, name, handle, note, topics, is_owner FROM gigs_list WHERE email_norm = ? LIMIT 1`
  )
    .bind(emailNorm)
    .first();

  if (existing) {
    const nextName = name || existing.name || "";
    const nextHandle = handle || existing.handle || "";
    const nextNote = note || existing.note || "";
    const nextTopics = topicsProvided
      ? normalizedTopics
      : normalizeMailingTopics(existing.topics, "gigs");
    const nextIsOwner = Number(existing.is_owner || 0) === 1 || isOwnerVal === 1 ? 1 : 0;
    await env.DB.prepare(
      `UPDATE gigs_list SET name = ?, handle = ?, note = ?, topics = ?, is_owner = ?, updated_at = ? WHERE id = ?`
    )
      .bind(nextName, nextHandle, nextNote, nextTopics, nextIsOwner, nowIso, existing.id)
      .run();
    return jsonResponse(
      { ok: true, status: "updated", topics: parseMailingTopicsList(nextTopics) },
      200,
      corsHeaders
    );
  }

  if (!auth.valid) {
    const oneHourAgoIso = toIsoSec(new Date(nowDate.getTime() - 3600 * 1000));
    const rateRow = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM gigs_list WHERE ip_hash = ? AND created_at >= ?`
    )
      .bind(ipHash, oneHourAgoIso)
      .first();
    if (Number((rateRow && rateRow.cnt) || 0) >= GROOVE_EXPLORER_IP_HOURLY_SIGNUP_CAP) {
      return jsonResponse(
        { ok: false, error: "Too many signups from this network. Please try again later." },
        429,
        corsHeaders
      );
    }
  }

  const unsubscribeToken = randomHexToken(16);
  const initialNotifiedAt = source === "manual" ? nowIso : null;
  await env.DB.prepare(
    `INSERT OR IGNORE INTO gigs_list (
       email_norm, email_raw, name, handle, note, topics, source, session_hash, ip_hash, country,
       is_owner, unsubscribe_token, created_at, updated_at, notified_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      emailNorm,
      emailRaw,
      name,
      handle,
      note,
      normalizedTopics,
      source,
      sessionHash,
      ipHash,
      country,
      isOwnerVal,
      unsubscribeToken,
      nowIso,
      nowIso,
      initialNotifiedAt
    )
    .run();

  if (source !== "manual") {
    const notifyWork = (async () => {
      try {
        const totalRow = await env.DB.prepare(
          `SELECT COUNT(*) AS cnt FROM gigs_list WHERE is_owner = 0`
        ).first();
        const mail = buildMailingListSignupEmail({
          email_raw: emailRaw,
          topics: normalizedTopics,
          source,
          country,
          is_owner: isOwnerVal,
          visitor_total: Number((totalRow && totalRow.cnt) || 0),
          created_at: nowIso,
          is_update: false,
        });
        const status = await deliverEmailPayload(mail, env);
        if (isSuccessfulDelivery(status)) {
          await env.DB.prepare(`UPDATE gigs_list SET notified_at = ? WHERE email_norm = ?`)
            .bind(nowIso, emailNorm)
            .run();
        }
      } catch (_) {}
    })();
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(notifyWork);
    } else {
      await notifyWork;
    }
  }

  return jsonResponse(
    { ok: true, status: "created", topics: parseMailingTopicsList(normalizedTopics) },
    200,
    corsHeaders
  );
}

async function handleGetGigsList(request, url, env, corsHeaders) {
  const auth = await verifyOwnerWaitlistAuth(request, env);
  const requireAuth = url.searchParams.get("require_auth") === "1";

  if (auth.provided && !auth.valid) {
    return jsonResponse({ ok: false, error: "Unauthorized" }, 401, corsHeaders);
  }
  if (requireAuth && !auth.valid) {
    return jsonResponse({ ok: false, error: "Owner authentication required" }, 401, corsHeaders);
  }

  const audience = normalizeAudience(url.searchParams.get("audience"));
  const isOwnerVal = audience === "owner" ? 1 : 0;
  const rangeKey = normalizeRangeKey(url.searchParams.get("range"));
  const sinceIso = rangeToSinceIso(rangeKey);
  const windowOnly = url.searchParams.get("window_only") === "1";
  const generatedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

  const [totalRow, winRow, topicRowsRes] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) AS cnt FROM gigs_list WHERE is_owner = ?`)
      .bind(isOwnerVal)
      .first(),
    rangeKey === "all"
      ? Promise.resolve(null)
      : env.DB.prepare(
          `SELECT COUNT(*) AS cnt FROM gigs_list WHERE is_owner = ? AND created_at >= ?`
        )
          .bind(isOwnerVal, sinceIso)
          .first(),
    env.DB.prepare(
      `SELECT topics, COUNT(*) AS cnt FROM gigs_list WHERE is_owner = ? GROUP BY topics`
    )
      .bind(isOwnerVal)
      .all(),
  ]);

  const total = Number((totalRow && totalRow.cnt) || 0);
  const windowCount = rangeKey === "all" ? total : Number((winRow && winRow.cnt) || 0);
  const topicCounts = { apps: 0, gigs: 0, both: 0 };
  for (const tr of (topicRowsRes && topicRowsRes.results) || []) {
    const cnt = Number(tr.cnt || 0);
    const list = parseMailingTopicsList(tr.topics);
    const hasApps = list.includes("apps");
    const hasGigs = list.includes("gigs");
    if (hasApps) topicCounts.apps += cnt;
    if (hasGigs) topicCounts.gigs += cnt;
    if (hasApps && hasGigs) topicCounts.both += cnt;
  }

  if (!auth.valid) {
    return jsonResponse(
      {
        ok: true,
        authenticated: false,
        generated_at: generatedAt,
        audience,
        range: rangeKey,
        total,
        window_count: windowCount,
        topic_counts: topicCounts,
      },
      200,
      corsHeaders
    );
  }

  const signupsSql =
    windowOnly && rangeKey !== "all"
      ? `SELECT id, email_raw, name, handle, note, topics, source, country, is_owner, created_at, updated_at
         FROM gigs_list
         WHERE is_owner = ? AND created_at >= ?
         ORDER BY created_at DESC, id DESC
         LIMIT 500`
      : `SELECT id, email_raw, name, handle, note, topics, source, country, is_owner, created_at, updated_at
         FROM gigs_list
         WHERE is_owner = ?
         ORDER BY created_at DESC, id DESC
         LIMIT 500`;

  const rowsRes =
    windowOnly && rangeKey !== "all"
      ? await env.DB.prepare(signupsSql).bind(isOwnerVal, sinceIso).all()
      : await env.DB.prepare(signupsSql).bind(isOwnerVal).all();

  const signups = ((rowsRes && rowsRes.results) || []).map((r) => {
    const topicsList = parseMailingTopicsList(r.topics);
    return {
      id: Number(r.id),
      email: r.email_raw,
      name: r.name || "",
      handle: r.handle || "",
      note: r.note || "",
      topics: topicsList.join(","),
      topics_list: topicsList,
      source: r.source || "manual",
      country: r.country || "",
      is_owner: Number(r.is_owner || 0),
      in_window: rangeKey === "all" ? true : String(r.created_at || "") >= sinceIso,
      created_at: r.created_at,
      updated_at: r.updated_at,
    };
  });

  return jsonResponse(
    {
      ok: true,
      authenticated: true,
      generated_at: generatedAt,
      audience,
      range: rangeKey,
      total,
      window_count: windowCount,
      topic_counts: topicCounts,
      signups,
    },
    200,
    corsHeaders
  );
}

const CANONICAL_GHIO_PROJECTS = {
  "/music-map": { path: "/music-map", title: "Music Map" },
  "/groove-explorer": { path: "/groove-explorer", title: "Groove Explorer" },
  "/sangha-looper": { path: "/Sangha-Looper", title: "Sangha-Looper" },
  "/crystal-transformer": { path: "/crystal-transformer", title: "Crystal Transformer" },
  "/crystals": { path: "/crystals", title: "Crystals" },
  "/lifesim": { path: "/LifeSim", title: "LifeSim" },
  "/hybridizer": { path: "/hybridizer", title: "Hybridizer" },
  "/enso-soundscapes": { path: "/Enso-Soundscapes", title: "Enso-Soundscapes" },
  "/prismata-ui": { path: "/Prismata-UI", title: "Prismata-UI" },
  "/film-lab": { path: "/film-lab", title: "Film Lab" },
  "/psychedelic-explorer": { path: "/psychedelic-explorer", title: "Psychedelic Explorer" },
  "/ai-impact": { path: "/ai-impact", title: "AI Impact" },
  "/mac-signing-guide": { path: "/mac-signing-guide", title: "Mac Signing Guide" },
  "/music-style-studio": { path: "/music-style-studio", title: "Music Style Studio" },
  "/sprig": { path: "/sprig", title: "Sprig" },
  "/spiral": { path: "/spiral", title: "Spiral" },
  "/design": { path: "/design", title: "Design" },
};

const BTRIBBLE_SUBDOMAIN_TO_PROJECT = {
  "musicmap.btribble.com": "/music-map",
  "sangha.btribble.com": "/sangha-looper",
  "crystal-transformer.btribble.com": "/crystal-transformer",
  "crystals.btribble.com": "/crystals",
  "lifesim.btribble.com": "/lifesim",
  "enso.btribble.com": "/enso-soundscapes",
  "prismata.btribble.com": "/prismata-ui",
  "filmlab.btribble.com": "/film-lab",
  "psychedelic.btribble.com": "/psychedelic-explorer",
  "ai-impact.btribble.com": "/ai-impact",
  "macsigning.btribble.com": "/mac-signing-guide",
  "stylestudio.btribble.com": "/music-style-studio",
  "spiral.btribble.com": "/spiral",
};

function resolveDwellHost(rawSite, origin, referer) {
  const candidates = [rawSite];
  for (const hdr of [origin, referer]) {
    if (hdr) {
      try {
        candidates.push(new URL(hdr).hostname);
      } catch (_) {}
    }
  }
  for (const raw of candidates) {
    const s = String(raw || "").trim().toLowerCase().replace(/^www\./, "");
    if (s) return s;
  }
  return "";
}

function normalizeDwellSite(rawSite, origin, referer, env) {
  const candidates = [rawSite];
  for (const hdr of [origin, referer]) {
    if (hdr) {
      try {
        candidates.push(new URL(hdr).hostname);
      } catch (_) {}
    }
  }
  for (const raw of candidates) {
    const s = String(raw || "").trim().toLowerCase().replace(/^www\./, "");
    if (!s) continue;
    if (s === "billtribble" || s === "billtribble.github.io" || s === "lab.btribble.com") {
      return "billtribble.github.io";
    }
    if (Object.prototype.hasOwnProperty.call(BTRIBBLE_SUBDOMAIN_TO_PROJECT, s)) {
      return "billtribble.github.io";
    }
    if (s.endsWith(".btribble.com")) {
      return "billtribble.github.io";
    }
    if (s === "billtribble-com" || s === "billtribble.com" || s === "btribble.com") {
      return "billtribble.com";
    }
    if (s === "awake-in" || s === "awake-in.com") return "awake-in.com";
    if (
      (env.ALLOW_LOCALHOST_ORIGIN === "1" || env.DEV_OUTBOX_ENABLED === "1") &&
      (s === "localhost" || s === "127.0.0.1")
    ) {
      return "billtribble.github.io";
    }
  }
  return "";
}

function normalizeDwellPage(site, rawPath, rawTitle) {
  let clean = stripCrLf(rawPath || "/", 180)
    .split("?")[0]
    .split("#")[0]
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .trim();
  if (!clean.startsWith("/")) clean = "/" + clean;
  clean = clean.replace(/\/index\.html?$/i, "/").replace(/\.html?$/i, "");
  if (clean.length > 1 && clean.endsWith("/")) clean = clean.slice(0, -1);
  if (!clean) clean = "/";

  let lower = clean.toLowerCase();
  if (
    lower === "/stats" ||
    lower.startsWith("/stats/") ||
    lower === "/review-sketches" ||
    lower.startsWith("/review-sketches/")
  ) {
    return { excluded: true };
  }

  if (site === "billtribble.github.io") {
    for (const prefix of Object.keys(CANONICAL_GHIO_PROJECTS)) {
      if (lower === prefix || lower.startsWith(prefix + "/")) {
        const meta = CANONICAL_GHIO_PROJECTS[prefix];
        return {
          excluded: false,
          pageKey: `${site}${prefix}`,
          pagePath: meta.path,
          pageTitle: meta.title,
        };
      }
    }
    if (lower === "/") {
      return {
        excluded: false,
        pageKey: `${site}/`,
        pagePath: "/",
        pageTitle: "GitHub projects home",
      };
    }
  } else if (lower === "/") {
    return {
      excluded: false,
      pageKey: `${site}/`,
      pagePath: "/",
      pageTitle: `${site} home`,
    };
  }

  let title = stripCrLf(rawTitle, 140);
  if (title) {
    title = title.split(" — ")[0].split(" – ")[0].split(" · ")[0].trim();
  }
  if (!title) {
    title = clean === "/" ? `${site} home` : clean.replace(/^\//, "");
  }

  return {
    excluded: false,
    pageKey: `${site}${lower}`,
    pagePath: clean,
    pageTitle: title.slice(0, 120),
  };
}

function computeMedianSorted(sortedNums) {
  const n = sortedNums.length;
  if (!n) return 0;
  const mid = Math.floor(n / 2);
  const val = n % 2 === 1 ? sortedNums[mid] : (sortedNums[mid - 1] + sortedNums[mid]) * 0.5;
  return Math.round(val * 100) / 100;
}

async function handlePostDwell(request, env, corsHeaders) {
  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > 4096) {
    return jsonResponse({ ok: false, error: "Payload too large" }, 413, corsHeaders);
  }

  let body;
  try {
    const rawText = await request.text();
    if (!rawText || rawText.length > 4096) {
      return jsonResponse({ ok: false, error: "Invalid payload size" }, 400, corsHeaders);
    }
    body = JSON.parse(rawText);
  } catch (_) {
    return jsonResponse({ ok: false, error: "Invalid JSON body" }, 400, corsHeaders);
  }

  const ua = request.headers.get("user-agent") || "";
  const allowLocalTestBot =
    (env.ALLOW_LOCALHOST_ORIGIN === "1" || env.DEV_OUTBOX_ENABLED === "1") &&
    Boolean(body && body.allow_test_bot === true);
  if (BOT_UA_RE.test(ua) && !allowLocalTestBot) {
    return jsonResponse({ ok: true, ignored: "bot" }, 200, corsHeaders);
  }

  const visitId = stripCrLf(body && body.visit_id, 80);
  if (!visitId || !VISIT_ID_RE.test(visitId) || visitId.startsWith("mm_hist:")) {
    return jsonResponse({ ok: false, error: "Invalid visit_id" }, 400, corsHeaders);
  }

  const origin = request.headers.get("origin") || "";
  const referer = request.headers.get("referer") || "";
  const dwellHost = resolveDwellHost(body && body.site, origin, referer);
  const site = normalizeDwellSite(body && body.site, origin, referer, env);
  if (!site) {
    return jsonResponse({ ok: false, error: "Invalid site" }, 400, corsHeaders);
  }

  let effectivePath = body && (body.path || body.page_path);
  const subdomainPrefix = BTRIBBLE_SUBDOMAIN_TO_PROJECT[dwellHost];
  if (subdomainPrefix) {
    const cleanIncoming = String(effectivePath || "/").split("?")[0].split("#")[0].trim();
    if (!cleanIncoming || cleanIncoming === "/" || cleanIncoming.toLowerCase() === "/index.html") {
      effectivePath = subdomainPrefix;
    } else if (!cleanIncoming.toLowerCase().startsWith(subdomainPrefix)) {
      effectivePath = `${subdomainPrefix}${cleanIncoming.startsWith("/") ? "" : "/"}${cleanIncoming}`;
    }
  }

  const pageNorm = normalizeDwellPage(site, effectivePath, body && body.title);
  if (pageNorm.excluded) {
    return jsonResponse({ ok: true, ignored: "excluded_path" }, 200, corsHeaders);
  }

  const rawDwell = Number(body && body.dwell_sec);
  if (!Number.isFinite(rawDwell) || rawDwell < 0) {
    return jsonResponse({ ok: false, error: "Invalid dwell_sec" }, 400, corsHeaders);
  }
  const dwellSec = Math.round(Math.max(0, Math.min(14400, rawDwell)) * 100) / 100;

  const ipRaw = request.headers.get("cf-connecting-ip") || "0.0.0.0";
  const salt = String(env.IP_HASH_SALT || "btmm-d1-default-salt-v1");
  const ipHash = await sha256Hex(`${salt}:ip:${ipRaw}`, 20);

  const rawSessionId = stripCrLf((body && (body.session_id || body.visitor_seed)) || "", 128);
  let sessionHash = "";
  let fallbackSessionHash = "";
  if (rawSessionId && VISITOR_SEED_RE.test(rawSessionId)) {
    const domainInput = `btmm-session-v1:${rawSessionId}`;
    sessionHash = (await sha256Hex(domainInput, 24)).toLowerCase();
    fallbackSessionHash = fallbackHash24(domainInput).toLowerCase();
  } else {
    const explicitHash = stripCrLf((body && body.session_hash) || "", 64).toLowerCase();
    if (SESSION_HASH_RE.test(explicitHash)) {
      sessionHash = explicitHash;
      fallbackSessionHash = explicitHash;
    } else {
      sessionHash = (await sha256Hex(`${salt}:sess:${ipRaw}:${ua}`, 24)).toLowerCase();
      fallbackSessionHash = sessionHash;
    }
  }

  const cfCountry = stripCrLf(
    (request.cf && request.cf.country) || request.headers.get("cf-ipcountry") || "",
    8
  ).toUpperCase();
  const country = cfCountry && cfCountry !== "XX" ? cfCountry : "";
  const clientReferrer = stripCrLf((body && body.referrer) || "", 240);

  const nowDate = new Date();
  const nowIso = nowDate.toISOString().replace(/\.\d{3}Z$/, "Z");
  const oneMinAgoIso = new Date(nowDate.getTime() - 60 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

  const [existingVisit, enrolledOwnerRow] = await Promise.all([
    env.DB.prepare(`SELECT session_hash, dwell_sec, is_owner FROM page_dwell_visits WHERE visit_id = ? LIMIT 1`)
      .bind(visitId)
      .first(),
    env.DB.prepare(`SELECT 1 AS ok FROM music_map_owner_sessions WHERE session_hash IN (?, ?) LIMIT 1`)
      .bind(sessionHash, fallbackSessionHash)
      .first(),
  ]);

  const isOwnerRow = Boolean(body && body.is_owner) || Boolean(enrolledOwnerRow) ? 1 : 0;

  if (existingVisit) {
    const prevOwnerSession = String(existingVisit.session_hash || "");
    if (prevOwnerSession !== sessionHash && prevOwnerSession !== fallbackSessionHash) {
      return jsonResponse({ ok: false, error: "Session mismatch for visit_id" }, 403, corsHeaders);
    }
    const nextSec = Math.max(Number(existingVisit.dwell_sec || 0), dwellSec);
    const effectiveOwner = Number(existingVisit.is_owner || 0) === 1 || isOwnerRow === 1 ? 1 : 0;
    if (nextSec > Number(existingVisit.dwell_sec || 0) || effectiveOwner > Number(existingVisit.is_owner || 0)) {
      await env.DB.prepare(
        `UPDATE page_dwell_visits
         SET dwell_sec = ?, is_owner = ?, updated_at = ?
         WHERE visit_id = ? AND session_hash = ?`
      )
        .bind(nextSec, effectiveOwner, nowIso, visitId, prevOwnerSession)
        .run();
      dwellCache.clear();
    }
    return jsonResponse(
      {
        ok: true,
        visit_id: visitId,
        dwell_sec: nextSec,
        is_owner: Boolean(effectiveOwner),
        updated: true,
      },
      200,
      corsHeaders
    );
  }

  const rateRow = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM page_dwell_visits WHERE ip_hash = ? AND created_at >= ?`
  )
    .bind(ipHash, oneMinAgoIso)
    .first();
  if (Number((rateRow && rateRow.cnt) || 0) >= IP_DWELL_NEW_VISITS_PER_MIN_CAP) {
    return jsonResponse({ ok: false, error: "Rate limit exceeded" }, 429, corsHeaders);
  }

  await env.DB.prepare(
    `INSERT INTO page_dwell_visits (
       visit_id, site, page_key, page_path, page_title, dwell_sec, source_kind,
       session_hash, is_owner, ip_hash, country, referrer, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'beacon', ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(visit_id) DO UPDATE SET
       dwell_sec = MAX(page_dwell_visits.dwell_sec, excluded.dwell_sec),
       is_owner = MAX(page_dwell_visits.is_owner, excluded.is_owner),
       page_title = CASE WHEN page_dwell_visits.page_title = '' THEN excluded.page_title ELSE page_dwell_visits.page_title END,
       updated_at = excluded.updated_at
     WHERE page_dwell_visits.session_hash = excluded.session_hash`
  )
    .bind(
      visitId,
      site,
      pageNorm.pageKey,
      pageNorm.pagePath,
      pageNorm.pageTitle,
      dwellSec,
      sessionHash,
      isOwnerRow,
      ipHash,
      country,
      clientReferrer,
      nowIso,
      nowIso
    )
    .run();

  dwellCache.clear();

  return jsonResponse(
    {
      ok: true,
      visit_id: visitId,
      site,
      page_key: pageNorm.pageKey,
      dwell_sec: dwellSec,
      is_owner: Boolean(isOwnerRow),
      updated: false,
    },
    200,
    corsHeaders
  );
}

async function handleGetDwell(request, url, env, corsHeaders) {
  const audience = normalizeAudience(url.searchParams.get("audience"));
  const isOwnerVal = audience === "owner" ? 1 : 0;
  const rangeKey = normalizeRangeKey(url.searchParams.get("range"));
  const bypassCache =
    url.searchParams.get("fresh") === "1" ||
    /(no-cache|no-store)/i.test(request.headers.get("cache-control") || "");

  const cacheKey = `${audience}:${rangeKey}`;
  const nowMs = Date.now();
  if (!bypassCache && dwellCache.has(cacheKey)) {
    const hit = dwellCache.get(cacheKey);
    if (nowMs - hit.cachedAtMs < DWELL_CACHE_TTL_MS) {
      return jsonResponse(hit.payload, 200, corsHeaders);
    }
    dwellCache.delete(cacheKey);
  }

  const sinceIso = rangeToSinceIso(rangeKey);
  const generatedAt = new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, "Z");

  const [siteAggRes, pageAggRes, sampleRes] = await Promise.all([
    env.DB.prepare(
      `SELECT
         site,
         COUNT(*) AS total_visits,
         SUM(CASE WHEN dwell_sec < 5 THEN 1 ELSE 0 END) AS bounce_lt_5s,
         SUM(CASE WHEN dwell_sec >= 5 AND dwell_sec < 30 THEN 1 ELSE 0 END) AS short_5_30s,
         SUM(CASE WHEN dwell_sec >= 30 AND dwell_sec < 120 THEN 1 ELSE 0 END) AS engaged_30_120s,
         SUM(CASE WHEN dwell_sec >= 120 THEN 1 ELSE 0 END) AS deep_120s_plus,
         ROUND(COALESCE(SUM(dwell_sec), 0), 2) AS total_dwell_sec,
         SUM(CASE WHEN source_kind = 'beacon' THEN 1 ELSE 0 END) AS beacon_visits,
         SUM(CASE WHEN source_kind != 'beacon' THEN 1 ELSE 0 END) AS backfilled_visits
       FROM page_dwell_visits
       WHERE is_owner = ? AND created_at >= ?
       GROUP BY site`
    )
      .bind(isOwnerVal, sinceIso)
      .all(),
    env.DB.prepare(
      `SELECT
         site,
         page_key,
         MAX(page_path) AS page_path,
         MAX(page_title) AS page_title,
         COUNT(*) AS total_visits,
         SUM(CASE WHEN dwell_sec < 5 THEN 1 ELSE 0 END) AS bounce_lt_5s,
         SUM(CASE WHEN dwell_sec >= 5 AND dwell_sec < 30 THEN 1 ELSE 0 END) AS short_5_30s,
         SUM(CASE WHEN dwell_sec >= 30 AND dwell_sec < 120 THEN 1 ELSE 0 END) AS engaged_30_120s,
         SUM(CASE WHEN dwell_sec >= 120 THEN 1 ELSE 0 END) AS deep_120s_plus,
         ROUND(COALESCE(SUM(dwell_sec), 0), 2) AS total_dwell_sec,
         ROUND(COALESCE(AVG(dwell_sec), 0), 2) AS avg_dwell_sec,
         SUM(CASE WHEN source_kind = 'beacon' THEN 1 ELSE 0 END) AS beacon_visits,
         SUM(CASE WHEN source_kind != 'beacon' THEN 1 ELSE 0 END) AS backfilled_visits
       FROM page_dwell_visits
       WHERE is_owner = ? AND created_at >= ?
       GROUP BY site, page_key
       ORDER BY total_visits DESC, total_dwell_sec DESC
       LIMIT 100`
    )
      .bind(isOwnerVal, sinceIso)
      .all(),
    env.DB.prepare(
      `SELECT site, page_key, dwell_sec
       FROM page_dwell_visits
       WHERE is_owner = ? AND created_at >= ?
       ORDER BY created_at DESC
       LIMIT 10000`
    )
      .bind(isOwnerVal, sinceIso)
      .all(),
  ]);

  const allSamples = [];
  const samplesBySite = new Map();
  const samplesByPage = new Map();

  for (const r of (sampleRes && sampleRes.results) || []) {
    const sec = Number(r.dwell_sec || 0);
    if (!Number.isFinite(sec) || sec < 0) continue;
    allSamples.push(sec);
    const sKey = String(r.site || "");
    const pKey = String(r.page_key || "");
    if (!samplesBySite.has(sKey)) samplesBySite.set(sKey, []);
    samplesBySite.get(sKey).push(sec);
    if (!samplesByPage.has(pKey)) samplesByPage.set(pKey, []);
    samplesByPage.get(pKey).push(sec);
  }

  allSamples.sort((a, b) => a - b);
  for (const arr of samplesBySite.values()) arr.sort((a, b) => a - b);
  for (const arr of samplesByPage.values()) arr.sort((a, b) => a - b);

  const overallBuckets = {
    bounce_lt_5s: 0,
    short_5_30s: 0,
    engaged_30_120s: 0,
    deep_120s_plus: 0,
  };
  let totalVisits = 0;
  let totalDwellSec = 0;
  let beaconVisits = 0;
  let backfilledVisits = 0;

  const siteAccum = new Map();
  for (const knownSite of ["billtribble.github.io", "billtribble.com", "awake-in.com"]) {
    siteAccum.set(knownSite, {
      site: knownSite,
      total_visits: 0,
      total_dwell_sec: 0,
      avg_dwell_sec: 0,
      median_dwell_sec: 0,
      bounce_rate_pct: 0,
      engaged_30s_plus_pct: 0,
      beacon_visits: 0,
      backfilled_visits: 0,
      buckets: {
        bounce_lt_5s: 0,
        short_5_30s: 0,
        engaged_30_120s: 0,
        deep_120s_plus: 0,
      },
    });
  }

  for (const sr of (siteAggRes && siteAggRes.results) || []) {
    const site = String(sr.site || "billtribble.github.io");
    const visits = Number(sr.total_visits || 0);
    const b0 = Number(sr.bounce_lt_5s || 0);
    const b1 = Number(sr.short_5_30s || 0);
    const b2 = Number(sr.engaged_30_120s || 0);
    const b3 = Number(sr.deep_120s_plus || 0);
    const sumSec = Math.round(Number(sr.total_dwell_sec || 0) * 100) / 100;
    const bcn = Number(sr.beacon_visits || 0);
    const bkf = Number(sr.backfilled_visits || 0);

    totalVisits += visits;
    totalDwellSec += sumSec;
    beaconVisits += bcn;
    backfilledVisits += bkf;
    overallBuckets.bounce_lt_5s += b0;
    overallBuckets.short_5_30s += b1;
    overallBuckets.engaged_30_120s += b2;
    overallBuckets.deep_120s_plus += b3;

    if (!siteAccum.has(site)) {
      siteAccum.set(site, {
        site,
        total_visits: 0,
        total_dwell_sec: 0,
        avg_dwell_sec: 0,
        median_dwell_sec: 0,
        bounce_rate_pct: 0,
        engaged_30s_plus_pct: 0,
        beacon_visits: 0,
        backfilled_visits: 0,
        buckets: {
          bounce_lt_5s: 0,
          short_5_30s: 0,
          engaged_30_120s: 0,
          deep_120s_plus: 0,
        },
      });
    }
    const sa = siteAccum.get(site);
    sa.total_visits += visits;
    sa.total_dwell_sec = Math.round((sa.total_dwell_sec + sumSec) * 100) / 100;
    sa.beacon_visits += bcn;
    sa.backfilled_visits += bkf;
    sa.buckets.bounce_lt_5s += b0;
    sa.buckets.short_5_30s += b1;
    sa.buckets.engaged_30_120s += b2;
    sa.buckets.deep_120s_plus += b3;
  }

  const byPage = ((pageAggRes && pageAggRes.results) || []).map((r) => {
    const site = String(r.site || "billtribble.github.io");
    const pageKey = String(r.page_key || `${site}/`);
    const pagePath = String(r.page_path || "/");
    const pageTitle = String(r.page_title || pagePath);
    const visits = Number(r.total_visits || 0);
    const b0 = Number(r.bounce_lt_5s || 0);
    const b1 = Number(r.short_5_30s || 0);
    const b2 = Number(r.engaged_30_120s || 0);
    const b3 = Number(r.deep_120s_plus || 0);
    const sumSec = Math.round(Number(r.total_dwell_sec || 0) * 100) / 100;
    const avgSec = visits > 0 ? Math.round((sumSec / visits) * 10) / 10 : 0;
    const medSec = computeMedianSorted(samplesByPage.get(pageKey) || []);
    const bcn = Number(r.beacon_visits || 0);
    const bkf = Number(r.backfilled_visits || 0);

    const safeUrl = `https://${site}${pagePath.startsWith("/") ? pagePath : "/" + pagePath}`;
    return {
      site,
      page_key: pageKey,
      page_path: pagePath,
      page_title: pageTitle,
      url: safeUrl,
      total_visits: visits,
      total_dwell_sec: sumSec,
      avg_dwell_sec: avgSec,
      median_dwell_sec: medSec,
      bounce_rate_pct: visits > 0 ? Math.round((b0 / visits) * 1000) / 10 : 0,
      engaged_30s_plus_pct: visits > 0 ? Math.round(((b2 + b3) / visits) * 1000) / 10 : 0,
      beacon_visits: bcn,
      backfilled_visits: bkf,
      buckets: {
        bounce_lt_5s: b0,
        short_5_30s: b1,
        engaged_30_120s: b2,
        deep_120s_plus: b3,
      },
    };
  });

  const bySite = {};
  for (const [siteKey, sa] of siteAccum.entries()) {
    const v = sa.total_visits;
    sa.avg_dwell_sec = v > 0 ? Math.round((sa.total_dwell_sec / v) * 10) / 10 : 0;
    sa.median_dwell_sec = computeMedianSorted(samplesBySite.get(siteKey) || []);
    sa.bounce_rate_pct = v > 0 ? Math.round((sa.buckets.bounce_lt_5s / v) * 1000) / 10 : 0;
    sa.engaged_30s_plus_pct =
      v > 0
        ? Math.round(((sa.buckets.engaged_30_120s + sa.buckets.deep_120s_plus) / v) * 1000) / 10
        : 0;
    bySite[siteKey] = sa;
  }

  const roundedTotalSec = Math.round(totalDwellSec * 100) / 100;
  const payload = {
    ok: true,
    audience,
    range: rangeKey,
    generated_at: generatedAt,
    summary: {
      total_visits: totalVisits,
      total_dwell_sec: roundedTotalSec,
      avg_dwell_sec: totalVisits > 0 ? Math.round((roundedTotalSec / totalVisits) * 10) / 10 : 0,
      median_dwell_sec: computeMedianSorted(allSamples),
      bounce_rate_pct:
        totalVisits > 0 ? Math.round((overallBuckets.bounce_lt_5s / totalVisits) * 1000) / 10 : 0,
      engaged_30s_plus_pct:
        totalVisits > 0
          ? Math.round(
              ((overallBuckets.engaged_30_120s + overallBuckets.deep_120s_plus) / totalVisits) * 1000
            ) / 10
          : 0,
      beacon_visits: beaconVisits,
      backfilled_visits: backfilledVisits,
    },
    buckets: overallBuckets,
    by_site: bySite,
    by_page: byPage,
  };

  dwellCache.set(cacheKey, { cachedAtMs: nowMs, payload });
  return jsonResponse(payload, 200, corsHeaders);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get("origin") || "";

    if (url.pathname.startsWith("/api/audio/")) {
      return handleAudioRangeStream(request, url, origin, env, isOriginAllowed);
    }

    if (url.pathname.startsWith("/api/awake-audio/")) {
      return handleAwakeAudioRangeStream(request, url, origin, env, isOriginAllowed);
    }

    if (url.pathname === "/api/pulse-preset") {
      return handlePulsePreset(request, origin, env);
    }

    if (url.pathname === "/api/sangha-bug") {
      return handleSanghaBugRequest(request, env);
    }

    const corsHeaders = buildCorsHeaders(origin, env);

    if (request.method === "OPTIONS") {
      if (origin && !isOriginAllowed(origin, env)) {
        return new Response(null, { status: 403 });
      }
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (origin && !isOriginAllowed(origin, env)) {
      return jsonResponse({ ok: false, error: "Forbidden origin" }, 403, corsHeaders);
    }

    if (url.pathname === "/") {
      return jsonResponse({ ok: true, service: "music-map-events" }, 200, corsHeaders);
    }

    if (url.pathname === "/api/health") {
      try {
        await ensureSchema(env.DB);
      } catch {
        // Return degraded health status below even if schema check fails
      }
      return handleDeliveryHealthCheck(url, env, corsHeaders);
    }

    if (url.pathname === "/api/dev/outbox") {
      if (env.DEV_OUTBOX_ENABLED !== "1") {
        return jsonResponse({ ok: false, error: "Not found" }, 404, corsHeaders);
      }
      if (request.method === "DELETE") {
        devOutbox.length = 0;
        return jsonResponse({ ok: true, cleared: true }, 200, corsHeaders);
      }
      return jsonResponse({ ok: true, count: devOutbox.length, items: devOutbox }, 200, corsHeaders);
    }

    try {
      await ensureSchema(env.DB);
    } catch (err) {
      return jsonResponse(
        { ok: false, error: "Database initialization error", detail: String(err && err.message ? err.message : err) },
        500,
        corsHeaders
      );
    }

    if (url.pathname === "/api/events" && request.method === "POST") {
      return handlePostEvent(request, env, ctx, corsHeaders);
    }

    if (url.pathname === "/api/enroll-owner-session" && request.method === "POST") {
      return handleEnrollOwnerSession(request, env, corsHeaders);
    }

    if (url.pathname === "/api/purge-own-session" && request.method === "POST") {
      return handlePurgeOwnSession(request, env, corsHeaders);
    }

    if (url.pathname === "/api/popular" && request.method === "GET") {
      scheduleSanghaWaitlistFlush(env, ctx);
      return handleGetPopular(request, url, env, corsHeaders);
    }

    if (url.pathname === "/api/hotlist" && request.method === "GET") {
      scheduleSanghaWaitlistFlush(env, ctx);
      return handleGetHotlist(url, env, corsHeaders);
    }

    if (url.pathname === "/api/unsubscribe" && (request.method === "GET" || request.method === "POST")) {
      return handleUnsubscribeRequest(request, url, env);
    }

    if (
      (url.pathname === "/api/sangha-interest" || url.pathname === "/api/sangha-waitlist") &&
      request.method === "POST"
    ) {
      return handlePostSanghaInterest(request, env, ctx, corsHeaders);
    }

    if (url.pathname === "/api/sangha-waitlist" && request.method === "GET") {
      scheduleSanghaWaitlistFlush(env, ctx);
      return handleGetSanghaWaitlist(request, url, env, corsHeaders);
    }

    if (
      (url.pathname === "/api/groove-explorer-interest" ||
        url.pathname === "/api/groove-explorer-waitlist") &&
      request.method === "POST"
    ) {
      return handlePostGrooveExplorerInterest(request, env, ctx, corsHeaders);
    }

    if (url.pathname === "/api/groove-explorer-waitlist" && request.method === "GET") {
      scheduleSanghaWaitlistFlush(env, ctx);
      scheduleGrooveExplorerWaitlistFlush(env, ctx);
      return handleGetGrooveExplorerWaitlist(request, url, env, corsHeaders);
    }

    if (
      (url.pathname === "/api/gigs-list" ||
        url.pathname === "/api/gigs-interest" ||
        url.pathname === "/api/mailing-list") &&
      request.method === "POST"
    ) {
      return handlePostGigsList(request, env, corsHeaders, ctx);
    }

    if (
      (url.pathname === "/api/gigs-list" || url.pathname === "/api/mailing-list") &&
      request.method === "GET"
    ) {
      return handleGetGigsList(request, url, env, corsHeaders);
    }

    if (url.pathname === "/api/waitlist-click" && request.method === "POST") {
      return handlePostWaitlistClick(request, env, corsHeaders);
    }

    if (url.pathname === "/api/sangha-platform-click" && request.method === "POST") {
      return handlePostSanghaPlatformClick(request, env, corsHeaders);
    }

    if (url.pathname === "/api/contact" && request.method === "POST") {
      return handleSiteContactRequest(request, env, corsHeaders, {
        deliverEmailPayload,
        isOriginAllowed,
        isSuccessfulDelivery,
        sha256Hex,
      });
    }

    if (url.pathname === "/api/dwell" && request.method === "POST") {
      return handlePostDwell(request, env, corsHeaders);
    }

    if (url.pathname === "/api/dwell" && request.method === "GET") {
      scheduleSanghaWaitlistFlush(env, ctx);
      return handleGetDwell(request, url, env, corsHeaders);
    }

    return jsonResponse({ ok: false, error: "Not found" }, 404, corsHeaders);
  },

  async scheduled(event, env, ctx) {
    const scheduledMs =
      env && env.__TEST_NOW_MS !== undefined && env.__TEST_NOW_MS !== null && env.__TEST_NOW_MS !== ""
        ? Number(env.__TEST_NOW_MS)
        : event &&
            typeof event.scheduledTime === "number" &&
            Number.isFinite(event.scheduledTime) &&
            event.scheduledTime > 0
          ? event.scheduledTime
          : Date.now();
    const tasks = [
      flushDueSanghaWaitlistNotifications(env, scheduledMs),
      flushDueGrooveExplorerWaitlistNotifications(env, scheduledMs),
    ];
    if (Math.floor(scheduledMs / 60000) % 5 === 0) {
      tasks.push(
        flushFailedSiteContactMessages(env, {
          deliverEmailPayload,
          isSuccessfulDelivery,
        })
      );
    }
    const work = Promise.all(tasks).then(([sangha, grooveExplorer, siteContact]) => ({
      sangha,
      grooveExplorer,
      ...(siteContact ? { siteContact } : {}),
    }));
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(work);
    }
    return await work;
  },
};

export {
  buildGrooveExplorerWaitlistEmail,
  buildSanghaWaitlistEmail,
  ensureSanghaWaitlistSchema,
  flushDueGrooveExplorerWaitlistNotifications,
  flushDueSanghaWaitlistNotifications,
};
