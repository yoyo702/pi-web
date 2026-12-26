"use client";

import { fetchJsonFor } from "@/lib/fetch-json";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useCallback, useEffect, useRef, useState } from "react";
import { useWorkspaceStatusSelector } from "@/hooks/useWorkspaceStatus";
import { readServerMemory, SERVER_MEMORY_EVENT, type ServerMemoryStatus } from "@/lib/server-memory";
import { CopyTextButton } from "./CopyTextButton";
import { ServerMemoryDiagnostics } from "./ServerMemoryDiagnostics";

export function ServerMemoryNotice() {
  const scope = useWorkspaceScope();
  const { fetchJsonWithTimeout } = fetchJsonFor(scope);

  const pushed = useWorkspaceStatusSelector((snapshot) => snapshot.serverMemory);
  const [local, setLocal] = useState<ServerMemoryStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const actionRequest = useRef<AbortController | null>(null);
  // Server pushes supersede a refusal even when a legacy refusal's timestamp
  // came from a phone whose clock differs from the server's clock.
  useEffect(() => { if (pushed) setLocal(pushed); }, [pushed]);
  const read = useCallback(async (method: "GET" | "POST", signal?: AbortSignal, timeoutMs = 15000) => {
    const { response, body } = await fetchJsonWithTimeout<{ memory?: unknown; error?: string }>("/api/server-memory", { method, cache: "no-store", signal,
      ...(method === "POST" ? { headers: { "Content-Type": "application/json" }, body: "{}" } : {}) }, timeoutMs);
    const memory = readServerMemory(body.memory);
    if (memory && !signal?.aborted) setLocal(memory);
    if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
  }, [fetchJsonWithTimeout]);
  useEffect(() => {
    const controller = new AbortController();
    const onRefusal = (event: Event) => {
      const memory = readServerMemory((event as CustomEvent).detail);
      if (memory) setLocal(memory);
    };
    window.addEventListener(SERVER_MEMORY_EVENT, onRefusal);
    void read("GET", controller.signal, 5000).catch(() => {});
    return () => { controller.abort(); actionRequest.current?.abort(); window.removeEventListener(SERVER_MEMORY_EVENT, onRefusal); };
  }, [read]);
  const memory = local ?? pushed;
  const run = async (method: "GET" | "POST") => {
    actionRequest.current?.abort();
    const controller = new AbortController(); actionRequest.current = controller;
    setBusy(true); setError(null);
    try { await read(method, controller.signal); }
    catch (cause) { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (actionRequest.current === controller && !controller.signal.aborted) { actionRequest.current = null; setBusy(false); } }
  };
  return <ServerMemoryDetails memory={memory} busy={busy} error={error} onReclaim={() => void run("POST")} onRefresh={() => void run("GET")} />;
}

export function ServerMemoryDetails({ memory, busy, error, onReclaim, onRefresh }: {
  memory: ServerMemoryStatus | null; busy: boolean; error: string | null; onReclaim(): void; onRefresh(): void;
}) {
  if (!memory || (memory.acceptingNewWork && memory.pressure !== "high" && !error)) return null;
  const detail = [
    `Server heap: ${memory.heapUsedMB.toLocaleString()} / ${memory.heapLimitMB.toLocaleString()} MiB (${Math.round(100 * memory.heapUsedMB / memory.heapLimitMB)}%).`,
    memory.piSessions !== undefined && `Loaded Pi sessions: ${memory.piSessions}; running: ${memory.runningPiSessions ?? "unknown"}; with pending questions: ${memory.pendingUiPiSessions ?? "unknown"}.`,
    memory.acceptingNewWork ? "New tasks can be submitted." : "New tasks are paused. Running tasks and pending questions are preserved. Your failed message was not submitted; retry it after memory recovers.",
    memory.lastReclaim && `Last cleanup: ${memory.lastReclaim.beforeHeapUsedMB.toLocaleString()} → ${memory.lastReclaim.afterHeapUsedMB.toLocaleString()} MiB; released ${memory.lastReclaim.releasedIdleSessions} idle sessions and ${memory.lastReclaim.releasedCacheEntries} read caches.`,
    memory.restartRequired && "Restart the pi-web server to load the updated memory cleanup.",
    memory.gcAvailable === false && "This server needs --expose-gc at startup for proactive garbage collection.",
    !memory.acceptingNewWork && memory.lastReclaim && "Memory is still high after cleanup. Referenced data cannot be reclaimed by GC; if it remains high after tasks finish, the pi-web server needs a restart.",
    error,
  ].filter(Boolean).join("\n");
  return <section role="alert" aria-label="Server memory pressure" style={{ flexShrink: 0, maxHeight: "35dvh", overflowY: "auto", padding: "10px 14px", borderBottom: "1px solid var(--status-failed)", background: "var(--bg-panel)", color: "var(--text)", fontSize: 12 }}>
    <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
      <strong style={{ marginRight: "auto" }}>{!memory.acceptingNewWork ? "Server memory is high. New tasks are paused." : memory.pressure === "high" ? "Server memory is high" : "Memory cleanup status"}</strong>
      <button type="button" className="copy-text-button" disabled={busy || memory.reclaiming} onClick={onReclaim}>{memory.reclaiming ? "Reclaiming…" : busy ? "Working…" : "Reclaim idle memory"}</button>
      <button type="button" className="copy-text-button" disabled={busy} onClick={onRefresh}>Refresh status</button>
      <CopyTextButton text={detail} label="Copy memory details" />
    </div>
    <div style={{ marginTop: 6, whiteSpace: "pre-wrap", overflowWrap: "anywhere", userSelect: "text" }}>{detail}</div>
    <ServerMemoryDiagnostics />
  </section>;
}
