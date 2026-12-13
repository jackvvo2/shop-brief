/** Every Netlify Database read/write the app performs. */
import type { Q } from "./db.ts";
import { n } from "./db.ts";
import { baseQtyPerPack, round, type ParsedLine } from "../lib/pricing.ts";

export async function sha256(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export interface SnapshotInput {
  shop: string;
  weekLabel: string;
  weekIndex: number;
  source: "sample" | "paste";
  scenario: string | null;
  items: ParsedLine[];
}

export async function snapshotHash(s: SnapshotInput): Promise<string> {
  const norm = s.items.map((i) => [i.name, i.qty, i.pack.label, i.packPrice, i.vendor].join("|")).join("\n");
  return sha256(["v1", s.shop, s.weekLabel, s.weekIndex, s.source, s.scenario ?? "", norm].join("\n"));
}

/** Insert a weekly snapshot + its line items once; identical uploads reuse the existing row. */
export async function saveSnapshot(q: Q, s: SnapshotInput): Promise<{ id: number; created: boolean }> {
  const hash = await snapshotHash(s);
  const total = round(s.items.reduce((a, i) => a + i.lineTotal, 0), 2);
  const ins = await q.sql("Save weekly snapshot")<{ id: number }>`
    INSERT INTO snapshots (content_hash, shop, week_label, week_index, source, scenario, line_count, total_spend)
    VALUES (${hash}, ${s.shop}, ${s.weekLabel}, ${s.weekIndex}, ${s.source}, ${s.scenario}, ${s.items.length}, ${total})
    ON CONFLICT (content_hash) DO NOTHING
    RETURNING id`;
  if (!ins.length) {
    const found = await q.sql("Reuse existing snapshot")<{ id: number }>`SELECT id FROM snapshots WHERE content_hash = ${hash}`;
    return { id: n(found[0]?.id), created: false };
  }
  const id = n(ins[0].id);
  const it = s.items;
  if (it.length) {
    await q.sql("Save line items (bulk unnest)")`
      INSERT INTO line_items (snapshot_id, line_no, raw_name, canonical_key, canonical_name, vendor, qty,
                              pack_label, measure_kind, base_qty, pack_price, unit_price, line_total)
      SELECT ${id}::int, * FROM unnest(
        ${it.map((i) => i.lineNo)}::int[], ${it.map((i) => i.name)}::text[], ${it.map((i) => i.canonicalKey)}::text[],
        ${it.map((i) => i.canonicalName)}::text[], ${it.map((i) => i.vendor)}::text[], ${it.map((i) => i.qty)}::numeric[],
        ${it.map((i) => i.pack.label)}::text[], ${it.map((i) => i.pack.kind)}::text[], ${it.map((i) => round(baseQtyPerPack(i.pack), 3))}::numeric[],
        ${it.map((i) => i.packPrice)}::numeric[],
        ${it.map((i) => (i.pack.known ? round(i.packPrice / baseQtyPerPack(i.pack), 6) : null))}::numeric[],
        ${it.map((i) => i.lineTotal)}::numeric[])`;
  }
  return { id, created: true };
}

export interface HistoryPoint {
  snapshotId: number; weekLabel: string; vendor: string; packLabel: string; kind: string;
  /** $ per ml / g / each */
  unitPrice: number | null; prevUnitPrice: number | null; changePct: number | null; createdAt: string;
}

/** Week-over-week price history for one canonical item, computed in Postgres with LAG(). */
export async function itemHistory(q: Q, canonicalKey: string, scenario: string | null, limit = 12): Promise<HistoryPoint[]> {
  const rows = await q.sql("Item price history (LAG window)")`
    WITH per_week AS (
      SELECT s.id AS snapshot_id, s.week_label, s.week_index, s.created_at, li.measure_kind,
             MAX(li.vendor) AS vendor, MAX(li.pack_label) AS pack_label,
             SUM(li.line_total) / NULLIF(SUM(li.qty * li.base_qty), 0) AS unit_price
      FROM line_items li JOIN snapshots s ON s.id = li.snapshot_id
      WHERE li.canonical_key = ${canonicalKey}
        AND s.source = ${scenario ? "sample" : "paste"} AND s.scenario IS NOT DISTINCT FROM ${scenario}
      GROUP BY s.id, s.week_label, s.week_index, s.created_at, li.measure_kind
    )
    SELECT *, LAG(unit_price) OVER (PARTITION BY measure_kind ORDER BY created_at, week_index, snapshot_id) AS prev_unit_price
    FROM per_week ORDER BY created_at DESC, week_index DESC, snapshot_id DESC LIMIT ${limit}`;
  return rows.map((r) => {
    const up = r.unit_price === null ? null : n(r.unit_price);
    const pp = r.prev_unit_price === null ? null : n(r.prev_unit_price);
    return {
      snapshotId: n(r.snapshot_id), weekLabel: String(r.week_label), vendor: String(r.vendor), packLabel: String(r.pack_label),
      kind: String(r.measure_kind), unitPrice: up, prevUnitPrice: pp,
      changePct: up !== null && pp !== null && pp > 0 ? round(((up - pp) / pp) * 100, 1) : null,
      createdAt: new Date(String(r.created_at)).toISOString(),
    };
  });
}

export interface SavedBrief { inserted?: boolean; id: number; shop: string; scenario: string | null; weekWindow: string; lines: string[]; source: string; model: string | null; createdAt: string }

function toBrief(r: Record<string, unknown>): SavedBrief {
  const lines = typeof r.lines === "string" ? JSON.parse(r.lines) : r.lines;
  return {
    id: n(r.id), shop: String(r.shop), scenario: (r.scenario as string | null) ?? null, weekWindow: String(r.week_window),
    lines: lines as string[], source: String(r.source), model: (r.model as string | null) ?? null, createdAt: new Date(String(r.created_at)).toISOString(),
  };
}

export async function saveBrief(q: Q, b: {
  shop: string; scenario: string | null; weekWindow: string; lines: string[]; facts: unknown; source: string; model: string | null;
  prevSnapshotId: number | null; curSnapshotId: number | null;
}): Promise<SavedBrief> {
  // Identical briefs (same shop, scenario, window and text) are stored once: re-saving refreshes the existing row (migration 0003).
  const linesJson = JSON.stringify(b.lines);
  const rows = await q.sql("Save brief to history (dedupe by content hash)")`
    INSERT INTO saved_briefs (shop, scenario, week_window, lines, facts, source, model, prev_snapshot_id, cur_snapshot_id, content_hash)
    VALUES (${b.shop}, ${b.scenario}, ${b.weekWindow}, ${linesJson}::jsonb, ${JSON.stringify(b.facts)}::jsonb,
            ${b.source}, ${b.model}, ${b.prevSnapshotId}, ${b.curSnapshotId},
            md5(${b.shop}::text || '|' || COALESCE(${b.scenario}::text, '') || '|' || ${b.weekWindow}::text || '|' || (${linesJson}::jsonb)::text))
    ON CONFLICT (content_hash) DO UPDATE SET created_at = NOW(), prev_snapshot_id = EXCLUDED.prev_snapshot_id,
      cur_snapshot_id = EXCLUDED.cur_snapshot_id, model = EXCLUDED.model, source = EXCLUDED.source
    RETURNING id, shop, scenario, week_window, lines, source, model, created_at, (xmax = 0) AS inserted`;
  return { ...toBrief(rows[0]), inserted: Boolean(rows[0].inserted) };
}

export async function listBriefs(q: Q, limit = 50): Promise<{ briefs: SavedBrief[]; total: number }> {
  const rows = await q.sql("List saved briefs")`
    SELECT id, shop, scenario, week_window, lines, source, model, created_at, COUNT(*) OVER ()::int AS total
    FROM saved_briefs ORDER BY created_at DESC, id DESC LIMIT ${limit}`;
  return { briefs: rows.map(toBrief), total: rows.length ? n(rows[0].total) : 0 };
}

export async function tableCounts(q: Q): Promise<Record<string, number>> {
  const rows = await q.sql("Row counts")`
    SELECT (SELECT COUNT(*) FROM snapshots)::int AS snapshots, (SELECT COUNT(*) FROM line_items)::int AS line_items,
           (SELECT COUNT(*) FROM saved_briefs)::int AS saved_briefs, (SELECT COUNT(*) FROM ai_cache)::int AS ai_cache`;
  const r = rows[0] ?? {};
  return { snapshots: n(r.snapshots), line_items: n(r.line_items), saved_briefs: n(r.saved_briefs), ai_cache: n(r.ai_cache) };
}

export async function cacheGet(q: Q, hash: string): Promise<{ output: unknown; model: string; latencyMs: number | null } | null> {
  const rows = await q.sql("AI cache lookup")`
    UPDATE ai_cache SET hit_count = hit_count + 1, last_hit_at = NOW()
    WHERE input_hash = ${hash} RETURNING output, model, latency_ms`;
  if (!rows.length) return null;
  const o = rows[0].output;
  return { output: typeof o === "string" ? JSON.parse(o) : o, model: String(rows[0].model), latencyMs: rows[0].latency_ms === null ? null : n(rows[0].latency_ms) };
}

export async function cachePut(q: Q, hash: string, kind: "normalize" | "brief", model: string, output: unknown, latencyMs: number): Promise<void> {
  await q.sql("AI cache write")`
    INSERT INTO ai_cache (input_hash, kind, model, output, latency_ms)
    VALUES (${hash}, ${kind}, ${model}, ${JSON.stringify(output)}::jsonb, ${latencyMs})
    ON CONFLICT (input_hash) DO NOTHING`;
}

/** Fixed-window limiter. Returns allowed=false once a visitor exceeds `limit` AI calls per window. */
export async function rateLimitHit(q: Q, bucket: string, limit: number, windowSec: number): Promise<{ allowed: boolean; hits: number }> {
  const rows = await q.sql("Rate-limit check")<{ hits: number }>`
    INSERT INTO rate_limits AS r (bucket, window_start, hits) VALUES (${bucket}, NOW(), 1)
    ON CONFLICT (bucket) DO UPDATE SET
      hits = CASE WHEN r.window_start < NOW() - make_interval(secs => ${windowSec}::int) THEN 1 ELSE r.hits + 1 END,
      window_start = CASE WHEN r.window_start < NOW() - make_interval(secs => ${windowSec}::int) THEN NOW() ELSE r.window_start END
    RETURNING hits`;
  const hits = n(rows[0]?.hits);
  return { allowed: hits <= limit, hits };
}
