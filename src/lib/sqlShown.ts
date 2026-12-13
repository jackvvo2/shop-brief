/** The week-over-week window-function query used by /api/history (src/server/repo.ts), shown in "Under the hood". */
export const HISTORY_SQL_SHOWN = [
  "SELECT *,",
  "  LAG(unit_price) OVER (PARTITION BY measure_kind ORDER BY created_at, week_index, snapshot_id) AS prev_unit_price",
  "FROM per_week  -- per_week = SUM(line_total) / SUM(qty * base_qty) per snapshot, joined to line_items",
  "ORDER BY created_at DESC LIMIT 12;",
].join("\n");
export const HISTORY_SQL_MARKER = "LAG(unit_price) OVER (PARTITION BY measure_kind ORDER BY created_at, week_index, snapshot_id) AS prev_unit_price";
