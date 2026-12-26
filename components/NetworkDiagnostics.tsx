"use client";

import { sessionReadFor } from "@/lib/session-read";
import { networkProbeFor } from "@/lib/network-probe";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Activity, Square } from "lucide-react";
import { readMetrics, slowMs, subscribeMetrics } from "@/lib/network-metrics";
import { describeProbe, type ProbeResult } from "@/lib/network-probe";
import { historyPageSize } from "@/lib/session-network";

import { CopyTextButton } from "./CopyTextButton";

function ms(value?: number) { return value == null ? "—" : `${value} ms`; }
function time(at: number) { return new Date(at).toLocaleTimeString("en-GB", { hourCycle: "h23" }); }

export function NetworkDiagnostics({ sessionId }: { sessionId: string | null }) {
  const scope = useWorkspaceScope();
  const { readSessionJson } = sessionReadFor(scope);
  const { probeNetwork } = networkProbeFor(scope);

  const metrics = useSyncExternalStore(subscribeMetrics, readMetrics, readMetrics);
  const [rows, setRows] = useState<ProbeResult[]>([]);
  const [path, setPath] = useState("Not tested");
  const [slow, setSlow] = useState(false);
  const [state, setState] = useState<"idle" | "running" | "done" | "stopped">("idle");
  const run = useRef<AbortController | null>(null);
  const running = state === "running";
  useEffect(() => () => run.current?.abort(), []);
  const test = async () => {
    if (run.current) {
      run.current.abort();
      run.current = null;
      setPath("Unverified");
      setState("stopped");
      return;
    }
    const controller = new AbortController();
    run.current = controller;
    setRows([]);
    setState("running");
    const limit = historyPageSize();
    setPath("Checking…");
    const route = readSessionJson<{ path: string; reason?: string }>("/api/network-path", controller.signal, 12000)
      .then(result => {
        const label = result.path === "direct" ? "Tailscale Direct" : result.path === "derp" ? "Tailscale DERP"
          : result.path === "peer-relay" ? "Tailscale Peer Relay" : "Unverified";
        const reason = result.reason === "not-tailnet" ? "No Tailscale address received for this device"
          : result.reason === "unavailable" ? "Host lookup unavailable"
          : result.reason === "unsigned" ? "Not signed in" : "No active route for this device";
        if (!controller.signal.aborted) setPath(label === "Unverified" ? "Unverified · " + reason : label);
      }).catch(error => {
        if (!controller.signal.aborted) setPath(String(error).includes("timed out") ? "Unverified · Lookup exceeded 12 seconds" : "Unverified · Request failed");
      });
    await probeNetwork(sessionId, limit, controller.signal, row => setRows(prev => [...prev, row]));
    await route;
    if (run.current === controller) {
      run.current = null;
      setState("done");
    }
  };
  const { median, speed, alerts } = describeProbe(rows);
  const requests = slow ? metrics.slow : metrics.recent;
  const host = window.location.hostname;
  const access = host.endsWith(".ts.net") ? "Tailscale domain" : window.location.protocol === "https:" ? "HTTPS" : "HTTP";
  const report = JSON.stringify({ capturedAt: new Date().toISOString(), access, path, state, medianMs: median,
    downloadKBps: speed, probes: rows, alerts, ...metrics }, null, 2);
  return <div className="network-check">
    <div className="settings-title"><h2>Network and performance diagnostics</h2>
      <p>Tests only this instance of pi-web. Downloads a 128 KiB sample and reads the session list{sessionId ? " and current Pi session history" : ""}. No messages are sent.</p>
    </div>
    <div className="nc-actions">
      <button type="button" className="nc-test" onClick={test}>{running ? <Square size={13}/> : <Activity size={15}/>}{running ? "Stop test" : "Run test"}</button>
      <CopyTextButton text={report} label="Copy diagnostics report" />
      <span role="status">{running ? `Completed ${rows.length}/${sessionId ? 6 : 5}` : state === "done" ? "Test complete" : state === "stopped" ? "Stopped" : ""}</span>
    </div>
    <div className="nc-grid">
      <div><small>HTTP median round trip</small><strong>{ms(median)}</strong></div>
      <div><small>Sample download speed</small><strong>{speed == null ? "—" : speed + " KB/s"}</strong></div>
    </div>
    {alerts.length > 0 && <p role="alert" className="nc-warning">{alerts.join(" ")}</p>}
    {rows.length > 0 && <table><thead><tr><th>Test</th><th>Server</th><th>Total</th></tr></thead>
      <tbody>{rows.map(r => <tr key={r.label}><td>{r.label}{r.bodyMs != null && <small>Headers {ms(r.headersMs)} · Read {ms(r.bodyMs)}</small>}</td><td>{ms(r.serverMs)}</td><td>{r.error || ms(r.ms)}</td></tr>)}</tbody></table>}
    <p>Last session render took about <b>{ms(metrics.render?.ms)}</b> {metrics.render && " · " + time(metrics.render.at)}<br/>
      Measured from the end of history parsing to the next frame after the UI updates. Totals include server time. Missing values appear as —.</p>
    <details><summary>Connection · {path}</summary>
      <p>Connected via {access}. Direct means Tailscale uses no relay. Traffic may still pass through a proxy. OpenClash nodes must be checked on the router. Timings include browser queuing and server response time.</p>
    </details>
    <section className="settings-section">
      <div className="nc-actions">{[false,true].map(flag => <button key={String(flag)} aria-pressed={flag === slow} type="button" onClick={() => setSlow(flag)}>{flag ? "Slow requests ≥ 2 s" : "Recent requests"}</button>)}</div>
      <p>This tab only, up to 20 entries per type. Time before sending includes queuing and connection setup. Reports exclude URLs, session IDs and message text.</p>
      {requests.length ? <table><thead><tr><th>Time / request</th><th>Server</th><th>Total</th></tr></thead>
        <tbody>{requests.map((r,i) => <tr key={i}><td>{r.kind} {r.status && r.status >= 400 ? r.status : ""}<small>{time(r.at)}{r.bytes ? " · " + Math.ceil(r.bytes / 1024) + " KiB" : ""}</small>
          {r.firstByteMs != null && <small>Before sending {ms(r.beforeRequestMs)} · First byte {ms(r.firstByteMs)} · Download {ms(r.downloadMs)}</small>}</td>
          <td>{ms(r.serverMs)}</td><td className={r.ms >= slowMs ? "nc-warning" : ""}>{ms(r.ms)}</td></tr>)}</tbody></table> : <p>{slow ? "No slow requests yet." : "No data yet. Open a session or run a test."}</p>}
    </section>
  </div>;
}
