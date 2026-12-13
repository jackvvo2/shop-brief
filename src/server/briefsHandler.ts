import { BRIEF_PREFIXES } from "../lib/pricing.ts";
import { newQ, type Q } from "./db.ts";
import { itemHistory, listBriefs, saveBrief, tableCounts } from "./repo.ts";
import { gatewayStatus } from "./ai.ts";
import { json, readJson, softLimit } from "./http.ts";
import { MIGRATIONS } from "../lib/migrations.ts";

const DB_OFF = { error: "Netlify Database isn't connected here (local preview). Deploy to Netlify to save history.", dbConnected: false };

export async function handleBriefs(req: Request, ip: string, qOverride?: Q | null): Promise<Response> {
  const q = qOverride === undefined ? newQ() : qOverride;
  if (req.method === "GET") {
    if (!q) return json({ briefs: [], total: 0, dbConnected: false, queries: [] });
    const limit = Math.min(100, Math.max(1, Number(new URL(req.url).searchParams.get("limit")) || 50));
    try {
      const r = await listBriefs(q, limit);
      return json({ ...r, dbConnected: true, queries: q.logs });
    } catch (e) {
      return json({ briefs: [], total: 0, dbConnected: true, error: String((e as Error).message).slice(0, 200), queries: q.logs }, 500);
    }
  }
  if (req.method !== "POST") return json({ error: "GET or POST" }, 405);
  if (!q) return json(DB_OFF, 503);
  if (!softLimit("save:" + ip, 10)) return json({ error: "Easy there — 10 saves per minute." }, 429);
  const b = await readJson(req);
  const lines = b?.lines;
  if (!b || !Array.isArray(lines) || lines.length !== 5 || !lines.every((l, i) => typeof l === "string" && l.length <= 320 && l.startsWith(BRIEF_PREFIXES[i]))) {
    return json({ error: "A brief is exactly 5 lines, each starting with its section label." }, 400);
  }
  const str = (v: unknown, max = 120) => (typeof v === "string" && v.trim() ? v.slice(0, max) : null);
  const id = (v: unknown) => (Number.isInteger(v) && (v as number) > 0 ? (v as number) : null);
  const facts = b.facts && typeof b.facts === "object" ? b.facts : {};
  if (JSON.stringify(facts).length > 12_000) return json({ error: "facts too large" }, 413);
  if (!["ai-gateway", "ai-cache"].includes(String(b.source))) {
    return json({ error: "Only briefs written by AI Gateway are saved to the public history." }, 422);
  }
  const source = String(b.source);
  try {
    const saved = await saveBrief(q, {
      shop: str(b.shop) ?? "Harbor Roast Cafe", scenario: str(b.scenario, 60), weekWindow: str(b.weekWindow) ?? "This week",
      lines: lines as string[], facts, source, model: str(b.model, 60),
      prevSnapshotId: id(b.prevSnapshotId), curSnapshotId: id(b.curSnapshotId),
    });
    return json({ saved, queries: q.logs }, 201);
  } catch (e) {
    return json({ error: "Couldn't save: " + String((e as Error).message).slice(0, 160), queries: q.logs }, 500);
  }
}

export async function handleHistory(req: Request, qOverride?: Q | null): Promise<Response> {
  const q = qOverride === undefined ? newQ() : qOverride;
  const params = new URL(req.url).searchParams;
  const key = (params.get("key") ?? "").slice(0, 120);
  const scenario = (params.get("scenario") ?? "").slice(0, 60) || null;
  if (!key) return json({ error: "?key= required" }, 400);
  if (!q) return json({ points: [], dbConnected: false, queries: [] });
  try {
    return json({ points: await itemHistory(q, key, scenario), dbConnected: true, queries: q.logs });
  } catch (e) {
    return json({ points: [], error: String((e as Error).message).slice(0, 200), queries: q.logs }, 500);
  }
}

export async function handleStatus(qOverride?: Q | null): Promise<Response> {
  const q = qOverride === undefined ? newQ() : qOverride;
  let counts: Record<string, number> | null = null;
  let error: string | null = null;
  if (q) {
    try { counts = await tableCounts(q); } catch (e) { error = String((e as Error).message).slice(0, 200); }
  }
  return json({ db: { connected: Boolean(q), counts, error, queries: q?.logs ?? [], migrations: MIGRATIONS }, ai: gatewayStatus() });
}
