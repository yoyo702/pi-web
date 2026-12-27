"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, GripVertical, Pencil, X } from "lucide-react";
import { agentClientFor } from "@/lib/agent-client";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import type { QueuedChatMessage } from "@/lib/chat-queue-store";
import "./FollowUps.css";

type Item = { id: string; text: string; images: number };
type Queue = { revision: string; items: Item[]; paused?: boolean; failed?: boolean; sending?: boolean; undo?: boolean };
type Engine = "pi" | "codex" | "claude";
type Change = { action: string; item?: string; to?: number; text?: string; images?: QueuedChatMessage["images"]; options?: object };
export function useFollowUps(kind?: Engine, id?: string, cwd?: string) {
  const scope = useWorkspaceScope();
  const key = kind && id && cwd && scope.workspaceMachine() ? JSON.stringify({ kind, id, cwd }) : "";
  const [snapshot, setSnapshot] = useState<{ key: string; queue?: Queue; legacy?: boolean; error?: string }>();
  const current = snapshot?.key === key ? snapshot : undefined;
  const queue = current?.queue;
  const sequence = useRef<symbol | null>(null);
  const mutating = useRef(false);
  const [busy, setBusy] = useState(false);
  const revision = useRef("");
  const request = useCallback(async (change: Change, expected?: string) => {
    const write = change.action !== "list";
    if (!key || mutating.current) return false;
    const seq = Symbol();
    sequence.current = seq;
    if (write) { mutating.current = true; setBusy(true); }
    try {
      const target = JSON.parse(key);
      if (change.action === "resume" && target.kind === "pi") {
        await agentClientFor(scope).sendAgentCommand(target.id, { type: "get_state" });
      }
      const response = await scope.fetch("/api/follow-ups", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...target, ...change, revision: expected ?? revision.current }),
        signal: AbortSignal.timeout(12000) });
      if (seq !== sequence.current) return write && response.ok;
      if (response.status === 404 && !write) { setSnapshot({ key, legacy: true }); return false; }
      const result = await response.json();
      if (seq !== sequence.current) return write && response.ok;
      if (result.unchanged) {
        setSnapshot(prev => prev?.error?.startsWith("Queue unavailable") ? { ...prev, error: undefined } : prev);
        return true;
      }
      if (!Array.isArray(result.items) || !result.revision) throw Error(result.error || "Queue unavailable");
      revision.current = result.revision;
      setSnapshot({ key, queue: result, error: result.conflict ? "Queue changed on another device. Review before retrying." : undefined });
      return response.ok;
    } catch {
      if (seq === sequence.current) setSnapshot(prev => ({ ...(prev?.key === key && prev), key,
        error: write ? "Update unconfirmed. Check the queue before retrying." : "Queue unavailable. Reconnecting…" }));
      return false;
    } finally {
      if (write) { mutating.current = false; setBusy(false); }
    }
  }, [key, scope]);
  const legacy = current?.legacy;
  useEffect(() => {
    if (!key || legacy) return;
    let polling = false;
    revision.current = "";
    async function refresh() {
      if (document.hidden || polling || mutating.current) return;
      polling = true;
      await request({ action: "list" });
      polling = false;
    }
    void refresh();
    const timer = window.setInterval(refresh, 2000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      // Invalidate any response still in flight for the previous conversation.
      sequence.current = null;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [key, request, legacy]);
  const append = useCallback((message: QueuedChatMessage, options?: object) =>
    request({ action: "append", ...message, options }), [request]);
  return { enabled: !!key && !legacy, key, queue, request, append, busy, error: current?.error };
}

export function FollowUps({ model }: { model: ReturnType<typeof useFollowUps> }) {
  const { queue, request, error, busy } = model;
  const [edit, setEdit] = useState<{ id: string; text: string; revision: string }>();
  const [undo, setUndo] = useState("");
  useEffect(() => {
    if (!queue?.undo) return;
    setUndo(queue.revision);
    const timer = window.setTimeout(() => setUndo(""), 8000);
    return () => clearTimeout(timer);
  }, [queue?.undo, queue?.revision]);
  if (!model.enabled) return null;
  const items = queue?.items ?? [];
  const canUndo = queue?.undo && queue.revision === undo;
  if (!items.length && !canUndo && !error && !edit) return null;
  const first = queue?.sending ? 1 : 0;
  const update = (change: Change) => request(change, queue?.revision);
  return <fieldset className="shared-followups" disabled={busy}>
    <div>
      <strong>{items.length} queued · {queue?.failed ? "Check last send" : queue?.paused ? "Paused" : queue?.sending ? "Sending…" : "Synced"}</strong>
      {canUndo && <button type="button" onClick={() => void update({ action: "undo" })}>Undo</button>}
      {!!items.length && <button type="button" onClick={() => void update({ action: queue?.paused || queue?.failed ? "resume" : "pause" })}>
        {queue?.failed ? "Retry" : queue?.paused ? "Resume" : "Pause"}</button>}
      {items.length > first && <button type="button" onClick={() => void update({ action: "clear" })}>Clear{first ? " pending" : ""}</button>}
    </div>
    {error && <small role="alert">{error}</small>}
    {queue?.failed && <small role="alert">Delivery uncertain. Check the conversation before retrying.</small>}
    <ol aria-label="Queued messages">
      {items.map((item, index) => <li key={item.id}
        onDragOver={event => { if (index >= first) event.preventDefault(); }}
        onDrop={event => {
          const [rev, id] = event.dataTransfer.getData("text/x-queue").split(":");
          if (rev === queue?.revision && id && index >= first) void update({ action: "move", item: id, to: index });
        }}>
        {index >= first && items.length - first > 1 && <span title="Drag to reorder" draggable
          onDragStart={event => event.dataTransfer.setData("text/x-queue", queue?.revision + ":" + item.id)}><GripVertical size={14}/></span>}
        <span title={item.text}>{item.text || "Image"}{item.images > 0 && " · " + item.images + " attached"}</span>
        {index < first ? <small>Sending…</small> : <>
          {index > first && <button type="button" aria-label={"Move up " + (index+1)} title="Move up" onClick={() => void update({ action:"move", item:item.id, to:index-1 })}><ArrowUp/></button>}
          {index < items.length-1 && <button type="button" aria-label={"Move down " + (index+1)} title="Move down" onClick={() => void update({ action:"move", item:item.id, to:index+1 })}><ArrowDown/></button>}
          <button type="button" aria-label={"Edit queued message " + (index+1)} title="Edit" onClick={() => setEdit({ id:item.id, text:item.text, revision:queue!.revision })}><Pencil/></button>
          <button type="button" aria-label={"Remove queued message " + (index+1)} title="Remove" onClick={() => void update({ action:"remove", item:item.id })}><X/></button>
        </>}
      </li>)}
    </ol>
    {edit && <div>
      <textarea aria-label="Queued message" value={edit.text} onChange={event => setEdit({ ...edit, text:event.target.value })}/>
      <button type="button" onClick={() => setEdit(undefined)}>Cancel</button>
      <button type="button" disabled={edit.revision !== queue?.revision} onClick={async () => {
        if (await request({ action:"edit", item:edit.id, text:edit.text }, edit.revision)) setEdit(undefined);
      }}>Save</button>
      {edit.revision !== queue?.revision && <small role="alert">Queue changed. Copy your edit and reopen.</small>}
    </div>}
  </fieldset>;
}
