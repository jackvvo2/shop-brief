/**
 * POST /api/analyze — the core pipeline:
 *  1. deterministic parse + compare (src/lib/pricing.ts)
 *  2. AI Gateway name normalisation for items that didn't match (cached in ai_cache)
 *  3. save both weeks to Netlify Database (snapshots + line_items)
 *  4. AI Gateway 5-line brief, validated so it can't invent numbers (cached in ai_cache)
 */
import { aliasDetails, analyze, sanitizeAliases, unmatchedKeys, validateAiBrief, type Analysis } from "../lib/pricing.ts";
import { getScenario, PASTE_CONTEXT } from "../lib/scenarios.ts";
import { errText, newQ, type Q } from "./db.ts";
import { saveSnapshot, tableCounts } from "./repo.ts";
import { BRIEF_SYSTEM, cachedAi, gatewayStatus, NORMALIZE_SYSTEM, type AiCall } from "./ai.ts";
import { json, readJson } from "./http.ts";
import type { AnalyzeResponse } from "../lib/types.ts";
import { MIGRATIONS } from "../lib/migrations.ts";

export const FALLBACK_LABEL = "Deterministic fallback (deploy to Netlify to activate AI Gateway)";
const MAX_TEXT = 20_000;

export async function handleAnalyze(req: Request, ip: string, qOverride?: Q | null): Promise<Response> {
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  const body = await readJson(req);
  if (!body) return json({ error: "Send JSON: {scenarioId} or {prevText, curText}" }, 400);
  const scenario = getScenario(typeof body.scenarioId === "string" ? body.scenarioId : null);
  const prevText = scenario ? scenario.prevText : String(body.prevText ?? "");
  const curText = scenario ? scenario.curText : String(body.curText ?? "");
  if (!prevText.trim() || !curText.trim()) return json({ error: "Both weeks need at least one line." }, 400);
  if (prevText.length > MAX_TEXT || curText.length > MAX_TEXT) return json({ error: "Each week is limited to 20,000 characters." }, 413);
  const ctx = scenario?.context ?? PASTE_CONTEXT;
  const t0 = Date.now();

  const q = qOverride === undefined ? newQ() : qOverride;
  let dbError: string | null = null;
  const guard = async <T>(fn: () => Promise<T>): Promise<T | null> => {
    if (!q) return null;
    try { return await fn(); } catch (e) { dbError ??= errText(e); return null; }
  };

  // 1. deterministic
  let result: Analysis = analyze(prevText, curText, ctx);
  if (!result.prev.items.length || !result.cur.items.length) {
    return json({ error: "Couldn't read any priced lines in " + (!result.prev.items.length ? "last week" : "this week") + ".",
      errors: { prev: result.prev.errors, cur: result.cur.errors } }, 422);
  }

  // 2. AI name normalisation (only when some items failed to match across weeks)
  const { newKeys, goneKeys } = unmatchedKeys(result.rows);
  let aliasNames: ReturnType<typeof aliasDetails> = [];
  let normalize: AiCall<Record<string, string>> = { ok: false, source: "skipped", model: null, latencyMs: null, cacheHit: false, reason: "all items matched deterministically" };
  if (newKeys.length && goneKeys.length) {
    const rowsForCheck = result.rows;
    normalize = await cachedAi<Record<string, string>>({
      q, ip, kind: "normalize", system: NORMALIZE_SYSTEM,
      input: { thisWeek: newKeys.slice(0, 40), lastWeek: goneKeys.slice(0, 40) },
      validate: (raw) => {
        const m = (raw as { matches?: unknown })?.matches;
        if (!Array.isArray(m)) return { ok: false, reason: "no matches array" };
        const proposed: Record<string, unknown> = {};
        for (const x of m) if (x && typeof x === "object") proposed[String((x as Record<string, unknown>).thisWeek)] = (x as Record<string, unknown>).lastWeek;
        return { ok: true, value: sanitizeAliases(proposed, rowsForCheck) };
      },
    });
    if (normalize.ok && normalize.value && Object.keys(normalize.value).length) {
      aliasNames = aliasDetails(normalize.value, rowsForCheck);
      result = analyze(prevText, curText, ctx, normalize.value);
    }
  }
  const aliases = normalize.ok ? normalize.value ?? {} : {};

  // 3. persist both weeks
  const source = scenario ? "sample" : "paste";
  const prevSnap = await guard(() => saveSnapshot(q!, { shop: ctx.shop, weekLabel: ctx.prevLabel, weekIndex: 0, source, scenario: scenario?.id ?? null, items: result.prev.items }));
  const curSnap = await guard(() => saveSnapshot(q!, { shop: ctx.shop, weekLabel: ctx.curLabel, weekIndex: 1, source, scenario: scenario?.id ?? null, items: result.cur.items }));

  // 4. AI brief, grounded in the computed facts
  const facts = result.facts;
  const brief = await cachedAi<string[]>({
    q, ip, kind: "brief", system: BRIEF_SYSTEM,
    input: { facts, draft: result.fallback },
    validate: (raw) => {
      const v = validateAiBrief((raw as { lines?: unknown })?.lines, facts);
      return v.ok ? { ok: true, value: v.lines } : v;
    },
  });
  const useAi = brief.ok && brief.value;
  const counts = await guard(() => tableCounts(q!));
  const gw = gatewayStatus();
  // A cache hit or live call is proof the Gateway is wired in, whatever this instance's env snapshot says.
  const gatewayServed = [normalize, brief].some((c) => c.cacheHit || c.source === "ai-gateway");

  const payload: AnalyzeResponse = {
    scenarioId: scenario?.id ?? null,
    context: ctx,
    rows: result.rows,
    summary: {
      biggestSpike: result.summary.biggestSpike?.key ?? null,
      biggestDrop: result.summary.biggestDrop?.key ?? null,
      packTraps: result.summary.packTraps,
      unitMismatches: result.summary.unitMismatches,
      weeklyImpact: result.summary.weeklyImpact,
      falseAlarmAvoided: result.summary.falseAlarmAvoided,
      compared: result.summary.compared,
      spendPrev: result.summary.spendPrev,
      spendCur: result.summary.spendCur,
    },
    facts,
    parse: {
      prev: { format: result.prev.format, lines: result.prev.items.length, errors: result.prev.errors },
      cur: { format: result.cur.format, lines: result.cur.items.length, errors: result.cur.errors },
    },
    aliases,
    aliasDetails: aliasNames,
    brief: {
      lines: useAi ? brief.value! : result.fallback,
      source: useAi ? brief.source : "deterministic",
      label: useAi ? (brief.cacheHit ? "AI Gateway · cached in Netlify Database" : "AI Gateway · live") :
        brief.reason === "gateway-not-injected" ? FALLBACK_LABEL : "Deterministic brief (" + (brief.reason ?? "AI unavailable") + ")",
      model: useAi ? brief.model : null,
      latencyMs: useAi ? brief.latencyMs : null,
      cacheHit: Boolean(useAi && brief.cacheHit),
      rejectedReason: useAi ? null : brief.reason ?? null,
    },
    snapshots: { prevId: prevSnap?.id ?? null, curId: curSnap?.id ?? null, created: Boolean(prevSnap?.created || curSnap?.created) },
    hood: {
      db: { connected: Boolean(q), error: dbError, queries: q?.logs ?? [], counts, migrations: MIGRATIONS },
      ai: {
        gatewayInjected: gw.injected || gatewayServed, viaNetlifyGateway: gw.viaNetlifyGateway || gatewayServed, primaryModel: gw.primaryModel,
        normalize: strip(normalize), brief: strip(brief),
      },
      totalMs: Date.now() - t0,
    },
  };
  return json(payload);
}

function strip<T>(c: AiCall<T>) {
  return { ok: c.ok, source: c.source, model: c.model, latencyMs: c.latencyMs, cacheHit: c.cacheHit, reason: c.reason ?? null, servedMs: c.servedMs ?? null };
}
