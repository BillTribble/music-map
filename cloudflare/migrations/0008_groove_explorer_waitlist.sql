-- Additive migration 0008: Groove Explorer Max for Live Waitlist (/api/groove-explorer-interest & /api/groove-explorer-waitlist)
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
