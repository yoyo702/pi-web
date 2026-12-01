"use client";

import { useState } from "react";
import { compactionTriggerExplanation } from "@/lib/context-usage";
import type { ContextRecoveryStatus } from "@/lib/context-recovery-status";
import { CopyTextButton } from "./CopyTextButton";

/** Failures remain inspectable after the transient five-second notice closes. */
export function CompactionFailure({ error, progress }: { error: string | null; progress: ContextRecoveryStatus | null }) {
  const failure = (progress?.status === "failed" ? progress.error : null) || error;
  const key = `${progress?.startedAt ?? "manual"}:${failure}`;
  return failure ? <FailureDetails key={key} failure={failure} progress={progress} /> : null;
}

function FailureDetails({ failure, progress }: { failure: string; progress: ContextRecoveryStatus | null }) {
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;
  const details = [
    failure,
    compactionTriggerExplanation(progress?.trigger),
    progress?.model && `Model: ${progress.model}`,
    progress?.requestStage && `Stage: ${progress.requestStage}`,
    progress?.requestErrorCode && `Connection error code: ${progress.requestErrorCode}`,
    progress && `Completed summary segments: ${progress.segmentsCompleted}`,
    progress?.responseStatus !== undefined && `Provider HTTP status: ${progress.responseStatus}`,
    progress?.summaryAttempt && `Summary attempt: ${progress.summaryAttempt}`,
    progress?.summaryMaxTokens && `Summary output limit: ${progress.summaryMaxTokens} tokens`,
    progress?.outputChars !== undefined && `Summary output received: ${progress.outputChars} characters (including thinking)`,
    progress?.requestStartedAt !== undefined && `Request elapsed: ${Math.max(0, Math.round(((progress.requestEndedAt ?? progress.updatedAt) - progress.requestStartedAt) / 1000))} seconds`,
    progress?.lastActivityAt !== undefined && `Last activity before failure: ${Math.max(0, Math.round(((progress.requestEndedAt ?? progress.updatedAt) - progress.lastActivityAt) / 1000))} seconds`,
    progress?.requestIdleTimeoutMs && `No-output timeout: ${Math.round(progress.requestIdleTimeoutMs / 1000)} seconds`,
    progress?.requestMaxDurationMs && `Maximum request duration: ${Math.round(progress.requestMaxDurationMs / 1000)} seconds`,
  ].filter(Boolean).join("\n");
  return <section role="alert" aria-label="Context compaction failure" style={{ marginBottom: 8, border: "1px solid var(--border)", borderRadius: 8, padding: "10px 12px", background: "var(--bg-panel)", fontSize: 12, minWidth: 0 }}>
    <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
      <strong style={{ color: "var(--status-failed)", marginRight: "auto" }}>Context compaction failed</strong>
      <CopyTextButton text={details} label="Copy compaction error" />
      <button type="button" className="copy-text-button" onClick={() => setDismissed(true)}>Dismiss</button>
    </div>
    <div style={{ marginTop: 6, maxHeight: 180, overflowY: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere", userSelect: "text", color: "var(--text)" }}>{details}</div>
  </section>;
}
