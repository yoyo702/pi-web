import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ContextCompactionTrigger } from "./context-usage";
import type { ContextRecoveryStatus } from "./context-recovery-status";

function statusPath(agentDir: string, sessionId: string) {
  const directory = process.env.PI_WEB_CONTEXT_RECOVERY_STATUS_DIR || join(agentDir, "context-recovery-status");
  return join(directory, createHash("sha256").update(sessionId).digest("hex") + ".json");
}

/** Read older/corrupt diagnostics without trusting nested fields in browser DTOs. */
function boundedTrigger(value: unknown): ContextCompactionTrigger | undefined {
  if (!value || typeof value !== "object") return undefined;
  const trigger = value as ContextCompactionTrigger;
  if (!["preflight", "threshold", "overflow", "manual", "request_guard"].includes(trigger.reason)) return undefined;
  const result: ContextCompactionTrigger = { reason: trigger.reason };
  for (const key of ["tokens", "contextWindow", "thresholdTokens"] as const) {
    const count = trigger[key];
    if (typeof count === "number" && Number.isFinite(count) && count >= 0) result[key] = count;
  }
  if (trigger.source === "usage" || trigger.source === "estimate") result.source = trigger.source;
  if (typeof trigger.model === "string") result.model = trigger.model.slice(0, 200);
  if (["model_changed", "context_changed", "unmeasured", "unavailable"].includes(trigger.estimateReason ?? "")) result.estimateReason = trigger.estimateReason;
  return result;
}

/** Persist terminal diagnostics only, never history, summaries or provider credentials. */
export function saveRecoveryStatus(agentDir: string, sessionId: string, progress: ContextRecoveryStatus): void {
  const file = statusPath(agentDir, sessionId);
  if (progress.status === "running") {
    if (progress.phase === "preparing") rmSync(file, { force: true });
    return;
  }
  const value: ContextRecoveryStatus = {
    status: progress.status, phase: progress.phase, startedAt: progress.startedAt, updatedAt: progress.updatedAt,
    totalBytes: progress.totalBytes, completedBytes: progress.completedBytes, segmentsCompleted: progress.segmentsCompleted,
  };
  const trigger = boundedTrigger(progress.trigger);
  if (trigger) value.trigger = trigger;
  for (const key of ["error", "backup", "model", "requestStage", "retryAt", "requestErrorCode", "requestStartedAt", "requestEndedAt", "responseReceivedAt", "lastActivityAt", "responseStatus", "outputChars", "requestInputBytes", "budgetMs", "resumedSegments", "summaryAttempt", "summaryMaxTokens", "requestIdleTimeoutMs", "requestMaxDurationMs"] as const) {
    const item = progress[key];
    if (item !== undefined) Object.assign(value, { [key]: typeof item === "string" ? item.slice(0, 16_000) : item });
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
  } finally { rmSync(temporary, { force: true }); }
}

export function readRecoveryStatus(agentDir: string, sessionId: string): ContextRecoveryStatus | null {
  try {
    const file = statusPath(agentDir, sessionId);
    if (statSync(file).size > 128_000) return null;
    const value = JSON.parse(readFileSync(file, "utf8")) as ContextRecoveryStatus;
    if (!["failed", "completed", "cancelled"].includes(value.status) || !Number.isFinite(value.startedAt)
      || !Number.isFinite(value.updatedAt) || (value.error !== undefined && typeof value.error !== "string")) return null;
    const trigger = boundedTrigger(value.trigger);
    if (trigger) value.trigger = trigger;
    else delete value.trigger;
    return value;
  } catch { return null; }
}
