import type { AliasDetail, BriefFacts, CompareRow, ParseError, ShopContext } from "./pricing.ts";

export interface QueryLogDTO { label: string; sql: string; ms: number; rows: number; error?: string }
export interface AiCallDTO { ok: boolean; source: string; model: string | null; latencyMs: number | null; cacheHit: boolean; reason: string | null; servedMs: number | null }

export interface AnalyzeResponse {
  scenarioId: string | null;
  context: ShopContext;
  rows: CompareRow[];
  summary: {
    biggestSpike: string | null; biggestDrop: string | null; packTraps: number; unitMismatches: number;
    weeklyImpact: number; falseAlarmAvoided: number; compared: number; spendPrev: number; spendCur: number;
  };
  facts: BriefFacts;
  parse: {
    prev: { format: string; lines: number; errors: ParseError[] };
    cur: { format: string; lines: number; errors: ParseError[] };
  };
  aliases: Record<string, string>;
  /** The same matches, with the item names as written on each receipt (shown in Under the Hood). */
  aliasDetails: AliasDetail[];
  brief: {
    lines: string[]; source: string; label: string; model: string | null; latencyMs: number | null;
    cacheHit: boolean; rejectedReason: string | null;
  };
  snapshots: { prevId: number | null; curId: number | null; created: boolean };
  hood: {
    db: { connected: boolean; error: string | null; queries: QueryLogDTO[]; counts: Record<string, number> | null; migrations: string[] };
    ai: { gatewayInjected: boolean; viaNetlifyGateway: boolean; primaryModel: string; normalize: AiCallDTO; brief: AiCallDTO };
    totalMs: number;
    offline?: boolean;
  };
}

export interface SavedBriefDTO { inserted?: boolean; id: number; shop: string; scenario: string | null; weekWindow: string; lines: string[]; source: string; model: string | null; createdAt: string }
