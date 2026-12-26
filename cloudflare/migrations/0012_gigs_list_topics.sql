-- Additive migration 0012: Mailing list topics (apps / gigs) & owner notification timestamp on gigs_list
ALTER TABLE gigs_list ADD COLUMN topics TEXT NOT NULL DEFAULT 'gigs';
ALTER TABLE gigs_list ADD COLUMN notified_at TEXT;
UPDATE gigs_list SET notified_at = created_at WHERE notified_at IS NULL;
