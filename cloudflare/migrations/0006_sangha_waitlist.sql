-- Additive migration 0006: Sangha Looper Early Access Waitlist (/api/sangha-interest & /api/sangha-waitlist)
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
