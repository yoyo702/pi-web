import type { ContextUsage, ContextCompactionTrigger } from "./context-usage";

/** Numeric-only data for the selected Pi branch. No transcript or request bodies. */
export interface RequestUsage {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  cacheHitPercent: number | null;
  requestMs: number | null;
  outputPerSecond: number | null;
  provider: string;
  model: string;
  status: string;
}

export interface SessionUsageDetails {
  leafId: string | null;
  context: {
    model: { provider: string; modelId: string } | null;
    tokens: number;
    source: "usage" | "estimate";
    contextWindow: number | null;
    windowSource: "recorded" | "configured" | "runtime" | null;
    live?: boolean;
    estimateReason?: ContextUsage["estimateReason"];
    compactAtTokens?: number;
    autoCompactionEnabled?: boolean;
  };
  lastRequest: RequestUsage | null;
  trend?: (number | null)[];
  models?: { name: string; requests: number; tokens: number | null; cost: number | null }[];
  lastTurn: {
    requests: number;
    measuredRequests: number;
    input: number | null;
    output: number | null;
    cacheRead: number | null;
    cacheWrite: number | null;
    requestMs: number | null;
  } | null;
  compaction: { tokensBefore: number | null; estimatedTokensAfter: number | null; trigger?: ContextCompactionTrigger } | null;
}

export function usageNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}
