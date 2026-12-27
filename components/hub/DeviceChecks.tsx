"use client";
import { useEffect, useRef, useState } from "react";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { subscribePageResume } from "@/lib/page-resume";

type Device = {
  name: string;
  current: boolean;
  events: string[];
  state?: string;
  shown?: number;
  failed?: { at: number; reason: string | number };
  retryCount?: number;
  reason?: string | number;
  due?: number;
  at?: number;
};
const date = (at: number) => new Date(at).toLocaleString();
export function PushDevices({ endpoint }: { endpoint: string }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<Device[]>();
  const [failed, setFailed] = useState(false);
  const [tick, refresh] = useState(0);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    async function read() {
      if (document.hidden) return;
      try {
        const res = await fetch("/api/push/devices", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ endpoint }),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
        });
        const list = await res.json();
        if (!res.ok || !Array.isArray(list)) throw Error();
        if (!controller.signal.aborted) {
          setRows(list);
          setFailed(false);
        }
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    }
    void read();
    const timer = setInterval(read, 15000);
    const stop = subscribePageResume(read);
    return () => {
      stop();
      clearInterval(timer);
      controller.abort();
    };
  }, [open, endpoint, tick]);
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)} className="hub-push-options">
      <summary>Device check · Hub notifications</summary>
      <small>Only registered browsers appear. A browser receipt cannot confirm a banner or sound.</small>
      {failed ? (
        <p role="alert">Device check failed.</p>
      ) : !rows ? (
        <p>Checking…</p>
      ) : (
        <>
          {!rows.some((r) => r.current) && <p>This browser has no matching Hub subscription.</p>}
          {rows.map((d) => (
            <p key={d.name}>
              <strong>
                {d.name}
                {d.current && " · This browser"}
              </strong>
              <br />
              {d.events.join(" · ")}
              <br />
              Last receipt · {d.shown ? date(d.shown) : "None recorded"}
              {d.failed && (
                <>
                  <br />
                  Last failure · {date(d.failed.at)} · {d.failed.reason}
                </>
              )}
              <br />
              Pending retries · {d.retryCount ?? 0}
              {d.due && " · Next " + date(d.due)}
              {d.state && (
                <>
                  <br />
                  Latest notification · {d.state} {d.reason ?? ""} {d.at && date(d.at)}
                </>
              )}
            </p>
          ))}
        </>
      )}
      <button type="button" onClick={() => refresh((n) => n + 1)}>
        Check devices
      </button>
    </details>
  );
}

type Peer = { device: string; cursor: string; age: number };
let fallback = "";
function browserId() {
  fallback ||= crypto.randomUUID();
  try {
    const key = "pi-web:hub:observer";
    const id = localStorage.getItem(key);
    if (id) return id;
    localStorage.setItem(key, fallback);
  } catch {
    /* This tab can still report. */
  }
  return fallback;
}
export function DevicePositions({
  conversation,
  open,
  cursor,
}: {
  conversation?: string;
  open: boolean;
  cursor: () => string;
}) {
  const machineId = useWorkspaceScope().workspaceMachine();
  const latest = useRef(cursor);
  latest.current = cursor;
  const [result, setResult] = useState<{ key: string; peers?: Peer[] }>();
  const key = JSON.stringify([machineId, conversation]);
  useEffect(() => {
    if (!machineId || !conversation) return;
    const controller = new AbortController();
    let reading = false;
    async function sample() {
      const current = latest.current();
      if (reading || !current || document.hidden) return;
      reading = true;
      try {
        const response = await fetch("/api/hub/positions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]),
          body: JSON.stringify({ machineId, key: conversation, cursor: current, client: browserId(), details: open }),
        });
        if (!response.ok) throw Error();
        const { peers } = await response.json();
        if (open && !controller.signal.aborted) setResult({ key, peers });
      } catch {
        if (open && !controller.signal.aborted) setResult({ key });
      } finally {
        reading = false;
      }
    }
    void sample();
    const stop = subscribePageResume(sample);
    const timer = setInterval(sample, open ? 5000 : 15000);
    return () => {
      controller.abort();
      stop();
      clearInterval(timer);
    };
  }, [machineId, conversation, key, open]);
  if (!open || !machineId || !conversation) return null;
  const current = cursor();
  return (
    <div className="chat-position" aria-label="Other devices">
      {!current
        ? "No live cursor for this conversation"
        : result?.key !== key
          ? "Checking devices…"
          : !result.peers
            ? "Device positions unavailable"
            : !result.peers.length
              ? "No other device seen in the past hour"
              : result.peers.map((p) => {
                  const a = /^(.+):(\d+)$/.exec(current),
                    b = /^(.+):(\d+)$/.exec(p.cursor);
                  const delta = a && b && a[1] === b[1] ? Number(a[2]) - Number(b[2]) : null;
                  return (
                    <span key={p.device}>
                      {p.device} · {Math.floor(p.age / 1000)}s ago ·{" "}
                      {current === p.cursor
                        ? "Same position"
                        : delta === null
                          ? "Different position"
                          : Math.abs(delta) + (delta > 0 ? " events behind" : " events ahead")}{" "}
                      <code>{p.cursor}</code>
                    </span>
                  );
                })}
    </div>
  );
}
