"use client";

import { sessionReadFor } from "@/lib/session-read";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { workspaceService } from "@/lib/workspace-scope";
import { useEffect, useRef, useState } from "react";
import { SubAgentModel } from "./SubAgentModel";
import { CopyTextButton } from "./CopyTextButton";

import { mergePiSubagentResult, normalizePiSubagents, type PiSubagent, type PiSubagentResult } from "@/lib/pi-subagent-types";

const status = { running: "Running", completed: "Done", failed: "Failed", cancelled: "Stopped", timed_out: "Timed out", interrupted: "Interrupted" };
const CLOSED_KEY = "pi-web:closed-subagents-v1";
function duration(start: number, end: number) {
  const elapsed = Math.max(0, end - start);
  if (elapsed < 1000) return `${Math.round(elapsed)}ms`;
  const seconds = Math.floor(elapsed / 1000);
  return seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m`;
}
export function PiSubAgents({ sessionId, agents, onChange }: { sessionId: string | null; agents: PiSubagent[]; onChange(agents: PiSubagent[]): void }) {
  const scope = useWorkspaceScope();
  const { readClosed } = piSubAgentsFor(scope);
  const { workspaceKey, workspaceStorage, fetch } = scope;
  const { readSessionJson } = sessionReadFor(scope);

  const [expanded, setExpanded] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [selected, setSelected] = useState<PiSubagentResult | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [closed, setClosed] = useState<string[]>(readClosed);
  const [now, setNow] = useState(Date.now);
  const requestRef = useRef<{ id: string; controller: AbortController; dismissed: boolean; cancel: boolean } | null>(null);
  const refreshKeyRef = useRef<string | null>(null);
  const visible = agents.filter((job) => job.status === "running" || !closed.includes(job.id));
  const hidden = agents.filter((job) => job.status !== "running" && closed.includes(job.id)).sort((a, b) => b.startedAt - a.startedAt);
  const finished = visible.filter((job) => job.status !== "running");
  const running = agents.filter((job) => job.status === "running").length;
  const selectedId = selected && !closed.includes(selected.id) ? selected.id : null;
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key !== workspaceKey(CLOSED_KEY) && event.key !== null) return;
      const ids = readClosed();
      setClosed(ids);
      setSelected((previous) => previous && ids.includes(previous.id) ? null : previous);
      const request = requestRef.current;
      if (request && !request.cancel && ids.includes(request.id)) { request.dismissed = true; request.controller.abort(); }
    };
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener("storage", sync);
      if (requestRef.current) { requestRef.current.dismissed = true; requestRef.current.controller.abort(); }
    };
  }, [readClosed, workspaceKey]);
  useEffect(() => {
    if (!running || (!expanded && !selectedId)) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running, expanded, selectedId]); // Only update visible clocks; this never requests server data.
  const selectedStatus = selected?.status;
  const selectedVersion = selected?.stepsVersion;
  const liveSelected = agents.find((job) => job.id === selectedId);
  const liveStatus = liveSelected?.status;
  const liveVersion = liveSelected?.stepsVersion;
  useEffect(() => {
    if (!sessionId || !selectedId || !liveStatus) return;
    const finished = selectedStatus === "running" && liveStatus !== "running";
    const advanced = liveVersion !== undefined && liveVersion > (selectedVersion ?? -1);
    if (!finished && !advanced) return;
    const key = `${sessionId}:${selectedId}:${liveStatus}:${liveVersion}`;
    if (refreshKeyRef.current === key) return;
    refreshKeyRef.current = key;
    const controller = new AbortController();
    // Follow pushed revisions only. Coalesce a burst without creating a polling loop.
    const timer = setTimeout(() => {
      void readSessionJson<{ job: PiSubagentResult }>(`/api/sessions/${encodeURIComponent(sessionId)}/subagents?jobId=${encodeURIComponent(selectedId)}`, controller.signal)
        .then((body) => { if (!controller.signal.aborted) setSelected((previous) => previous?.id === selectedId ? mergePiSubagentResult(previous, body.job) : previous); })
        .catch(() => { if (!controller.signal.aborted) setError("Unable to refresh task details. Open Details to retry."); });
    }, 150);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [sessionId, selectedId, selectedStatus, selectedVersion, liveStatus, liveVersion, readSessionJson]);
  if (!sessionId || !agents.length) return null;
  const endpoint = `/api/sessions/${encodeURIComponent(sessionId)}/subagents`;
  const saveClosed = (ids: string[]) => {
    setClosed(ids);
    try { workspaceStorage.setItem(CLOSED_KEY, JSON.stringify(ids)); } catch { /* The preference still works when storage is unavailable. */ }
  };
  const closeFinished = (ids: string[]) => {
    saveClosed([...new Set([...readClosed(), ...closed, ...ids])].slice(-200));
    if (selected && ids.includes(selected.id)) setSelected(null);
    if (requestRef.current && ids.includes(requestRef.current.id)) { requestRef.current.dismissed = true; requestRef.current.controller.abort(); }
    setError(null);
  };
  const restore = (id: string) => {
    saveClosed([...new Set([...readClosed(), ...closed])].filter((item) => item !== id));
    setExpanded(true);
    if (hidden.length <= 1) setHistoryOpen(false);
  };
  const closeDetails = () => {
    const request = requestRef.current;
    if (request && !request.cancel) { request.dismissed = true; request.controller.abort(); }
    setSelected(null);
  };
  const perform = async (id: string, cancel: boolean) => {
    setBusy(id); setError(null);
    const controller = new AbortController();
    const request = { id, controller, dismissed: false, cancel }; requestRef.current = request;
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      if (cancel) {
        const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "cancel", id }), signal: controller.signal });
        const body = await response.json();
        if (!response.ok) throw new Error(body.error || "Unable to stop sub-agent");
        onChange(normalizePiSubagents(body.agents));
      } else {
        const body = await readSessionJson<{ job: PiSubagentResult }>(`${endpoint}?jobId=${encodeURIComponent(id)}`, controller.signal);
        if (!controller.signal.aborted && requestRef.current === request) { refreshKeyRef.current = null; setSelected((previous) => mergePiSubagentResult(previous, body.job)); }
      }
    } catch (reason) { if (!request.dismissed) setError(controller.signal.aborted ? "Sub-agent request timed out; retry when connected." : reason instanceof Error ? reason.message : "Sub-agent request failed"); }
    finally { clearTimeout(timer); if (requestRef.current === request) { requestRef.current = null; setBusy(null); } }
  };
  const historyButton = hidden.length > 0 && <button type="button" className="pi-subagents-history-button" aria-label="Show closed sub-agents" aria-expanded={historyOpen} onClick={() => setHistoryOpen(!historyOpen)}>{hidden.length} closed</button>;
  return <>
    {visible.length > 0 ? <section className="pi-managed-subagents" aria-label="Managed Pi sub-agents">
      <div className="pi-managed-subagents-header">
        <button type="button" className="pi-managed-subagents-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          <strong>{expanded ? "▾" : "▸"} Sub-agents</strong><span>{running ? `${running} running` : `${visible.length} finished`}</span>
        </button>
        {historyButton}
        {finished.length > 0 && <button type="button" className="pi-managed-subagents-close" aria-label="Close finished sub-agents" title="Close finished sub-agents" onClick={() => closeFinished(finished.map((job) => job.id))}>×</button>}
      </div>
      {expanded && <ul>{visible.map((job) => <li key={job.id} data-state={job.status}>
        <div className="pi-managed-subagent-heading"><strong>{job.name}</strong><span>{status[job.status]}</span>
          <button type="button" disabled={busy !== null} onClick={() => void perform(job.id, false)} aria-label={`View ${job.name} details`}>Details</button>
          {job.status === "running" && <button type="button" disabled={busy !== null} onClick={() => void perform(job.id, true)} aria-label={`Stop ${job.name}`}>{busy === job.id ? "Stopping…" : "Stop"}</button>}
          {job.status !== "running" && <button type="button" onClick={() => closeFinished([job.id])} aria-label={`Close ${job.name}`}>Close</button>}
        </div>
        <SubAgentModel info={job} />
        {job.metering && <small>{job.metering.tokens.toLocaleString()} tokens · ${job.metering.cost.toFixed(4)}{job.metering.partial ? " · incomplete usage" : ""}</small>}
        <small>{job.activity}{job.turns ? ` · ${job.turns} turns` : ""} · {duration(job.startedAt, job.completedAt ?? (job.status === "running" ? now : job.updatedAt))}</small>
        {job.error && <p>{job.error}</p>}
      </li>)}</ul>}
      {error && <p role="alert">{error}</p>}
      {selected && selectedId && <div className="pi-managed-subagent-result" role="region" aria-label={`${selected.name} details`}>
        <div className="pi-managed-subagent-heading"><strong>{selected.name} · {status[selected.status]}</strong><button type="button" onClick={closeDetails}>Close details</button></div>
        <SubAgentModel info={selected} />
        <dl className="pi-subagent-facts">
          <div><dt>Elapsed</dt><dd>{duration(selected.startedAt, selected.completedAt ?? (selected.status === "running" ? now : selected.updatedAt))}</dd></div>
          <div><dt>Timeout</dt><dd>{duration(0, selected.timeoutSeconds * 1000)}</dd></div>
          <div><dt>Tools</dt><dd>{selected.tools.join(", ") || "None"}</dd></div>
        </dl>
        <details className="pi-subagent-task"><summary>Original task</summary><pre>{selected.task || "Task text is unavailable."}</pre></details>
        <section aria-label={`${selected.name} tool steps`}>
          <h4>Tool steps</h4>
          {selected.steps?.length ? <ol className="pi-subagent-steps">{selected.steps.map((step, index) => <li key={`${index}:${step.id}`} data-state={step.status}>
            <strong>{step.tool}</strong><span>{status[step.status]}</span>
            <small>{step.completedAt !== undefined ? duration(step.startedAt, step.completedAt) : step.status === "running" ? duration(step.startedAt, now) : "Time unknown"}</small>
          </li>)}</ol> : <p>{selected.steps ? "No tool calls recorded." : "Tool steps were not recorded for this task."}</p>}
          {selected.stepsTruncated && <p>Showing the latest 50 tool calls.</p>}
        </section>
        <section aria-label={`${selected.name} result`}>
          <h4>Result</h4>
          {selected.error && <p role="alert">{selected.error}</p>}
          <pre>{selected.result || (selected.status === "running" ? "This task is still running. Its result will be available when it finishes." : "No text result.")}</pre>
          {selected.truncated && <p>Result limited to 32,768 characters.</p>}
          {selected.result && <CopyTextButton text={selected.result} />}
        </section>
      </div>}
    </section> : <div className="pi-subagents-history-shortcut">{historyButton}</div>}
    {historyOpen && hidden.length > 0 && <section className="pi-managed-subagents" aria-label="Closed Pi sub-agents">
      <div className="pi-managed-subagent-heading pi-subagents-history-heading"><strong>Closed sub-agents</strong><button type="button" onClick={() => setHistoryOpen(false)}>Close history</button></div>
      <ul>{hidden.map((job) => <li key={job.id}>
        <div className="pi-managed-subagent-heading"><strong>{job.name}</strong><span>{status[job.status]}</span><button type="button" aria-label={`Restore ${job.name}`} onClick={() => restore(job.id)}>Restore</button></div>
        <SubAgentModel info={job} />
      </li>)}</ul>
    </section>}
  </>;
}

const piSubAgentsFor = workspaceService(scope => {
  const { workspaceStorage } = scope;
  function readClosed(): string[] {
    try {
      if (typeof window === "undefined") return [];
      const raw = workspaceStorage.getItem(CLOSED_KEY);
      if (!raw || raw.length > 16000) return [];
      const value: unknown = JSON.parse(raw);
      return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string" && /^[a-f0-9-]{36}$/.test(id)).slice(-200) : [];
    } catch { return []; }
  }

  return { readClosed };
});
