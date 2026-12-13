-- Shop Brief schema. Applied automatically by Netlify Database on every deploy.

-- One weekly vendor snapshot (a pasted receipt / price list or a sample week).
CREATE TABLE IF NOT EXISTS snapshots (
  id            SERIAL PRIMARY KEY,
  content_hash  TEXT NOT NULL UNIQUE,          -- sha256 of the normalised lines: identical uploads are stored once
  shop          TEXT NOT NULL,
  week_label    TEXT NOT NULL,
  week_index    INTEGER NOT NULL DEFAULT 0,    -- 0 = last week, 1 = this week (ordering for history)
  source        TEXT NOT NULL CHECK (source IN ('sample', 'paste')),
  scenario      TEXT,
  line_count    INTEGER NOT NULL,
  total_spend   NUMERIC(12, 2) NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Every parsed vendor line, with the deterministic unit-normalised price.
CREATE TABLE IF NOT EXISTS line_items (
  id              SERIAL PRIMARY KEY,
  snapshot_id     INTEGER NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
  line_no         INTEGER NOT NULL,
  raw_name        TEXT NOT NULL,
  canonical_key   TEXT NOT NULL,
  canonical_name  TEXT NOT NULL,
  vendor          TEXT NOT NULL,
  qty             NUMERIC(12, 3) NOT NULL,
  pack_label      TEXT NOT NULL,
  measure_kind    TEXT NOT NULL CHECK (measure_kind IN ('volume', 'mass', 'count')),
  base_qty        NUMERIC(14, 3) NOT NULL,     -- ml, g or each per pack
  pack_price      NUMERIC(12, 4) NOT NULL,
  unit_price      NUMERIC(14, 6),              -- $ per ml / g / each (NULL when the pack size is unknown)
  line_total      NUMERIC(12, 2) NOT NULL
);
CREATE INDEX IF NOT EXISTS line_items_canonical_idx ON line_items (canonical_key, snapshot_id);
CREATE INDEX IF NOT EXISTS line_items_snapshot_idx ON line_items (snapshot_id);

-- Saved 5-line Monday ops briefs (the history list).
CREATE TABLE IF NOT EXISTS saved_briefs (
  id               SERIAL PRIMARY KEY,
  shop             TEXT NOT NULL,
  scenario         TEXT,
  week_window      TEXT NOT NULL,
  lines            JSONB NOT NULL,             -- exactly 5 strings
  facts            JSONB NOT NULL,             -- the code-computed numbers the brief was written from
  source           TEXT NOT NULL,              -- ai-gateway | ai-cache | deterministic
  model            TEXT,
  prev_snapshot_id INTEGER REFERENCES snapshots(id) ON DELETE SET NULL,
  cur_snapshot_id  INTEGER REFERENCES snapshots(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS saved_briefs_created_idx ON saved_briefs (created_at DESC);

-- AI Gateway response cache, keyed by sha256 of (task, model, exact input).
CREATE TABLE IF NOT EXISTS ai_cache (
  input_hash   TEXT PRIMARY KEY,
  kind         TEXT NOT NULL CHECK (kind IN ('normalize', 'brief')),
  model        TEXT NOT NULL,
  output       JSONB NOT NULL,
  latency_ms   INTEGER,
  hit_count    INTEGER NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_hit_at  TIMESTAMPTZ
);

-- Per-visitor rate limit for AI Gateway calls (the IP is stored only as a salted sha256).
CREATE TABLE IF NOT EXISTS rate_limits (
  bucket        TEXT PRIMARY KEY,
  window_start  TIMESTAMPTZ NOT NULL,
  hits          INTEGER NOT NULL
);
