"use client";

import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { workspaceService } from "@/lib/workspace-scope";
import { useEffect, useRef, useState } from "react";
import { QRCodeSVG } from "@rc-component/qrcode";
import { deviceLabel } from "@/lib/device-label";
import { copyText } from "@/lib/clipboard";

interface Ticket { token: string; owner: string; expiresAt: number; hosts?: string[] }
interface Progress { state: "waiting" | "pending" | "approved" | "done"; code?: string; name?: string; address?: string }

/** The issuer alone keeps the owner key. Neither the QR nor the copied link includes it. */
export function PairingCode({ machineOrigin, onDone }: { machineOrigin?: string; onDone?: () => void }) {
  const scope = useWorkspaceScope();
  const { request } = pairingCodeFor(scope);

  const machine = Boolean(machineOrigin);
  const path = machine ? "/api/hub-link/pair" : "/api/hub/pairing";
  const [ticket, setTicket] = useState<Ticket | null>(null);
  const [progress, setProgress] = useState<Progress>({ state: "waiting" });
  const [host, setHost] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const generation = useRef(0);
  const active = useRef<Ticket | null>(null);
  useEffect(() => () => {
    generation.current++;
    if (active.current) void request(path, "cancel", active.current).catch(() => {});
    active.current = null;
  }, [path, request]);
  const cancel = () => {
    generation.current++;
    if (active.current) void request(path, "cancel", active.current).catch(() => {});
    active.current = null;
    setTicket(null);
    setProgress({ state: "waiting" });
    setCopied(false);
    setBusy(false);
    setError("");
  };
  const create = async () => {
    cancel();
    const id = generation.current;
    setBusy(true);
    try {
      const result = await request<Ticket>(path, "create");
      if (generation.current !== id) { void request(path, "cancel", result).catch(() => {}); return; }
      active.current = result;
      const local = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
      setHost(machineOrigin || (local && result.hosts?.[0]) || location.origin);
      setTicket(result);
    } catch (cause) {
      if (generation.current === id) setError(cause instanceof Error ? cause.message : "Cannot create code");
    } finally { if (generation.current === id) setBusy(false); }
  };
  useEffect(() => {
    if (!ticket || progress.state === "done" || error || busy) return;
    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const data = await request<Progress>(path, "status", ticket);
        if (closed) return;
        setProgress(data);
        if (data.state === "done") { onDone?.(); return; }
        timer = setTimeout(poll, 1250);
      } catch (cause) { if (!closed) setError(cause instanceof Error ? cause.message : "Connection lost"); }
    };
    timer = setTimeout(poll, 800);
    return () => { closed = true; clearTimeout(timer); };
  }, [ticket, busy, error, path, progress.state, onDone, request]);
  const approve = async () => {
    if (!ticket) return;
    setBusy(true);
    try {
      const result = await request<Progress>(path, "approve", ticket, progress.code);
      if (active.current === ticket) setProgress(result);
    } catch { if (active.current === ticket) setError("Cannot confirm. Generate a new code."); }
    finally { if (active.current === ticket) setBusy(false); }
  };
  const link = ticket ? host + (machine ? "/hub-link" : "/device-pair") + "#token=" + ticket.token : "";
  return <div className="hub-pair">
    {error && <p role="alert">{error}</p>}
    {progress.state === "done" && <p role="status">{machine ? "Hub authorized." : "Device signed in."}</p>}
    {!ticket || error || progress.state === "done" ?
      <button type="button" disabled={busy} onClick={() => void create()}>{machine ? "Pair with QR code" : "Pair a device"}</button> :
      <>
        {progress.state === "waiting" ? <>
          <p>{machine ? "On the hub, choose Add machine → Scan QR code." : "Scan with the phone camera. Approval gives access to all connected machines for 24 hours."}</p>
          {!machine && !!ticket.hosts?.length && <select aria-label="Hub address" value={host} onChange={event => setHost(event.target.value)}>
            {[...new Set([location.origin, ...ticket.hosts])].map(origin => <option key={origin}>{origin}</option>)}
          </select>}
          {!machine && ["localhost", "127.0.0.1", "[::1]"].includes(new URL(host).hostname) && <p role="alert">This address only works on this computer. Open the hub at a reachable network address to pair a phone.</p>}
          <QRCodeSVG value={link} size={208} marginSize={4} level="M" title={machine ? "Pair machine" : "Sign in to Hub"} />
          <small>Single use · expires {new Date(ticket.expiresAt).toLocaleTimeString("en-GB")}</small>
          {machine && <button type="button" onClick={() => void copyText(link).then(() => setCopied(true)).catch(() => setError("Copy failed"))}>{copied ? "Copied" : "Copy pairing link"}</button>}
        </> : <>
          <p>{machine ? progress.name : deviceLabel(progress.name || "")} · {progress.address}</p>
          <strong aria-label="Verification code">{progress.code}</strong>
          {progress.state === "pending" ? <>
            <p>Only approve if the codes match. {machine ? "This hub gets full access until revoked." : "This device can open all machines."}</p>
            <button type="button" disabled={busy} onClick={() => void approve()}>Approve pairing</button>
          </> : <p role="status">Approved. Keep this open until connected.</p>}
        </>}
        <button type="button" disabled={busy} onClick={cancel}>{progress.state === "pending" ? "Decline" : "Cancel pairing"}</button>
      </>}
  </div>;
}

const pairingCodeFor = workspaceService(scope => {
  const { fetch } = scope;
  async function request<T>(path: string, action: string, ticket?: Ticket, code?: string): Promise<T> {
    const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store",
      keepalive: action === "cancel", body: JSON.stringify({ action, token: ticket?.token, owner: ticket?.owner, code }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Pairing failed");
    return result;
  }

  return { request };
});
