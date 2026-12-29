"use client";

import { useEffect, useState } from "react";
import { nodeApi } from "@/lib/workspace-scope";
import type { HubMachine } from "@/lib/hub-shell";
import { useMachineHealth } from "@/hooks/useMachineHealth";
import styles from "./MachineHealth.module.css";

const features = { sessionRevision: "Pi sync", codexSync: "Codex sync", claudeSync: "Claude sync",
  btw: "Side chat", sentHistory: "Sent history", btwOptions: "Side chat images and models" };
const gib = (bytes: number) => (bytes / 2 ** 30).toFixed(1);
const time = (at: number) => new Date(at).toLocaleTimeString("en-GB", { hourCycle: "h23" });

type DraftStats = { count: number; maxFiles: number; bytes: number; maxBytes: number };
function DraftUsage({ id, refresh }: { id: string; refresh: number }) {
  const [usage, setUsage] = useState<DraftStats>();
  useEffect(() => {
    const abort = new AbortController();
    void fetch("/api/hub/drafts", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ machineId: id, stats: true }), signal: AbortSignal.any([abort.signal, AbortSignal.timeout(8000)]),
    }).then(r => r.ok ? r.json() : undefined).then(stats => {
      if (!abort.signal.aborted) setUsage(stats);
    }).catch(() => { if (!abort.signal.aborted) setUsage(undefined); });
    return () => abort.abort();
  }, [id, refresh]);
  return <div><span>Hub draft storage</span><span>{usage
    ? `${usage.count}/${usage.maxFiles} records · ${(usage.bytes / 1048576).toFixed(2)}/${usage.maxBytes / 1048576} MiB`
    : "Unknown"}</span></div>;
}

export function MachineHealth({ machine, sharedDrafts, live, refresh }: { sharedDrafts?: boolean; machine: HubMachine; live: boolean; refresh: number }) {
  const { id, connection, catalogSync } = machine;
  const online = live && connection === "online";
  const { reading, state } = useMachineHealth(online ? id : undefined);
  const resources = reading?.resources;
  const [legacy, setLegacy] = useState<{ sample: typeof reading; files: string[] }>();
  useEffect(() => {
    // Only an open details panel needs the large snapshot on older nodes.
    if (!reading || reading.changed !== undefined) return;
    const request = new AbortController();
    void fetch(nodeApi(id, "/api/agent/running"), {
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(8000)]), cache: "no-store", redirect: "error",
    }).then(response => response.ok ? response.json() : null).then(snapshot => {
      const files = snapshot?.messages?.find((item: { type: string }) => item.type === "server_code")?.changed;
      if (!request.signal.aborted && Array.isArray(files)) setLegacy({ sample: reading, files: files.filter(f => typeof f === "string") });
    }).catch(() => { /* The restart status remains unknown. */ });
    return () => request.abort();
  }, [id, reading]);
  const changed = reading?.changed ?? (legacy?.sample === reading ? legacy?.files : undefined);
  const version = reading?.version ?? machine.version;
  const hubVersion = process.env.NEXT_PUBLIC_APP_VERSION;
  return <section aria-label={machine.name + " status"} className={styles.health}>
    <div><span>{version ? "v" + version : "Version unknown"}{reading?.api ? " · API v" + reading.api : ""}</span>
      <span>{!online ? "Not connected" : state === "failed" ? "Check failed" : state === "checking" ? "Checking…" : reading?.ms + " ms round trip"}</span></div>
    {machine.lastHeartbeat && <div><span>Last heartbeat</span><span title={new Date(machine.lastHeartbeat).toLocaleString()}>{time(machine.lastHeartbeat)}</span></div>}
    {online && machine.piRuntime && <div><span>Pi runtime</span><strong data-warning={machine.piRuntime === "busy" || machine.piRuntime === "exited"}>
      {{ready:"Ready",idle:"Idle",busy:"Busy · delayed heartbeat",exited:"Process exited"}[machine.piRuntime]}
    </strong></div>}
    {machine.incident && <details><summary>{machine.incident.until ? "Last interruption" : "Disconnected"} · {time(machine.incident.since)} · {machine.incident.retries} retries</summary>
      {machine.incident.reason}
      {machine.incident.until && <p>Restored {time(machine.incident.until)} · {Math.round((machine.incident.until-machine.incident.since)/1000)} s</p>}
    </details>}
    {machine.version && machine.version!==version && <div><span>Agent v{machine.version}</span><strong data-warning>Server v{version}</strong></div>}
    {hubVersion && <div><span>Hub v{hubVersion} · API v2</span>
      <strong data-warning={!!version && (version !== hubVersion || !!reading?.api && reading.api !== 2)}>{!online || !reading?.api || !version ? "Comparison unavailable" : reading.api !== 2 ? "Different API" : version !== hubVersion ? "Different version" : "Same release version"}</strong></div>}
    {resources && <>
      <div><span>CPU · {resources.cores} cores</span><span>{resources.load != null && resources.load.toFixed(2) + " load (1 min)"}</span></div>
      <div><span>Memory in use</span><span>{gib(resources.total - resources.free)} / {gib(resources.total)} GiB</span></div>
      <div><span>Agent RSS</span><span>{Math.round(resources.rss / 2 ** 20)} MiB</span></div>
    </>}
    {online && state === "done" && reading && Object.entries(features).map(([key, label]) =>
      <div key={key}><span>{label}</span>
        <strong data-warning={reading.features[key] !== true}>{reading.features[key] === true ? "Supported"
          : reading.features[key] === false ? "Legacy mode · Update node" : "Not reported"}</strong></div>)}
    {sharedDrafts && <DraftUsage id={id} refresh={refresh} />}
    <div><span>Project sync</span><span title={catalogSync?.lastSuccess ? new Date(catalogSync.lastSuccess).toLocaleString("en-GB") : undefined}>
      {catalogSync?.state ?? "Unknown"}{catalogSync?.reason && " · " + catalogSync.reason}{catalogSync?.lastSuccess && " · " + time(catalogSync.lastSuccess)}</span></div>
    <div><span>{reading ? "Checked " + time(reading.at) : "Agent"}</span>
      <strong data-warning={!!changed?.length}>{!online || state !== "done" || !changed ? "Restart status unknown" : changed.length ? "Restart needed" : "No restart needed"}</strong></div>
    {online && state === "done" && !!changed?.length && <details><summary>Changed files ({changed.length})</summary>{changed.map(file => <code key={file}>{file}</code>)}</details>}
  </section>;
}
