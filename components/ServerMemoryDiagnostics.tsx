"use client";

import { fetchJsonFor } from "@/lib/fetch-json";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { MemoryDiagnostics } from "@/lib/server-memory";
import { CopyTextButton } from "./CopyTextButton";
import { useDialogEscape } from "./agents/use-dialog-escape";

const mib = (value: number) => `${value.toLocaleString(undefined, { maximumFractionDigits: 1 })} MiB`;
const change = (value: number) => `${value > 0 ? "+" : ""}${mib(value)}`;

export function ServerMemoryDiagnostics() {
  const scope = useWorkspaceScope();
  const { fetchJsonWithTimeout } = fetchJsonFor(scope);

  const [open, setOpen] = useState(false);
  const [data, setData] = useState<MemoryDiagnostics | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  function close() { controller.current?.abort(); setBusy(false); setOpen(false); }
  async function refresh() {
    controller.current?.abort();
    const request = new AbortController(); controller.current = request;
    setBusy(true); setError(null);
    try {
      const { response, body } = await fetchJsonWithTimeout<{ diagnostics?: MemoryDiagnostics; error?: string }>("/api/server-memory?diagnostics=1", { cache: "no-store", signal: request.signal });
      if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
      if (!body.diagnostics?.current || !Array.isArray(body.diagnostics?.samples)) throw new Error("Restart the server to enable memory diagnostics.");
      if (!request.signal.aborted) setData(body.diagnostics);
    } catch (cause) {
      if (!request.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not read diagnostics");
    } finally { if (controller.current === request) setBusy(false); }
  }
  return <div style={{ marginTop: 8 }}>
    <button type="button" className="copy-text-button" aria-expanded={open} onClick={() => { setOpen(true); void refresh(); }}>Memory diagnostics</button>
    {open && <MemoryDiagnosticsDialog data={data} busy={busy} error={error} onRefresh={() => void refresh()} onClose={close} />}
  </div>;
}

function MemoryDiagnosticsDialog({ data, busy, error, onRefresh, onClose }: {
  data: MemoryDiagnostics | null; busy: boolean; error: string | null; onRefresh(): void; onClose(): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useDialogEscape(onClose, false);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, []);
  return createPortal(<div onClick={(event) => { event.stopPropagation(); if (event.target === event.currentTarget) onClose(); }}
    style={{ position: "fixed", inset: 0, zIndex: 1450, display: "grid", placeItems: "center", padding: 12, background: "#0006" }}>
    <div ref={ref} role="dialog" aria-modal="true" aria-label="Server memory diagnostics" onKeyDown={(event) => {
      event.stopPropagation();
      if (event.key !== "Tab") return;
      const buttons = [...(ref.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
      if (event.shiftKey && document.activeElement === buttons[0]) { event.preventDefault(); buttons[buttons.length - 1]?.focus(); }
      else if (!event.shiftKey && document.activeElement === buttons[buttons.length - 1]) { event.preventDefault(); buttons[0]?.focus(); }
    }} style={{ display: "flex", flexDirection: "column", width: "min(760px, 100%)", maxHeight: "85dvh", minHeight: 0,
      padding: 14, borderRadius: 10, border: "1px solid var(--border)", background: "var(--bg-panel)", color: "var(--text)", boxShadow: "0 20px 70px #0005", fontSize: 12 }}>
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", flexShrink: 0, marginBottom: 12 }}>
        <strong style={{ marginRight: "auto" }}>Memory trend</strong>
        <button type="button" className="copy-text-button" disabled={busy} onClick={onRefresh}>{busy ? "Loading…" : "Refresh diagnostics"}</button>
        {data && <CopyTextButton text={JSON.stringify(data, null, 2)} label="Copy diagnostics" />}
        <button ref={closeRef} type="button" className="copy-text-button" onClick={onClose}>Close diagnostics</button>
      </div>
      <div style={{ display: "grid", gap: 8, minHeight: 0, overflowY: "auto", overflowWrap: "anywhere", userSelect: "text" }}>
        {error && <div role="alert" style={{ color: "var(--status-failed)" }}>{error}</div>}
        {data && <MemoryDiagnosticDetails data={data} />}
      </div>
    </div>
  </div>, document.body);
}

export function MemoryDiagnosticDetails({ data }: { data: MemoryDiagnostics }) {
  const { current: now, summary } = data;
  const samples = data.samples.slice(-240);
  const maximum = Math.max(1, ...samples.flatMap((point) => [point.heapUsedMB, point.rssMB]));
  const first = samples[0]?.at ?? 0, span = Math.max(1, (samples[samples.length - 1]?.at ?? first) - first);
  const points = (field: "heapUsedMB" | "rssMB") => samples.map((point) => `${((point.at - first) / span * 590 + 5).toFixed(1)},${(95 - point[field] / maximum * 90).toFixed(1)}`).join(" ");
  return <>
    <div>{data.mode} · {data.nodeVersion} · PID {data.pid} · uptime {Math.floor(data.uptimeSeconds / 60)} min</div>
    <div>Heap {mib(now.heapUsedMB)} / {mib(now.heapLimitMB)} · RSS {mib(now.rssMB)} · external {mib(now.externalMB)}</div>
    <div>Recorded {summary.samples} samples over {Math.round(summary.windowMs / 60000)} min. Heap change {change(summary.heapGrowthMB)}.
      {summary.postGcGrowthMB !== null ? ` Post-GC baseline change ${change(summary.postGcGrowthMB)}.` : " Waiting for two GC baselines."}</div>
    {samples.length > 1 && <div>
      <svg role="img" aria-label="Heap and RSS memory trend" viewBox="0 0 600 100" style={{ width: "100%", maxHeight: 120, border: "1px solid var(--border)", borderRadius: 5 }}>
        <polyline points={points("rssMB")} fill="none" stroke="var(--text-muted)" strokeWidth="2" />
        <polyline points={points("heapUsedMB")} fill="none" stroke="var(--accent)" strokeWidth="2" />
      </svg>
      <div style={{ display: "flex", justifyContent: "space-between", color: "var(--text-muted)", fontSize: 10 }}><span>{new Date(first).toLocaleTimeString()}</span><span>Heap · RSS · scale 0–{mib(maximum)}</span><span>{new Date(samples[samples.length - 1].at).toLocaleTimeString()}</span></div>
    </div>}
    <div>Old objects {mib(now.oldSpaceMB)} · large objects {mib(now.largeObjectSpaceMB)} · code + bytecode {mib(now.codeMB + now.bytecodeMB)} · native contexts {now.nativeContexts} · detached {now.detachedContexts}</div>
    <div>Pi sessions {now.piSessions} · running {now.runningPiSessions} · questions {now.pendingQuestionSessions} · queued messages {now.queuedMessages}</div>
    <div>Subscribers: Pi {now.piSubscribers}, running {now.runningSubscribers}, background {now.sessionEventSubscribers}, workspace {now.workspaceSubscribers}. Authenticated connections {now.authenticatedConnections}.</div>
    <div>Read cache {now.readCacheEntries} ({mib(now.readCacheMB)}) · model cache {now.modelCacheEntries} · loaded modules {now.loadedModules} ({now.loadedNextBuildModules} Next build modules)</div>
    {data.reclaims.length > 0 && <div style={{ overflowX: "auto" }}><table style={{ width: "100%", textAlign: "left", fontSize: 11, borderCollapse: "separate", borderSpacing: "8px 4px" }}>
      <caption style={{ textAlign: "left", marginBottom: 5 }}>Recent cleanup</caption>
      <thead><tr><th>Time</th><th>Before → after</th><th>GC</th><th>Released sessions / caches</th></tr></thead>
      <tbody>{data.reclaims.slice(-10).map((entry) => <tr key={entry.at}><td>{new Date(entry.at).toLocaleTimeString()}</td><td>{mib(entry.beforeHeapUsedMB)} → {mib(entry.afterHeapUsedMB)}</td><td>{entry.collected ? "Yes" : "No"}</td><td>{entry.releasedIdleSessions} / {entry.releasedCacheEntries}</td></tr>)}</tbody>
    </table></div>}
    <small style={{ color: "var(--text-muted)" }}>Server records every {data.intervalMs / 1000}s, up to {data.maxSamples} samples. History starts with this collector and resets on server restart. Growth alone does not identify a leak.</small>
    {data.cleanupHistoryMode === "sampled" && <small style={{ color: "var(--text-muted)" }}>This older server reports only its latest cleanup per sample. Restart after active tasks finish to record every cleanup.</small>}
  </>;
}
