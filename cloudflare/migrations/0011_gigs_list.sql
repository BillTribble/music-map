-- Additive migration 0011: Gigs & Events Mailing List (/api/gigs-list & /api/gigs-interest)
CREATE TABLE IF NOT EXISTS gigs_list (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email_norm TEXT NOT NULL UNIQUE,
  email_raw TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  handle TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  session_hash TEXT NOT NULL DEFAULT '',
  ip_hash TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT '',
  is_owner INTEGER NOT NULL DEFAULT 0,
  unsubscribe_token TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_gigs_list_created ON gigs_list(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_gigs_list_owner_created ON gigs_list(is_owner, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_gigs_list_ip_created ON gigs_list(ip_hash, created_at DESC);
