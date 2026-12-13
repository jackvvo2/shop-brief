-- Public history should only show real AI Gateway briefs (live or cache-served).
-- Remove the deterministic warm-up entry saved before AI Gateway was active.
-- saved_briefs is a leaf table (nothing references it), so this is a plain delete.
DELETE FROM saved_briefs WHERE source = 'deterministic';
