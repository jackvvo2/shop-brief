/**
 * Thin, instrumented wrapper over Netlify Database (@netlify/database).
 * Every query is timed and logged so the UI's "Under the Hood" panel can show
 * judges exactly which SQL ran, how long it took and how many rows came back.
 */
import { getDatabase, MissingDatabaseConnectionError } from "@netlify/database";

export interface QueryLog { label: string; sql: string; ms: number; rows: number; error?: string }

/** Executes a tagged-template query and resolves to row objects. */
export type Exec = (strings: TemplateStringsArray, values: unknown[]) => Promise<Record<string, unknown>[]>;

export class Q {
  readonly logs: QueryLog[] = [];
  private readonly exec: Exec;
  constructor(exec: Exec) {
    this.exec = exec;
  }

  /** q.sql("label")`SELECT ... ${value}` — interpolated values are always parameterised. */
  sql(label: string) {
    return async <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T[]> => {
      const t0 = performance.now();
      const preview = strings.reduce((a, s, i) => a + s + (i < values.length ? "$" + (i + 1) : ""), "")
        .replace(/\s+/g, " ").trim().slice(0, 1400);
      try {
        const rows = await this.exec(strings, values);
        this.logs.push({ label, sql: preview, ms: Math.round(performance.now() - t0), rows: rows.length });
        return rows as T[];
      } catch (e) {
        this.logs.push({ label, sql: preview, ms: Math.round(performance.now() - t0), rows: 0, error: errText(e) });
        throw e;
      }
    };
  }
}

/** Waddler wraps driver errors as "Failed query: <sql>"; surface the driver's own message instead. */
export function errText(e: unknown): string {
  const err = e as { message?: string; cause?: { message?: string } };
  const msg = err?.cause?.message ?? err?.message ?? String(e);
  return msg.replace(/s+/g, " ").trim().slice(0, 200);
}

type Db = ReturnType<typeof getDatabase>;
let cached: Db | null | undefined;

/** Returns null when running outside Netlify (no NETLIFY_DB_URL injected). */
export function netlifyDb(): Db | null {
  if (cached !== undefined) return cached;
  try {
    cached = getDatabase();
  } catch (e) {
    if (!(e instanceof MissingDatabaseConnectionError)) console.error("[db] init failed", e);
    cached = null;
  }
  return cached;
}

/** A fresh query logger bound to Netlify Database's `sql` tagged template. */
export function newQ(): Q | null {
  const db = netlifyDb();
  if (!db) return null;
  const tag = db.sql as unknown as (s: TemplateStringsArray, ...v: unknown[]) => PromiseLike<Record<string, unknown>[]>;
  return new Q(async (strings, values) => await tag(strings, ...values));
}

/** Postgres NUMERIC comes back as a string; convert defensively. */
export const n = (v: unknown): number => (v === null || v === undefined ? NaN : Number(v));
