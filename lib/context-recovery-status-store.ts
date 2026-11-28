import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ContextRecoveryStatus } from "./context-recovery-status";

function statusPath(agentDir: string, sessionId: string) {
  const directory = process.env.PI_WEB_CONTEXT_RECOVERY_STATUS_DIR || join(agentDir, "context-recovery-status");
  return join(directory, createHash("sha256").update(sessionId).digest("hex") + ".json");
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
    return value;
  } catch { return null; }
}
