-- Cloudflare D1 Schema for Bill Tribble Music Map (Stars, Downloads, Qualified Plays, Requests & Email Anti-Spam)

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
);

CREATE INDEX IF NOT EXISTS idx_mm_events_created ON music_map_events(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_mm_events_track ON music_map_events(track_id, event_type);
CREATE INDEX IF NOT EXISTS idx_mm_events_ip_window ON music_map_events(ip_hash, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mm_events_play_lookup ON music_map_events(track_id, session_hash, play_id);
CREATE INDEX IF NOT EXISTS idx_mm_events_session ON music_map_events(session_hash);
CREATE INDEX IF NOT EXISTS idx_mm_events_owner_created ON music_map_events(is_owner, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS music_map_owner_sessions (
  session_hash TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE TABLE IF NOT EXISTS music_map_track_stars (
  track_id TEXT NOT NULL,
  session_hash TEXT NOT NULL,
  track_title TEXT NOT NULL,
  era TEXT NOT NULL DEFAULT '',
  is_owner INTEGER NOT NULL DEFAULT 0,
  starred_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  PRIMARY KEY (track_id, session_hash)
);

CREATE INDEX IF NOT EXISTS idx_mm_stars_track ON music_map_track_stars(track_id);
CREATE INDEX IF NOT EXISTS idx_mm_stars_track_owner ON music_map_track_stars(track_id, is_owner);

CREATE TABLE IF NOT EXISTS music_map_track_listeners (
  track_id TEXT NOT NULL,
  session_hash TEXT NOT NULL,
  first_played_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  last_played_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  play_count INTEGER NOT NULL DEFAULT 1,
  is_owner INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (track_id, session_hash)
);

CREATE INDEX IF NOT EXISTS idx_mm_listeners_track ON music_map_track_listeners(track_id);
CREATE INDEX IF NOT EXISTS idx_mm_listeners_track_owner ON music_map_track_listeners(track_id, is_owner);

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
);

CREATE TABLE IF NOT EXISTS music_map_email_dedup (
  dedup_key TEXT PRIMARY KEY,
  sent_at_epoch INTEGER NOT NULL,
  delivery_status TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_mm_dedup_epoch ON music_map_email_dedup(sent_at_epoch);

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
);

CREATE INDEX IF NOT EXISTS idx_mm_requests_created ON music_map_requests(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_mm_requests_track ON music_map_requests(track_id, created_at DESC);

CREATE TABLE IF NOT EXISTS pulse_presets (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  config_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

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
);

CREATE INDEX IF NOT EXISTS idx_sangha_waitlist_created ON sangha_waitlist(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_sangha_waitlist_owner_created ON sangha_waitlist(is_owner, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_sangha_waitlist_ip_created ON sangha_waitlist(ip_hash, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sangha_waitlist_pending_notify ON sangha_waitlist(notified_at, created_at);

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
);

CREATE INDEX IF NOT EXISTS idx_dwell_owner_created ON page_dwell_visits(is_owner, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_dwell_site_owner_created ON page_dwell_visits(site, is_owner, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_dwell_page_owner_created ON page_dwell_visits(page_key, is_owner, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_dwell_session ON page_dwell_visits(session_hash);
CREATE INDEX IF NOT EXISTS idx_dwell_ip_updated ON page_dwell_visits(ip_hash, updated_at DESC);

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
);

CREATE INDEX IF NOT EXISTS idx_ge_waitlist_created ON groove_explorer_waitlist(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_ge_waitlist_owner_created ON groove_explorer_waitlist(is_owner, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_ge_waitlist_ip_created ON groove_explorer_waitlist(ip_hash, created_at DESC);

CREATE TABLE IF NOT EXISTS waitlist_button_clicks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product TEXT NOT NULL CHECK (product IN ('groove_explorer', 'sangha')),
  button_id TEXT NOT NULL DEFAULT '',
  session_hash TEXT NOT NULL DEFAULT '',
  ip_hash TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT '',
  is_owner INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_wl_clicks_prod_owner_created ON waitlist_button_clicks(product, is_owner, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_wl_clicks_session ON waitlist_button_clicks(session_hash);
CREATE INDEX IF NOT EXISTS idx_wl_clicks_ip_created ON waitlist_button_clicks(ip_hash, created_at DESC);

CREATE TABLE IF NOT EXISTS sangha_platform_clicks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  platform TEXT NOT NULL CHECK (platform IN ('macos', 'windows', 'ios', 'android')),
  session_hash TEXT NOT NULL DEFAULT '',
  ip_hash TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT '',
  is_owner INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_sangha_plat_clicks_session_plat ON sangha_platform_clicks(session_hash, platform);
CREATE INDEX IF NOT EXISTS idx_sangha_plat_clicks_owner_created ON sangha_platform_clicks(is_owner, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sangha_plat_clicks_ip_created ON sangha_platform_clicks(ip_hash, created_at DESC);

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
);

CREATE INDEX IF NOT EXISTS idx_gigs_list_created ON gigs_list(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_gigs_list_owner_created ON gigs_list(is_owner, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_gigs_list_ip_created ON gigs_list(ip_hash, created_at DESC);





