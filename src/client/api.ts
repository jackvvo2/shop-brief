import { analyze } from "../lib/pricing.ts";
import { MIGRATIONS } from "../lib/migrations.ts";
import { getScenario, PASTE_CONTEXT } from "../lib/scenarios.ts";
import type { AnalyzeResponse, SavedBriefDTO, QueryLogDTO } from "../lib/types.ts";

export const FALLBACK_LABEL = "Deterministic fallback (deploy to Netlify to activate AI Gateway)";

async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
  const ct = res.headers.get("content-type") ?? "";
  if (!ct.includes("application/json")) throw Object.assign(new Error("API offline"), { offline: true });
  const body = await res.json();
  if (!res.ok) throw Object.assign(new Error(body?.error ?? "Request failed (" + res.status + ")"), { status: res.status, body });
  return body as T;
}

/** Runs the same deterministic engine in the browser when the Netlify Functions aren't reachable. */
export function analyzeLocally(input: { scenarioId?: string; prevText?: string; curText?: string }): AnalyzeResponse {
  const sc = getScenario(input.scenarioId);
  const ctx = sc?.context ?? PASTE_CONTEXT;
  const a = analyze(sc?.prevText ?? input.prevText ?? "", sc?.curText ?? input.curText ?? "", ctx);
  const off = { ok: false, source: "skipped", model: null, latencyMs: null, cacheHit: false, reason: "API offline (static preview)", servedMs: null };
  return {
    scenarioId: sc?.id ?? null, context: ctx, rows: a.rows,
    summary: {
      biggestSpike: a.summary.biggestSpike?.key ?? null, biggestDrop: a.summary.biggestDrop?.key ?? null,
      packTraps: a.summary.packTraps, unitMismatches: a.summary.unitMismatches, weeklyImpact: a.summary.weeklyImpact,
      falseAlarmAvoided: a.summary.falseAlarmAvoided, compared: a.summary.compared, spendPrev: a.summary.spendPrev, spendCur: a.summary.spendCur,
    },
    facts: a.facts,
    parse: { prev: { format: a.prev.format, lines: a.prev.items.length, errors: a.prev.errors }, cur: { format: a.cur.format, lines: a.cur.items.length, errors: a.cur.errors } },
    aliases: {},
    aliasDetails: [],
    brief: { lines: a.fallback, source: "deterministic", label: FALLBACK_LABEL, model: null, latencyMs: null, cacheHit: false, rejectedReason: "API offline" },
    snapshots: { prevId: null, curId: null, created: false },
    hood: {
      db: { connected: false, error: null, queries: [], counts: null, migrations: MIGRATIONS },
      ai: { gatewayInjected: false, viaNetlifyGateway: false, primaryModel: "gpt-5.4-nano", normalize: off, brief: off },
      totalMs: 0, offline: true,
    },
  };
}

export async function runAnalyze(input: { scenarioId?: string; prevText?: string; curText?: string }): Promise<AnalyzeResponse> {
  try {
    return await getJson<AnalyzeResponse>("/api/analyze", { method: "POST", body: JSON.stringify(input) });
  } catch (e) {
    if ((e as { offline?: boolean }).offline || e instanceof TypeError) return analyzeLocally(input);
    throw e;
  }
}

export async function fetchBriefs(): Promise<{ briefs: SavedBriefDTO[]; total: number; dbConnected: boolean; queries: QueryLogDTO[] }> {
  try {
    return await getJson("/api/briefs?limit=50");
  } catch {
    return { briefs: [], total: 0, dbConnected: false, queries: [] };
  }
}

export async function saveBriefApi(payload: Record<string, unknown>): Promise<{ saved: SavedBriefDTO; queries: QueryLogDTO[] }> {
  return getJson("/api/briefs", { method: "POST", body: JSON.stringify(payload) });
}

export interface HistoryPointDTO { snapshotId: number; weekLabel: string; vendor: string; packLabel: string; kind: string; unitPrice: number | null; prevUnitPrice: number | null; changePct: number | null; createdAt: string }

export async function fetchHistory(key: string, scenario: string | null): Promise<{ points: HistoryPointDTO[]; dbConnected: boolean; queries: QueryLogDTO[] }> {
  try {
    return await getJson("/api/history?key=" + encodeURIComponent(key) + (scenario ? "&scenario=" + encodeURIComponent(scenario) : ""));
  } catch {
    return { points: [], dbConnected: false, queries: [] };
  }
}
