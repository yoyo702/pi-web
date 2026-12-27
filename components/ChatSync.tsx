"use client";

import { DevicePositions } from "@/components/hub/DeviceChecks";
import { useChatPosition } from "@/hooks/useChatPosition";
import { comparePosition, eventsBehind, recoveryResult } from "@/lib/chat-position";
import { nodeCapabilitiesFor } from "@/lib/node-capabilities";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { createPortal } from "react-dom";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import "@/app/chat-sync.css";
import { RefreshCw } from "lucide-react";
import { useHubEmbed } from "@/hooks/useHubEmbed";

export function MachineMark({ name, id }: { name: string; id?: string }) {
  let hash = 0;
  for (const char of id || name) hash = (31 * hash + char.charCodeAt(0)) >>> 0;
  return <i aria-hidden="true" className="machine-mark" style={{ backgroundColor: `hsl(${(hash * 17) % 360} 67% 56%)` }} />;
}

export type Delivery = "Sending…" | "Accepted" | "Unconfirmed" | "Not sent" | "";
export function useDelivery() {
  const [delivery, setDelivery] = useState<Delivery>("");
  useEffect(() => {
    if (delivery !== "Accepted") return;
    const timer = setTimeout(() => setDelivery(""), 3500);
    return () => clearTimeout(timer);
  }, [delivery]);
  return [delivery, setDelivery] as const;
}

export function DeliveryStatus({ value }: { value: Delivery }) {
  if (!value) return null;
  return <span className="chat-delivery" data-warning={value === "Unconfirmed" || value === "Not sent"} role="status"
    title={value === "Accepted" ? "Request accepted by this machine" : value === "Unconfirmed" ? "Check the conversation before resending" : undefined}>{value}</span>;
}

// Each Hub owns one desktop slot. Inactive tabs keep their sync logic but
// must never publish a status for the conversation behind the active one.
export const MobileHubConnection = createContext<React.ReactNode>(null);
export const HubStatusHost = createContext<HTMLDivElement | null>(null);

// A read-only snapshot of the shared marker. Never advance it from the sync panel.
export function SharedReading({ conversation }: { conversation?: string }) {
  const scope = useWorkspaceScope();
  const machineId = scope.workspaceMachine();
  const [reading, setReading] = useState<{ key: string; value: string }>();
  const key = JSON.stringify([machineId, conversation]);
  useEffect(() => {
    if (!machineId || !conversation) return;
    const controller = new AbortController();
    async function read() {
      let value = "Unavailable";
      try {
        const response = await scope.fetch("/api/hub/reading", {
          method: "POST", headers: { "Content-Type": "application/json" },
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]),
          body: JSON.stringify({ machineId, key: conversation }),
        });
        if (response.ok) value = (await response.json()).value || "No marker yet";
      } catch { /* A failed read must not affect delivery. */ }
      if (!controller.signal.aborted) setReading({ key, value });
    }
    void read();
    return () => controller.abort();
  }, [conversation, key, machineId, scope]);
  return machineId && conversation ? <span>Hub read through <code>{reading?.key === key ? reading.value : "Checking…"}</code></span> : null;
}

export function ChatSync({ conversation, active = true, recover, positionUrl, connection, revision, readCursor, checked, refresh, delivery, disabled }: {
  conversation?: string; active?: boolean; recover?: () => void; positionUrl?: string; connection: string; revision?: string; readCursor: () => string; checked: number; refresh?: () => void; delivery: Delivery; disabled?: boolean;
}) {
  const host = useContext(HubStatusHost);
  const scope = useWorkspaceScope();
  const { nodeCapabilities } = nodeCapabilitiesFor(scope);

  const { machineName } = useHubEmbed();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const [cursor, setCursor] = useState("");
  const [node, setNode] = useState<Awaited<ReturnType<typeof nodeCapabilities>>>({});
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape);
    void nodeCapabilities().then(setNode);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", escape);
    };
  }, [nodeCapabilities, open]);
  useEffect(() => {
    if (!open) return;
    const update = () => setCursor(readCursor());
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [open, readCursor]);
  const { sample, check, gap: lastGap } = useChatPosition(connection === "connected" ? positionUrl : undefined, open, readCursor, disabled ? undefined : recover ?? refresh);
  const local = open && cursor ? cursor : readCursor();
  const server = sample?.server;
  const progress = server ? comparePosition(server, local) : "unknown";
  const remaining = server && eventsBehind(server, local);
  const gap = progress === "behind" || progress === "expired" || progress === "replaced";
  const status = checked < 0 ? "Check failed" : connection === "connected" ? "Connected" : connection;
  const tone = checked < 0 || connection === "failed" ? "failed" : gap ? "behind" :
    connection !== "connected" ? "checking" : "connected";
  const marker = <div ref={root} className="chat-sync">
    <DeliveryStatus value={delivery} />
    <button type="button" className="chat-sync-toggle" data-hint="Check connection and last synced message" aria-label="Sync details" aria-expanded={open} onClick={() => setOpen(!open)}>
      <span className="sync-light" data-tone={tone} />
      {machineName && <strong>{machineName}</strong>}
      {tone !== "connected" && <span>{gap && tone === "behind" ? "Catching up…" : status}</span>}
      <span className="sr-only">{revision && "#" + revision.slice(-6)}</span>
    </button>
    {active && !open && <DevicePositions open={false} conversation={conversation} cursor={readCursor} />}
    {open && <div className="chat-sync-detail" role="group" aria-label="Conversation sync">
      <span>{machineName && <strong>{machineName} · </strong>}{status}</span>
    {active && <DevicePositions open={open} conversation={conversation} cursor={readCursor} />}
      <SharedReading conversation={conversation} />
      {revision && <span>Last record <code>{revision}</code></span>}
      {local && <div className="chat-position">
        <span>This device <code>{local}</code></span>
        <span>Server <code>{server?.runtimeId && server.lastEventSeq !== undefined ? server.runtimeId + ":" + server.lastEventSeq : "—"}</code></span>
        {connection === "connected" && <strong>{!positionUrl ? "Live comparison unavailable" : !sample ? "Checking…" : !server ? "Check failed"
          : progress === "replaced" ? "Runtime changed" : progress === "expired" ? "Replay expired" : progress === "synced" ? "Synced"
          : progress === "newer" ? "New events since check" : progress === "behind" ? "Catching up…" : "Position unknown"}</strong>}
        {lastGap && <span>Last gap #{lastGap.from}–{lastGap.to} <b>{recoveryResult(lastGap, local)}</b></span>}
        {remaining !== undefined && <span>Events behind <b>{remaining}</b></span>}
        {progress === "behind" && sample?.cursor === local && server?.missingMessages !== undefined &&
          <span>Missing messages <b>{server.missingMessages}</b></span>}
        {sample && server && <span>Checked {new Date(sample.at).toLocaleTimeString("en-GB", { hourCycle: "h23" })} <b>{sample.ms} ms</b></span>}
      </div>}
      {checked > 0 && <span>Last refresh {new Date(checked).toLocaleTimeString("en-GB", { hourCycle: "h23" })}</span>}
      {node.apiVersion !== undefined && <span>Node API v{node.apiVersion}</span>}
      {node.btw === false && <span>Update this machine to enable /btw.</span>}
      {positionUrl && connection === "connected" && <button type="button" onClick={check}>Check position</button>}
      {refresh && <button type="button" disabled={disabled} onClick={refresh}><RefreshCw size={13} /> Refresh conversation</button>}
    </div>}
  </div>;
  return host && active ? createPortal(marker, host) : marker;
}
