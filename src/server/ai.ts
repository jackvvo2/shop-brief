/**
 * Netlify AI Gateway integration.
 *
 * No API keys live in this repo or in netlify.toml. On Netlify, the AI Gateway
 * injects OPENAI_API_KEY + OPENAI_BASE_URL (and NETLIFY_AI_GATEWAY_*) into every
 * function, and the official OpenAI SDK picks them up automatically:
 *   const openai = new OpenAI();   // no key, no base URL
 * Until the first production deploy those variables don't exist, so callers
 * get { ok: false, reason: "gateway-not-injected" } and fall back to the
 * deterministic brief.
 */
import OpenAI from "openai";
import type { Q } from "./db.ts";
import { cacheGet, cachePut, rateLimitHit, sha256 } from "./repo.ts";

/** Cheapest capable models served directly by the AI Gateway; the second is a fallback if the first errors. */
export const MODELS = ["gpt-5.4-nano", "gpt-4.1-mini"] as const;
const env = (k: string): string | undefined => (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env?.[k];

/**
 * Is the Netlify AI Gateway wired into this function?
 * Any of the injected variables counts as "credentials injected" (Netlify sets
 * OPENAI_API_KEY + OPENAI_BASE_URL and NETLIFY_AI_GATEWAY_KEY/URL together, but a
 * cold or partially-initialised instance must never claim "not active" while
 * the Gateway is clearly serving). `canCall` stays strict: a live call needs a key.
 */
export function gatewayStatus() {
  const hasKey = Boolean(env("OPENAI_API_KEY"));
  const viaGateway = Boolean(env("NETLIFY_AI_GATEWAY_KEY") || env("NETLIFY_AI_GATEWAY_URL"));
  const baseUrl = Boolean(env("OPENAI_BASE_URL"));
  return { injected: hasKey || viaGateway || baseUrl, viaNetlifyGateway: viaGateway, canCall: hasKey, primaryModel: MODELS[0] };
}

export interface AiCall<T> {
  ok: boolean;
  value?: T;
  source: "ai-gateway" | "ai-cache" | "skipped";
  model: string | null;
  /** Latency of the original Gateway call (for a cache hit: what it cost when first made). */
  latencyMs: number | null;
  cacheHit: boolean;
  reason?: string;
  /** Time this request spent getting the answer (a cache hit is a few ms of SQL). */
  servedMs?: number | null;
}

// In-memory guard (per warm function instance) in front of the DB-backed limiter.
const memHits = new Map<string, { t: number; n: number }>();
const LIMIT_PER_MIN = 6;

export async function allowAiCall(q: Q | null, ip: string): Promise<boolean> {
  const now = Date.now();
  const m = memHits.get(ip);
  if (!m || now - m.t > 60_000) memHits.set(ip, { t: now, n: 1 });
  else if (++m.n > LIMIT_PER_MIN * 2) return false;
  if (memHits.size > 5000) memHits.clear();
  if (!q) return true;
  try {
    const bucket = "ai:" + (await sha256("shop-brief-rl|" + ip)).slice(0, 24);
    return (await rateLimitHit(q, bucket, LIMIT_PER_MIN, 60)).allowed;
  } catch {
    return true;
  }
}

let client: OpenAI | null = null;

async function chatJson(system: string, user: string): Promise<{ text: string; model: string; latencyMs: number }> {
  client ??= new OpenAI({ timeout: 15_000, maxRetries: 0 });
  let lastErr: unknown;
  for (const model of MODELS) {
    const t0 = Date.now();
    try {
      const res = await client.chat.completions.create({
        model,
        messages: [{ role: "system", content: system }, { role: "user", content: user }],
        response_format: { type: "json_object" },
        max_completion_tokens: 1400,
        ...(model.startsWith("gpt-5") ? { reasoning_effort: "low" as const } : { temperature: 0.2 }),
      });
      const text = res.choices[0]?.message?.content ?? "";
      if (!text) throw new Error("empty completion");
      return { text, model, latencyMs: Date.now() - t0 };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

/**
 * Cached AI call: look up sha256(task|input) in the ai_cache table first,
 * only call the AI Gateway on a miss (and only within the rate limit),
 * and store validated outputs back in Postgres.
 */
export async function cachedAi<T>(opts: {
  q: Q | null; ip: string; kind: "normalize" | "brief"; system: string; input: unknown;
  validate: (raw: unknown) => { ok: true; value: T } | { ok: false; reason: string };
}): Promise<AiCall<T>> {
  const payload = JSON.stringify(opts.input);
  const hash = await sha256(opts.kind + ":v1:" + MODELS.join(",") + ":" + opts.system + ":" + payload);
  if (opts.q) {
    try {
      const t0 = Date.now();
      const hit = await cacheGet(opts.q, hash);
      if (hit) {
        const v = opts.validate(hit.output);
        if (v.ok) return { ok: true, value: v.value, source: "ai-cache", model: hit.model, latencyMs: hit.latencyMs, cacheHit: true, servedMs: Date.now() - t0 };
      }
    } catch { /* cache is best-effort */ }
  }
  if (!gatewayStatus().canCall) {
    return { ok: false, source: "skipped", model: null, latencyMs: null, cacheHit: false, reason: "gateway-not-injected" };
  }
  if (!(await allowAiCall(opts.q, opts.ip))) {
    return { ok: false, source: "skipped", model: null, latencyMs: null, cacheHit: false, reason: "rate-limited" };
  }
  try {
    const r = await chatJson(opts.system, payload);
    let parsed: unknown;
    try { parsed = JSON.parse(r.text); } catch { return { ok: false, source: "ai-gateway", model: r.model, latencyMs: r.latencyMs, cacheHit: false, reason: "model returned invalid JSON" }; }
    const v = opts.validate(parsed);
    if (!v.ok) return { ok: false, source: "ai-gateway", model: r.model, latencyMs: r.latencyMs, cacheHit: false, reason: v.reason };
    if (opts.q) await cachePut(opts.q, hash, opts.kind, r.model, parsed, r.latencyMs).catch(() => undefined);
    return { ok: true, value: v.value, source: "ai-gateway", model: r.model, latencyMs: r.latencyMs, cacheHit: false };
  } catch (e) {
    return { ok: false, source: "ai-gateway", model: null, latencyMs: null, cacheHit: false, reason: "AI Gateway error: " + String((e as Error)?.message ?? e).slice(0, 160) };
  }
}

export const NORMALIZE_SYSTEM = [
  "You match messy vendor item names between two weeks of a cafe's purchases.",
  "You get JSON with 'thisWeek' and 'lastWeek' arrays of {key, names, kind}.",
  "Return JSON {\"matches\":[{\"thisWeek\":key,\"lastWeek\":key}]} pairing only items that are clearly the SAME product",
  "(e.g. 'Cold brew conc' = 'Cold Brew Concentrate', 'Avos' = 'Avocados'). Different sizes of cups/lids are different products.",
  "Never invent keys. Never pair different products. Return {\"matches\":[]} if unsure.",
].join(" ");

export const BRIEF_SYSTEM = [
  "You write a cafe owner's 5-line Monday ops brief from numbers that code already computed.",
  "Input JSON has 'facts' and 'draft' (a correct but robotic 5-line brief).",
  "Rewrite the draft into 5 crisp, plain-English lines a busy owner reads in 20 seconds.",
  "Rules: exactly 5 lines; line 1 starts 'Sales & labor:', line 2 'Price spikes:', line 3 'Drops & pack traps:', line 4 'Bills due:', line 5 'Action:'.",
  "Use ONLY numbers, money amounts, percentages and dates that appear in the input, copied exactly. Never compute, round or invent a number.",
  "Each line under 200 characters. No markdown, no emojis.",
  "Return JSON {\"lines\":[5 strings]}.",
].join(" ");
