-- Additive migration 0010: Sangha platform interest click tracking (/api/sangha-platform-click)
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
