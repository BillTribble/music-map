-- Additive migration 0007: Privacy-safe active dwell-time buckets (<5s bounce · 5–30s · 30s–2m · 2m+)
-- Zero cookies, zero PII; separated cleanly into Visitors (is_owner = 0) and Only me (is_owner = 1).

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

-- Backfill historical Music Map listening visits (per session_hash + UTC day) into page_dwell_visits
-- so /stats/ renders real Visitors and Only me Music Map dwell buckets immediately on launch.
INSERT OR IGNORE INTO page_dwell_visits (
  visit_id,
  site,
  page_key,
  page_path,
  page_title,
  dwell_sec,
  source_kind,
  session_hash,
  is_owner,
  ip_hash,
  country,
  referrer,
  created_at,
  updated_at
)
SELECT
  'mm_hist:' || session_hash || ':' || substr(created_at, 1, 10) AS visit_id,
  'billtribble.github.io' AS site,
  'billtribble.github.io/music-map' AS page_key,
  '/music-map' AS page_path,
  'Music Map' AS page_title,
  ROUND(
    MIN(
      14400.0,
      MAX(
        COALESCE(SUM(listened_sec), 0.0),
        MAX(0.0, (julianday(MAX(created_at)) - julianday(MIN(created_at))) * 86400.0)
      )
    ),
    2
  ) AS dwell_sec,
  'music_map_backfill' AS source_kind,
  session_hash,
  MAX(is_owner) AS is_owner,
  MAX(ip_hash) AS ip_hash,
  MAX(country) AS country,
  MAX(referrer) AS referrer,
  MIN(created_at) AS created_at,
  MAX(created_at) AS updated_at
FROM music_map_events
WHERE event_type = 'play'
GROUP BY session_hash, substr(created_at, 1, 10);
