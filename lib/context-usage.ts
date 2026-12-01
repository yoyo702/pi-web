/** Browser-safe metadata shared by the context meter and compaction diagnostics. */
export interface ContextUsage {
  percent: number | null;
  contextWindow: number;
  tokens: number | null;
  source?: "usage" | "estimate";
  estimateReason?: "model_changed" | "context_changed" | "unmeasured" | "unavailable";
  model?: { provider: string; modelId: string };
  compactAtTokens?: number;
  requestLimitTokens?: number;
  autoCompactionEnabled?: boolean;
}
export interface ContextCompactionTrigger {
  reason: "preflight" | "threshold" | "overflow" | "manual" | "request_guard";
  tokens?: number;
  source?: "usage" | "estimate";
  contextWindow?: number;
  thresholdTokens?: number;
  model?: string;
  estimateReason?: ContextUsage["estimateReason"];
}
export function contextUsageExplanation(usage: ContextUsage): string {
  const reason = usage.estimateReason === "model_changed" ? "Model changed; waiting for a measurement from this model."
    : usage.estimateReason === "context_changed" ? "Context changed after the last measurement."
    : usage.estimateReason === "unmeasured" ? "No valid measurement from this model yet." : "";
  return [usage.source === "estimate" ? "Estimated context; provider usage may differ." : usage.source === "usage" ? "Latest valid provider usage plus later messages." : "",
    reason,
    usage.compactAtTokens && usage.contextWindow ? `${usage.autoCompactionEnabled === false ? "Automatic compaction is off. Configured" : "Before-send automatic compaction"} threshold: ${usage.compactAtTokens.toLocaleString("en-US")} tokens (${(100 * usage.compactAtTokens / usage.contextWindow).toFixed(0)}%).` : "",
  ].filter(Boolean).join(" ");
}
export function compactionTriggerExplanation(trigger: ContextCompactionTrigger | undefined): string | null {
  if (!trigger) return null;
  const label = { preflight: "Before-send context check", threshold: "Pi automatic threshold", overflow: "Context overflow / truncated response recovery", manual: "Manual compaction", request_guard: "Final request exceeded its input budget" }[trigger.reason];
  return [label, trigger.tokens !== undefined ? `${trigger.tokens.toLocaleString("en-US")} tokens (${trigger.source === "usage" ? "usage-backed" : "estimated"})` : "",
    trigger.thresholdTokens !== undefined ? `limit ${trigger.thresholdTokens.toLocaleString("en-US")}` : "", trigger.model || ""].filter(Boolean).join(" · ");
}
