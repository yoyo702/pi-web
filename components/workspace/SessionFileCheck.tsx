"use client";

import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { workspaceService } from "@/lib/workspace-scope";
import { useEffect, useRef, useState } from "react";
import type { SessionIssue } from "@/lib/session-diagnosis";
import type { ContextRecoveryStatus } from "@/lib/context-recovery-status";
import { CopyTextButton } from "../CopyTextButton";
import { confirmAction } from "@/lib/confirm-action";

interface Report {
  size: number;
  entries: number;
  issues: SessionIssue[];
  repairable: boolean;
  backup?: string;
}

async function readJson(response: Response): Promise<Report> {
  const data = await response.json().catch(() => ({})) as Report & { error?: string };
  if (!response.ok) throw new Error(data.error || `Request failed (HTTP ${response.status})`);
  return data;
}

const buttonStyle = {
  padding: "3px 10px",
  fontSize: 12,
  fontFamily: "inherit",
  color: "var(--text)",
  background: "var(--bg)",
  border: "1px solid var(--border)",
  borderRadius: 4,
  cursor: "pointer",
} as const;

/** Session info → check the session file for damage Pi reads past silently, and repair it. */
export function SessionFileCheck({ sessionId }: { sessionId: string }) {
  const scope = useWorkspaceScope();
  const { agentRequest } = sessionFileCheckFor(scope);
  const { fetch } = scope;

  const [report, setReport] = useState<Report | null>(null);
  const [busy, setBusy] = useState<"check" | "repair" | "recover" | null>(null);
  const [recovery, setRecovery] = useState("");
  const [error, setError] = useState("");
  const [progress, setProgress] = useState<ContextRecoveryStatus | null>(null);
  const [legacyRunning, setLegacyRunning] = useState(false);
  const [serverBusy, setServerBusy] = useState(false);
  const [watchVersion, setWatchVersion] = useState(0);
  const [cancelling, setCancelling] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const completedRef = useRef<number | null>(null);
  const url = `/api/sessions/${encodeURIComponent(sessionId)}/diagnose`;
  const agentUrl = `/api/agent/${encodeURIComponent(sessionId)}`;
  const recovering = busy === "recover" || progress?.status === "running" || serverBusy;
  const disabled = busy !== null || recovering;
  useEffect(() => {
    if (!recovering) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [recovering]);

  // Recovery outlives the POST and this dialog. Read the running wrapper so
  // reopening on this or another device restores progress and cancellation.
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let monitoring = false;
    const poll = async () => {
      try {
        const body = await agentRequest(agentUrl, undefined, controller.signal);
        if (controller.signal.aborted) return;
        const next = body.state?.contextRecovery as ContextRecoveryStatus | undefined;
        monitoring = next?.status === "running" || Boolean(body.state?.isCompacting);
        setServerBusy(Boolean(body.state?.isCompacting));
        setLegacyRunning(!next && monitoring);
        if (next) {
          setProgress(next);
          setError(next.error ?? "");
          if (next.status === "completed" && completedRef.current !== next.startedAt) {
            completedRef.current = next.startedAt;
            setRecovery(`Context recovered. Original history and session ID preserved.${next.backup ? ` Backup: ${next.backup}` : ""}`);
            window.dispatchEvent(new Event("focus"));
          }
        } else if (!monitoring) {
          setProgress((current) => current?.status === "running" ? { ...current, status: "failed", error: "Recovery is no longer running; completion could not be confirmed. Original history and backup were preserved." } : current);
        }
      } catch (cause) {
        if (controller.signal.aborted) return;
        setError(`Cannot read recovery status: ${cause instanceof Error ? cause.message : String(cause)}. The server may still be processing.`);
      }
      if (!controller.signal.aborted && monitoring) timer = setTimeout(() => void poll(), 1500);
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [agentRequest, agentUrl, watchVersion]);

  const run = async (kind: "check" | "repair") => {
    if (kind === "repair" && !await confirmAction("Repair this session file? The original is kept as a .bak file next to it.")) return;
    setBusy(kind);
    setError("");
    try {
      const next = await readJson(await fetch(url, kind === "repair" ? { method: "POST" } : { cache: "no-store" }));
      setReport(next);
      // The idle session reloads from disk when the window regains focus; repair changed the file.
      if (kind === "repair") window.dispatchEvent(new Event("focus"));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  const fixable = report?.issues.filter((issue) => issue.fixable).length ?? 0;
  const recoverContext = async () => {
    setBusy("recover");
    setError("");
    setRecovery("");
    setProgress(null);
    try {
      const result = await agentRequest(agentUrl, { type: "recover_context", background: true });
      if (!result.data?.started) {
        setRecovery(`Context recovered. Original history and session ID preserved. Backup: ${result.data.backup}`);
        window.dispatchEvent(new Event("focus"));
      }
    } catch (cause) { setError(`${cause instanceof Error ? cause.message : String(cause)}. Checking server status; recovery may still be running.`); }
    finally { setBusy(null); setWatchVersion((value) => value + 1); }
  };
  const cancelRecovery = async () => {
    setCancelling(true);
    try {
      await agentRequest(agentUrl, { type: "abort_compaction" });
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setCancelling(false); setWatchVersion((value) => value + 1); }
  };
  return (
    <section aria-label="Session file check" style={{ marginTop: 14, paddingTop: 12, borderTop: "1px solid var(--border)", fontSize: 12, lineHeight: 1.5, fontFamily: "var(--font-mono)" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <div style={{ fontSize: 11, fontWeight: 700, color: "var(--text)" }}>Session File</div>
        <button type="button" style={buttonStyle} disabled={disabled} onClick={() => void run("check")}>
          {busy === "check" ? "Checking…" : report ? "Check again" : "Check file"}
        </button>
        <button type="button" style={buttonStyle} disabled={disabled} onClick={() => void recoverContext()}>{recovering ? "Recovering context…" : "Recover context"}</button>
        {recovering && <button type="button" style={buttonStyle} disabled={cancelling} onClick={() => void cancelRecovery()}>{cancelling ? "Cancelling…" : "Cancel recovery"}</button>}
        {report?.repairable && (
          <button type="button" style={{ ...buttonStyle, color: "var(--accent)", borderColor: "var(--accent)" }} disabled={disabled} onClick={() => void run("repair")}>
            {busy === "repair" ? "Repairing…" : `Repair ${fixable === 1 ? "1 problem" : `${fixable} problems`}`}
          </button>
        )}
      </div>
      {progress?.status === "running" && <div role="status" style={{ marginTop: 6, color: "var(--text-muted)" }}>
        {progress.phase === "preparing" ? "Preparing recovery…" : progress.phase === "saving" ? "Saving recovery checkpoint…" : `Summarizing history · ${Math.min(99, Math.floor(100 * progress.completedBytes / Math.max(1, progress.totalBytes)))}% · segment ${progress.segmentsCompleted + 1}`}
        {progress.requestStage && <div>
          {progress.requestStage === "retry_wait" ? `Temporary request failure; retrying in ${Math.max(0, Math.ceil(((progress.retryAt ?? now) - now) / 1000))}s` : progress.requestStage === "requesting" ? "Waiting for provider response (including authentication)" : progress.requestStage === "response_received" ? "Provider responded; waiting for summary output" : `Receiving summary · ${(progress.outputChars ?? 0).toLocaleString()} characters`}
          {` · ${Math.max(0, Math.floor((now - (progress.requestStartedAt ?? now)) / 1000))}s`}
          {progress.model ? ` · ${progress.model}` : ""}
        </div>}
        {Boolean(progress.resumedSegments) && <div>Resumed from {progress.resumedSegments} saved summary segments.</div>}
        {progress.summaryAttempt && <div>Summary attempt {progress.summaryAttempt}{progress.summaryMaxTokens ? ` · output limit ${progress.summaryMaxTokens.toLocaleString()} tokens` : ""}</div>}
        <div>Completed segments are saved for retry. Temporary connection failures retry up to twice. {progress.requestIdleTimeoutMs && progress.requestMaxDurationMs
          ? `Each summary request times out after ${Math.round(progress.requestIdleTimeoutMs / 1000)}s without output, with a ${Math.round(progress.requestMaxDurationMs / 60000)}-minute maximum.`
          : progress.requestStage ? "This runtime uses the previous 2-minute request limit; retry with the updated runtime to use progress-aware timeouts." : "Request time limits will be shown while generating a summary."}{progress.budgetMs ? ` Total budget: ${Math.ceil(progress.budgetMs / 60000)} minutes.` : ""}</div>
      </div>}
      {progress?.status === "failed" && serverBusy && <div role="status" style={{ marginTop: 6, color: "var(--text-muted)" }}>The request failed; waiting for session cleanup before retrying.</div>}
      {legacyRunning && <div role="status" style={{ marginTop: 6, color: "var(--text-muted)" }}>The server is compacting. This runtime does not report progress; you can cancel it before retrying with the updated server.</div>}
      {(error || progress?.error) && <div role="alert" style={{ marginTop: 6, color: "var(--status-failed)", whiteSpace: "pre-wrap", overflowWrap: "anywhere", userSelect: "text" }}>
        {error || progress?.error}
        <div><CopyTextButton text={error || progress?.error || ""} label="Copy recovery error" /></div>
      </div>}
      {error && <button type="button" style={{ ...buttonStyle, marginTop: 6 }} onClick={() => setWatchVersion((value) => value + 1)}>Refresh recovery status</button>}
      {recovery && <div role="status" style={{ marginTop: 6, color: "var(--text-muted)", overflowWrap: "anywhere" }}>{recovery}</div>}
      {report && (
        <div role="status" style={{ marginTop: 6, color: "var(--text-muted)" }}>
          {report.backup && <div>Repaired. The original is saved as {report.backup}</div>}
          {report.issues.length === 0
            ? <div>No problems found in {report.entries.toLocaleString()} {report.entries === 1 ? "entry" : "entries"}.</div>
            : <ul style={{ margin: 0, paddingLeft: 16 }}>
                {report.issues.map((issue) => (
                  <li key={issue.kind} style={{ color: issue.fixable ? "var(--text-muted)" : "var(--text-dim)" }}>
                    {issue.message} <span style={{ color: "var(--text-dim)" }}>({issue.count === 1 ? "line" : "lines"} {issue.lines.join(", ")}{issue.count > issue.lines.length ? ", …" : ""})</span>
                  </li>
                ))}
              </ul>}
        </div>
      )}
    </section>
  );
}

const sessionFileCheckFor = workspaceService(scope => {
  const { fetch } = scope;
  async function agentRequest(url: string, command?: Record<string, unknown>, parentSignal?: AbortSignal) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    parentSignal?.addEventListener("abort", abort, { once: true });
    if (parentSignal?.aborted) abort();
    const timer = setTimeout(abort, command ? 15000 : 5000);
    try {
      const response = await fetch(url, { cache: "no-store", signal: controller.signal, ...(command ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(command) } : {}) });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || `Request failed (HTTP ${response.status})`);
      return body;
    } catch (cause) {
      if (controller.signal.aborted && !parentSignal?.aborted) throw new Error("Recovery status request timed out");
      throw cause;
    } finally { clearTimeout(timer); parentSignal?.removeEventListener("abort", abort); }
  }

  return { agentRequest };
});
