import type { QueryLogDTO } from "./types.ts";

export type QGroup = QueryLogDTO & { count: number; deduped: boolean };
/** One row per distinct query: repeats (two weekly snapshots, two cache lookups) collapse into "x2". */
export function groupQueries(qs: QueryLogDTO[]): QGroup[] {
  const out = new Map<string, QGroup>();
  for (const q of qs) {
    const deduped = !q.error && q.rows === 0 && /^INSERT\b/i.test(q.sql) && /ON CONFLICT[^;]*DO NOTHING/i.test(q.sql);
    const k = q.label + "|" + q.sql + "|" + deduped;
    const g = out.get(k);
    if (g) { g.count += 1; g.ms += q.ms; g.rows += q.rows; } else out.set(k, { ...q, count: 1, deduped });
  }
  return [...out.values()];
}
