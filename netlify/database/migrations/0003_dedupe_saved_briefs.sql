-- Identical saved briefs (same shop, scenario, week window and text) are stored once.
-- 1) add a content hash, 2) keep only the newest row per hash, 3) enforce uniqueness so saveBrief can ON CONFLICT.
ALTER TABLE saved_briefs ADD COLUMN IF NOT EXISTS content_hash TEXT;

UPDATE saved_briefs
SET content_hash = md5(shop || '|' || COALESCE(scenario, '') || '|' || week_window || '|' || lines::text)
WHERE content_hash IS NULL;

DELETE FROM saved_briefs a
USING saved_briefs b
WHERE a.content_hash = b.content_hash
  AND (a.created_at, a.id) < (b.created_at, b.id);

CREATE UNIQUE INDEX IF NOT EXISTS saved_briefs_content_hash_uniq ON saved_briefs (content_hash);
