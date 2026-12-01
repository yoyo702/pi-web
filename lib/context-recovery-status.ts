import { compactionTriggerExplanation, type ContextCompactionTrigger } from "./context-usage";
export interface ContextRecoveryStatus {
  status: "running" | "completed" | "failed" | "cancelled";
  phase: "preparing" | "summarizing" | "saving";
  startedAt: number;
  updatedAt: number;
  totalBytes: number;
  completedBytes: number;
  segmentsCompleted: number;
  error?: string;
  backup?: string;
  model?: string;
  requestStage?: "requesting" | "response_received" | "receiving_summary" | "retry_wait";
  retryAt?: number;
  requestErrorCode?: string;
  requestStartedAt?: number;
  requestEndedAt?: number;
  responseReceivedAt?: number;
  lastActivityAt?: number;
  responseStatus?: number;
  outputChars?: number;
  requestInputBytes?: number;
  budgetMs?: number;
  resumedSegments?: number;
  summaryAttempt?: number;
  summaryMaxTokens?: number;
  requestIdleTimeoutMs?: number;
  requestMaxDurationMs?: number;
  trigger?: ContextCompactionTrigger;
}

export { compactionTriggerExplanation };

export function contextCompactionLabel(progress: ContextRecoveryStatus | null): string {
  if (!progress || progress.status === "completed") return "Compacting context...";
  if (progress.status === "failed") return "Context compaction failed; finishing cleanup...";
  if (progress.status === "cancelled") return "Cancelling context compaction...";
  if (progress.phase === "preparing") return "Preparing context compaction...";
  if (progress.phase === "saving") return "Saving compacted context...";
  const percent = Math.min(99, Math.floor(100 * progress.completedBytes / Math.max(1, progress.totalBytes)));
  if (progress.requestStage === "retry_wait") return `Retrying context summary · ${percent}% saved · segment ${progress.segmentsCompleted + 1} · attempt ${(progress.summaryAttempt ?? 1) + 1}`;
  const base = `Compacting context · ${percent}% saved · segment ${progress.segmentsCompleted + 1}`;
  if (progress.requestStage === "receiving_summary") return `${base} · ${(progress.outputChars ?? 0).toLocaleString("en-US")} chars received`;
  if (progress.requestStage === "requesting") return `${base} · waiting for provider`;
  if (progress.requestStage === "response_received") return `${base} · waiting for summary output`;
  return base;
}
