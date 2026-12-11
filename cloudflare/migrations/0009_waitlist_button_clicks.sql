-- Additive migration 0009: Waitlist CTA button click tracking (/api/waitlist-click)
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
