/**
 * Runs the real migration and every repository query against an in-process
 * Postgres (PGlite), then drives the HTTP handlers end-to-end.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { Q } from "../src/server/db.ts";
import { cacheGet, cachePut, itemHistory, listBriefs, rateLimitHit, saveBrief, saveSnapshot, sha256, tableCounts } from "../src/server/repo.ts";
import { handleAnalyze, FALLBACK_LABEL } from "../src/server/analyzeHandler.ts";
import { handleBriefs, handleHistory, handleStatus } from "../src/server/briefsHandler.ts";
import { MODELS, BRIEF_SYSTEM, gatewayStatus } from "../src/server/ai.ts";
import { groupQueries } from "../src/lib/queryGroups.ts";
import { HISTORY_SQL_MARKER } from "../src/lib/sqlShown.ts";
import { analyze, parseLines } from "../src/lib/pricing.ts";
import { getScenario } from "../src/lib/scenarios.ts";
import { MIGRATIONS } from "../src/lib/migrations.ts";
import type { AnalyzeResponse } from "../src/lib/types.ts";

let pg: PGlite;
const newQ = () => new Q(async (strings, values) => {
  const text = strings.reduce((a, s, i) => a + s + (i < values.length ? "$" + (i + 1) : ""), "");
  return (await pg.query<Record<string, unknown>>(text, values as unknown[])).rows;
});

beforeAll(async () => {
  pg = new PGlite();
  const dir = new URL("../netlify/database/migrations/", import.meta.url);
  const files = readdirSync(dir).filter((f) => /^\d+_[a-z0-9_-]+\.sql$/.test(f)).sort();
  expect(files).toEqual(["0001_init.sql", "0002_cleanup_warmup_briefs.sql", "0003_dedupe_saved_briefs.sql"]);
  expect(files).toEqual(MIGRATIONS);
  for (const f of files) await pg.exec(readFileSync(new URL(f, dir), "utf8"));
});

const post = (url: string, body: unknown) => new Request("http://x" + url, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

describe("migration + repository", () => {
  it("creates the four core tables plus the rate limiter", async () => {
    const r = await pg.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY 1");
    expect(r.rows.map((x) => x.table_name)).toEqual(["ai_cache", "line_items", "rate_limits", "saved_briefs", "snapshots"]);
  });

  it("stores a snapshot once (content hash) with all line items", async () => {
    const q = newQ();
    const items = parseLines("Oat milk, 4, 12x1L case, 38.40, Dairy\nLemons, 1, 36ct, 9.00, Pier").items;
    const a = await saveSnapshot(q, { shop: "T", weekLabel: "W1", weekIndex: 0, source: "paste", scenario: null, items });
    const b = await saveSnapshot(q, { shop: "T", weekLabel: "W1", weekIndex: 0, source: "paste", scenario: null, items });
    expect(a.created).toBe(true);
    expect(b).toEqual({ id: a.id, created: false });
    const li = await pg.query<{ c: number }>("SELECT COUNT(*)::int c FROM line_items WHERE snapshot_id = $1", [a.id]);
    expect(li.rows[0].c).toBe(2);
    expect(q.logs.map((l) => l.label)).toEqual(["Save weekly snapshot", "Save line items (bulk unnest)", "Save weekly snapshot", "Reuse existing snapshot"]);
  });

  it("computes week-over-week history with LAG()", async () => {
    const q = newQ();
    const w2 = parseLines("Oat milk, 4, 12x1L case, 45.36, Dairy").items;
    await saveSnapshot(q, { shop: "T", weekLabel: "W2", weekIndex: 1, source: "paste", scenario: null, items: w2 });
    const h = await itemHistory(q, w2[0].canonicalKey, null);
    expect(h.map((p) => p.weekLabel)).toEqual(["W2", "W1"]);
    expect(h[0].unitPrice! * 1000).toBeCloseTo(3.78, 4);
    expect(h[0].changePct).toBe(18.1);
    expect(h[1].changePct).toBeNull();
  });

  it("saves and lists briefs with a total", async () => {
    const q = newQ();
    const lines = ["Sales & labor: a", "Price spikes: b", "Drops & pack traps: c", "Bills due: d", "Action: e"];
    const saved = await saveBrief(q, { shop: "T", scenario: "x", weekWindow: "W2 vs W1", lines, facts: { a: 1 }, source: "ai-gateway", model: "gpt-5.4-nano", prevSnapshotId: null, curSnapshotId: null });
    expect(saved.lines).toEqual(lines);
    const list = await listBriefs(q, 5);
    expect(list.total).toBe(1);
    expect(list.briefs[0].id).toBe(saved.id);
  });

  it("reads and writes the AI cache, counting hits", async () => {
    const q = newQ();
    expect(await cacheGet(q, "h1")).toBeNull();
    await cachePut(q, "h1", "brief", "gpt-5.4-nano", { lines: ["x"] }, 640);
    expect(await cacheGet(q, "h1")).toEqual({ output: { lines: ["x"] }, model: "gpt-5.4-nano", latencyMs: 640 });
    const r = await pg.query<{ hit_count: number }>("SELECT hit_count FROM ai_cache WHERE input_hash='h1'");
    expect(r.rows[0].hit_count).toBe(1);
  });

  it("rate-limits per bucket in a fixed window", async () => {
    const q = newQ();
    const res = [];
    for (let i = 0; i < 4; i++) res.push((await rateLimitHit(q, "ai:test", 3, 60)).allowed);
    expect(res).toEqual([true, true, true, false]);
    await pg.query("UPDATE rate_limits SET window_start = NOW() - interval '2 minutes' WHERE bucket = 'ai:test'");
    expect((await rateLimitHit(q, "ai:test", 3, 60))).toEqual({ allowed: true, hits: 1 });
  });

  it("counts rows", async () => {
    const c = await tableCounts(newQ());
    expect(c.snapshots).toBeGreaterThanOrEqual(2);
    expect(Object.keys(c)).toEqual(["snapshots", "line_items", "saved_briefs", "ai_cache"]);
  });
});

describe("HTTP handlers end-to-end", () => {
  it("analyze without AI Gateway env returns the labelled deterministic fallback and persists both weeks", async () => {
    delete process.env.OPENAI_API_KEY;
    const res = await handleAnalyze(post("/api/analyze", { scenarioId: "coffee-dairy-spike" }), "1.2.3.4", newQ());
    expect(res.status).toBe(200);
    const body = (await res.json()) as AnalyzeResponse;
    expect(body.brief.source).toBe("deterministic");
    expect(body.brief.label).toBe(FALLBACK_LABEL);
    expect(body.brief.lines).toHaveLength(5);
    expect(body.snapshots.prevId).toBeGreaterThan(0);
    expect(body.snapshots.curId).toBeGreaterThan(0);
    expect(body.hood.db.connected).toBe(true);
    expect(body.hood.db.queries.length).toBeGreaterThanOrEqual(4);
    expect(body.hood.ai.brief.reason).toBe("gateway-not-injected");
    expect(body.summary.packTraps).toBe(2);
  });

  it("serves the brief from ai_cache (no network) and validates it", async () => {
    const s = getScenario("clean-week")!;
    const a = analyze(s.prevText, s.curText, s.context);
    const aiLines = [
      "Sales & labor: $9,122.00 in sales (+1.2%); labor at 29.5% is under the 30.0% target.",
      "Price spikes: none this week.",
      "Drops & pack traps: no real drops and no pack traps.",
      "Bills due: Northside Dairy Co. $203.76 on Tue Dec 15.",
      "Action: No price action needed — keep current orders and re-check next Monday.",
    ];
    const hash = await sha256("brief:v1:" + MODELS.join(",") + ":" + BRIEF_SYSTEM + ":" + JSON.stringify({ facts: a.facts, draft: a.fallback }));
    await pg.query("INSERT INTO ai_cache (input_hash, kind, model, output, latency_ms) VALUES ($1,'brief','gpt-5.4-nano',$2::jsonb,812)", [hash, JSON.stringify({ lines: aiLines })]);
    const body = (await (await handleAnalyze(post("/api/analyze", { scenarioId: "clean-week" }), "1.2.3.4", newQ())).json()) as AnalyzeResponse;
    expect(body.brief).toMatchObject({ source: "ai-cache", cacheHit: true, model: "gpt-5.4-nano", latencyMs: 812, lines: aiLines });
  });

  it("ignores a cached AI brief that contains an invented number", async () => {
    const s = getScenario("pack-size-trap")!;
    const a = analyze(s.prevText, s.curText, s.context);
    const bad = [...a.fallback];
    bad[1] = "Price spikes: chai is up 99.9%.";
    const hash = await sha256("brief:v1:" + MODELS.join(",") + ":" + BRIEF_SYSTEM + ":" + JSON.stringify({ facts: a.facts, draft: a.fallback }));
    await pg.query("INSERT INTO ai_cache (input_hash, kind, model, output) VALUES ($1,'brief','m',$2::jsonb)", [hash, JSON.stringify({ lines: bad })]);
    const body = (await (await handleAnalyze(post("/api/analyze", { scenarioId: "pack-size-trap" }), "1.2.3.4", newQ())).json()) as AnalyzeResponse;
    expect(body.brief.source).toBe("deterministic");
    expect(body.brief.lines).toEqual(a.fallback);
  });

  it("analyzes pasted text and reports bad input clearly", async () => {
    const ok = await handleAnalyze(post("/api/analyze", { prevText: "Milk 1 gal x2 @ $4.00 — D", curText: "Milk 1 gal x2 @ $4.40 — D" }), "ip", newQ());
    expect(ok.status).toBe(200);
    const bad = await handleAnalyze(post("/api/analyze", { prevText: "nothing", curText: "here" }), "ip", newQ());
    expect(bad.status).toBe(422);
    expect((await handleAnalyze(post("/api/analyze", { prevText: "x".repeat(20001), curText: "y" }), "ip", newQ())).status).toBe(413);
    expect((await handleAnalyze(new Request("http://x/api/analyze"), "ip", newQ())).status).toBe(405);
  });

  it("works with no database at all (local preview)", async () => {
    const res = await handleAnalyze(post("/api/analyze", { scenarioId: "pack-size-trap" }), "ip", null);
    const body = (await res.json()) as AnalyzeResponse;
    expect(res.status).toBe(200);
    expect(body.hood.db.connected).toBe(false);
    expect(body.brief.label).toBe(FALLBACK_LABEL);
    expect((await handleBriefs(post("/api/briefs", {}), "ip", null)).status).toBe(503);
  });

  it("saves a brief through POST /api/briefs and lists it", async () => {
    const s = getScenario("coffee-dairy-spike")!;
    const lines = analyze(s.prevText, s.curText, s.context).fallback;
    const res = await handleBriefs(post("/api/briefs", { lines, facts: {}, source: "ai-gateway", model: "gpt-5.4-nano", weekWindow: "Dec 7 – Dec 13 vs Nov 30 – Dec 6", scenario: s.id }), "9.9.9.9", newQ());
    expect(res.status).toBe(201);
    const list = await (await handleBriefs(new Request("http://x/api/briefs?limit=5"), "9.9.9.9", newQ())).json();
    expect(list.briefs[0].lines).toEqual(lines);
    expect((await handleBriefs(post("/api/briefs", { lines: ["nope"] }), "9.9.9.9", newQ())).status).toBe(400);
  });

  it("keeps deterministic fallbacks out of the public history", async () => {
    const lines = ["Sales & labor: a", "Price spikes: b", "Drops & pack traps: c", "Bills due: d", "Action: e"];
    const res = await handleBriefs(post("/api/briefs", { lines, facts: {}, source: "deterministic" }), "8.8.8.8", newQ());
    expect(res.status).toBe(422);
    const list = await (await handleBriefs(new Request("http://x/api/briefs?limit=50"), "8.8.8.8", newQ())).json();
    expect(list.briefs.some((b: { source: string }) => b.source === "deterministic")).toBe(false);
  });

  it("0002 migration removes deterministic warm-up briefs, keeps AI briefs, and saving still works", async () => {
    const mig = new PGlite();
    const dir = new URL("../netlify/database/migrations/", import.meta.url);
    await mig.exec(readFileSync(new URL("0001_init.sql", dir), "utf8"));
    const ins = (source: string) => mig.query(
      "INSERT INTO saved_briefs (shop, week_window, lines, facts, source) VALUES ('T', 'W', '[]'::jsonb, '{}'::jsonb, $1)", [source]);
    await ins("deterministic"); await ins("ai-gateway"); await ins("ai-cache"); await ins("deterministic");
    await mig.exec(readFileSync(new URL("0002_cleanup_warmup_briefs.sql", dir), "utf8"));
    const left = await mig.query<{ source: string }>("SELECT source FROM saved_briefs ORDER BY id");
    expect(left.rows.map((r) => r.source)).toEqual(["ai-gateway", "ai-cache"]);
    await ins("ai-gateway");
    expect((await mig.query<{ c: number }>("SELECT COUNT(*)::int c FROM saved_briefs")).rows[0].c).toBe(3);
    await mig.exec(readFileSync(new URL("0002_cleanup_warmup_briefs.sql", dir), "utf8")); // idempotent
    expect((await mig.query<{ c: number }>("SELECT COUNT(*)::int c FROM saved_briefs")).rows[0].c).toBe(3);
  });

  it("history and status endpoints", async () => {
    const key = analyze("Oat milk, 1, 12x1L, 38.40, D", "Oat milk, 1, 12x1L, 38.40, D", getScenario("clean-week")!.context).rows[0].key;
    const h = await (await handleHistory(new Request("http://x/api/history?key=" + encodeURIComponent(key)), newQ())).json();
    expect(h.points.length).toBeGreaterThan(0);
    const st = await (await handleStatus(newQ())).json();
    expect(st.db.connected).toBe(true);
    expect(st.ai.injected).toBe(false);
  });
});

describe("Hark & Muse polish (Dec 13)", () => {
  const lines = ["Sales & labor: a", "Price spikes: b", "Drops & pack traps: c", "Bills due: d", "Action: e"];
  const base = { shop: "Dedupe", scenario: "x", weekWindow: "W", lines, facts: {}, source: "ai-gateway", model: "m", prevSnapshotId: null, curSnapshotId: null };

  it("saving an identical brief twice stores it once and refreshes the existing row", async () => {
    const q = newQ();
    const a = await saveBrief(q, base);
    const b = await saveBrief(q, base);
    expect(a.inserted).toBe(true);
    expect(b.inserted).toBe(false);
    expect(b.id).toBe(a.id);
    const c = await saveBrief(q, { ...base, lines: [...lines.slice(0, 4), "Action: different"] });
    expect(c.id).not.toBe(a.id);
    const n = await pg.query<{ c: number }>("SELECT COUNT(*)::int c FROM saved_briefs WHERE shop = 'Dedupe'");
    expect(n.rows[0].c).toBe(2);
  });

  it("0003 migration keeps only the newest of identical saved briefs and enforces uniqueness", async () => {
    const mig = new PGlite();
    const dir = new URL("../netlify/database/migrations/", import.meta.url);
    await mig.exec(readFileSync(new URL("0001_init.sql", dir), "utf8"));
    await mig.exec(readFileSync(new URL("0002_cleanup_warmup_briefs.sql", dir), "utf8"));
    const ins = (l: string, w = "W") => mig.query(
      "INSERT INTO saved_briefs (shop, scenario, week_window, lines, facts, source) VALUES ('T', 'coffee', $2, $1::jsonb, '{}'::jsonb, 'ai-gateway')", [JSON.stringify([l]), w]);
    await ins("same"); await ins("same"); await ins("other"); await ins("same", "W2");
    await mig.exec(readFileSync(new URL("0003_dedupe_saved_briefs.sql", dir), "utf8"));
    const left = await mig.query<{ id: number; w: string }>("SELECT id, week_window w FROM saved_briefs ORDER BY id");
    expect(left.rows.map((r) => r.id)).toEqual([2, 3, 4]); // id 1 (older duplicate) removed, newest kept
    await mig.exec(readFileSync(new URL("0003_dedupe_saved_briefs.sql", dir), "utf8")); // idempotent
    expect((await mig.query<{ c: number }>("SELECT COUNT(*)::int c FROM saved_briefs")).rows[0].c).toBe(3);
    await expect(mig.query("INSERT INTO saved_briefs (shop, scenario, week_window, lines, facts, source, content_hash) SELECT shop, scenario, week_window, lines, facts, source, content_hash FROM saved_briefs LIMIT 1")).rejects.toThrow();
  });

  it("AI Gateway status: any injected variable counts, and a cache hit never reports 'not active'", async () => {
    const keep = { ...process.env };
    try {
      for (const k of ["OPENAI_API_KEY", "OPENAI_BASE_URL", "NETLIFY_AI_GATEWAY_KEY", "NETLIFY_AI_GATEWAY_URL"]) delete process.env[k];
      expect(gatewayStatus()).toMatchObject({ injected: false, canCall: false });
      process.env.NETLIFY_AI_GATEWAY_URL = "https://gw.example";
      expect(gatewayStatus()).toMatchObject({ injected: true, viaNetlifyGateway: true, canCall: false });
      delete process.env.NETLIFY_AI_GATEWAY_URL;
      // cached brief is served although this instance sees no env at all -> the response still says injected
      const s = getScenario("clean-week")!;
      const a = analyze(s.prevText, s.curText, s.context);
      const hash = await sha256("brief:v1:" + MODELS.join(",") + ":" + BRIEF_SYSTEM + ":" + JSON.stringify({ facts: a.facts, draft: a.fallback }));
      const exists = await pg.query("SELECT 1 FROM ai_cache WHERE input_hash = $1", [hash]);
      expect(exists.rows.length).toBe(1);
      const body = (await (await handleAnalyze(post("/api/analyze", { scenarioId: "clean-week" }), "7.7.7.7", newQ())).json()) as AnalyzeResponse;
      expect(body.brief.cacheHit).toBe(true);
      expect(body.hood.ai.gatewayInjected).toBe(true);
      expect(body.hood.ai.viaNetlifyGateway).toBe(true);
      expect(body.hood.ai.brief.servedMs).toBeGreaterThanOrEqual(0);
      expect(body.hood.ai.brief.latencyMs).toBe(812);
      expect(body.hood.ai.normalize.reason).toBe("all items matched deterministically");
    } finally {
      for (const k of ["OPENAI_API_KEY", "OPENAI_BASE_URL", "NETLIFY_AI_GATEWAY_KEY", "NETLIFY_AI_GATEWAY_URL"]) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; }
    }
  });

  it("logs full SQL (no truncation) and groups repeated queries with a count and a deduped flag", async () => {
    const q = newQ();
    const s = getScenario("coffee-dairy-spike")!;
    const a = analyze(s.prevText, s.curText, s.context);
    await saveSnapshot(q, { shop: "G", weekLabel: "A", weekIndex: 0, source: "sample", scenario: s.id, items: a.prev.items });
    await saveSnapshot(q, { shop: "G", weekLabel: "B", weekIndex: 1, source: "sample", scenario: s.id, items: a.cur.items });
    await saveSnapshot(q, { shop: "G", weekLabel: "A", weekIndex: 0, source: "sample", scenario: s.id, items: a.prev.items }); // dedupes
    const bulk = q.logs.find((l) => l.label.startsWith("Save line items"))!;
    expect(bulk.sql.endsWith("unnest(")).toBe(false);
    expect(bulk.sql).toContain("$13::numeric[])"); // the final parameter is present, not cut at 220 chars
    const g = groupQueries(q.logs.map((l) => ({ ...l })));
    const saves = g.filter((x) => x.label === "Save weekly snapshot");
    expect(saves.map((x) => [x.count, x.deduped])).toEqual([[2, false], [1, true]]);
    expect(g.find((x) => x.label === "Reuse existing snapshot")!.count).toBe(1);
  });

  it("the history query shown in Under the hood is the real window-function SQL", async () => {
    const q = newQ();
    await itemHistory(q, "oat-milk", null);
    expect(q.logs[0].sql).toContain(HISTORY_SQL_MARKER);
  });
});
