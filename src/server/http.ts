export const json = (data: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra },
  });

export async function readJson(req: Request, maxBytes = 64_000): Promise<Record<string, unknown> | null> {
  const text = await req.text().catch(() => "");
  if (!text || text.length > maxBytes) return null;
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const memSaves = new Map<string, { t: number; n: number }>();
/** Tiny in-memory limiter for write endpoints (per warm instance). */
export function softLimit(ip: string, perMinute: number): boolean {
  const now = Date.now();
  const m = memSaves.get(ip);
  if (!m || now - m.t > 60_000) { memSaves.set(ip, { t: now, n: 1 }); return true; }
  if (memSaves.size > 5000) memSaves.clear();
  return ++m.n <= perMinute;
}
