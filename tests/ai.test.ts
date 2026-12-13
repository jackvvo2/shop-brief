/**
 * Exercises the real OpenAI SDK path against a local mock of the AI Gateway
 * (OPENAI_BASE_URL), exactly how Netlify injects it in production.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { Q } from "../src/server/db.ts";
import { handleAnalyze } from "../src/server/analyzeHandler.ts";
import type { AnalyzeResponse } from "../src/lib/types.ts";

let server: Server;
let pg: PGlite;
const seen: { model: string; auth: string; system: string }[] = [];
let mode: "ok" | "invent" | "primary-down" = "ok";

const newQ = () => new Q(async (strings, values) => {
  const text = strings.reduce((a, s, i) => a + s + (i < values.length ? "$" + (i + 1) : ""), "");
  return (await pg.query<Record<string, unknown>>(text, values as unknown[])).rows;
});
const post = (body: unknown) => new Request("http://x/api/analyze", { method: "POST", body: JSON.stringify(body) });

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(readFileSync(new URL("../netlify/database/migrations/0001_init.sql", import.meta.url), "utf8"));
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw);
      const system: string = body.messages[0].content;
      const input = JSON.parse(body.messages[1].content);
      seen.push({ model: body.model, auth: String(req.headers.authorization), system });
      if (mode === "primary-down" && body.model === "gpt-5.4-nano") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "model unavailable" } }));
        return;
      }
      let content: unknown;
      if (system.startsWith("You match")) {
        content = { matches: [{ thisWeek: input.thisWeek[0].key, lastWeek: input.lastWeek[0].key }] };
      } else {
        const lines = [...input.draft];
        if (mode === "invent") lines[1] = "Price spikes: everything is up 42% somehow.";
        content = { lines };
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "x", object: "chat.completion", created: 0, model: body.model,
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify(content) } }] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  process.env.OPENAI_API_KEY = "dummy";
  process.env.OPENAI_BASE_URL = "http://127.0.0.1:" + port + "/v1";
});

afterAll(() => {
  server.close();
  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_BASE_URL;
});

describe("AI Gateway path (mocked gateway)", () => {
  it("calls the gateway once, validates, caches in ai_cache, then serves cache hits", async () => {
    const first = (await (await handleAnalyze(post({ scenarioId: "coffee-dairy-spike" }), "5.5.5.5", newQ())).json()) as AnalyzeResponse;
    expect(first.brief).toMatchObject({ source: "ai-gateway", cacheHit: false, model: "gpt-5.4-nano" });
    expect(first.brief.label).toBe("AI Gateway · live");
    expect(seen.at(-1)!.auth).toBe("Bearer dummy");
    const calls = seen.length;
    const second = (await (await handleAnalyze(post({ scenarioId: "coffee-dairy-spike" }), "5.5.5.5", newQ())).json()) as AnalyzeResponse;
    expect(second.brief).toMatchObject({ source: "ai-cache", cacheHit: true, model: "gpt-5.4-nano" });
    expect(seen.length).toBe(calls);
    const c = await pg.query<{ hit_count: number }>("SELECT hit_count FROM ai_cache WHERE kind='brief'");
    expect(c.rows[0].hit_count).toBe(1);
  });

  it("uses AI name matching for items the deterministic matcher missed", async () => {
    const res = (await (await handleAnalyze(post({
      prevText: "Sugar-free van syr 750ml x4 @ $8.10 — Gull & Grain Supply",
      curText: "Vanilla syrup SF 750 ml x4 @ $9.05 — Gull & Grain Supply",
    }), "6.6.6.6", newQ())).json()) as AnalyzeResponse;
    expect(res.hood.ai.normalize.ok).toBe(true);
    expect(Object.keys(res.aliases)).toHaveLength(1);
    expect(res.aliasDetails).toHaveLength(1);
    expect(res.aliasDetails[0]).toMatchObject({ lastWeekName: "Sugar-free van syr", thisWeekName: "Vanilla syrup SF" });
    expect(res.aliasDetails[0].thisWeekKey).toBe(Object.keys(res.aliases)[0]);
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]).toMatchObject({ status: "spike", truePct: 11.7 });
  });

  it("rejects an AI brief with an invented number and falls back", async () => {
    mode = "invent";
    const before = (await pg.query<{ c: number }>("SELECT COUNT(*)::int c FROM ai_cache WHERE kind='brief'")).rows[0].c;
    const res = (await (await handleAnalyze(post({ scenarioId: "pack-size-trap" }), "7.7.7.7", newQ())).json()) as AnalyzeResponse;
    expect(res.brief.source).toBe("deterministic");
    expect(res.brief.rejectedReason).toBe("number 42 is not in the computed facts");
    const cached = await pg.query<{ c: number }>("SELECT COUNT(*)::int c FROM ai_cache WHERE kind='brief'");
    expect(cached.rows[0].c).toBe(before); // invalid outputs are never cached
    mode = "ok";
  });

  it("falls back to the second model if the first errors", async () => {
    mode = "primary-down";
    const res = (await (await handleAnalyze(post({ scenarioId: "clean-week" }), "8.8.8.8", newQ())).json()) as AnalyzeResponse;
    expect(res.brief).toMatchObject({ source: "ai-gateway", model: "gpt-4.1-mini" });
    mode = "ok";
  });

  it("rate-limits AI calls per visitor (6/min) and falls back gracefully", async () => {
    const reasons: (string | null)[] = [];
    for (let i = 0; i < 8; i++) {
      const res = (await (await handleAnalyze(post({ prevText: "Milk 1 gal x1 @ $4.00 — D", curText: "Milk 1 gal x1 @ $" + (4.1 + i / 100).toFixed(2) + " — D" }), "9.9.9.9", newQ())).json()) as AnalyzeResponse;
      reasons.push(res.brief.rejectedReason);
    }
    expect(reasons.slice(0, 6).every((r) => r === null)).toBe(true);
    expect(reasons.slice(6)).toEqual(["rate-limited", "rate-limited"]);
  });
});
