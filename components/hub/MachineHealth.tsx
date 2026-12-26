"use client";

import { useEffect, useState } from "react";
import { nodeApi } from "@/lib/workspace-scope";
import type { HubMachine } from "@/lib/hub-shell";
import { subscribePageResume } from "@/lib/page-resume";
import styles from "./MachineHealth.module.css";

const features = { sessionRevision: "Pi sync", codexSync: "Codex sync", claudeSync: "Claude sync",
  btw: "Side chat", sentHistory: "Sent history", btwOptions: "Side chat images and models" };
type Reading = { features: Record<string, boolean>; version?: string; api?: number; changed?: string[]; ms: number; at: number };
const time = (at: number) => new Date(at).toLocaleTimeString("en-GB", { hourCycle: "h23" });

async function check(id: string, signal: AbortSignal): Promise<Reading> {
  const get = async (path: string) => {
    const response = await fetch(nodeApi(id, path), { signal, cache: "no-store", redirect: "error" });
    if (!response.ok) throw new Error();
    return response.json();
  };
  const start = performance.now();
  const data = await get("/api/home?capabilities=1&health=1");
  const ms = Math.round(performance.now() - start);
  let changed: unknown = data.changed;
  // Older agents expose the restart watch only in the running snapshot.
  if (!Array.isArray(changed)) {
    const snapshot = await get("/api/agent/running").catch(() => null);
    changed = snapshot?.messages?.find((item: {type: string}) => item.type === "server_code")?.changed;
  }
  return { features: data.capabilities ?? {}, version: typeof data.version === "string" ? data.version : undefined,
    api: Number.isInteger(data.apiVersion) ? data.apiVersion : undefined,
    changed: Array.isArray(changed) ? changed.filter(f => typeof f === "string") : undefined, ms, at: Date.now() };
}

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
  const [reading, setReading] = useState<Reading>();
  const [state, setState] = useState<"checking" | "failed" | "done">("checking");
  useEffect(() => {
    if (!online) return;
    let controller: AbortController | undefined;
    const update = () => {
      if (document.hidden || controller) return;
      const request = controller = new AbortController();
      setState("checking");
      void check(id, AbortSignal.any([request.signal, AbortSignal.timeout(8000)])).then(next => {
        if (!request.signal.aborted) { setReading(next); setState("done"); }
      }).catch(() => { if (!request.signal.aborted) setState("failed"); }).finally(() => { controller = undefined; });
    };
    update();
    const stop = subscribePageResume(update, document, window, false);
    const timer = window.setInterval(update, 30000);
    return () => { stop(); clearInterval(timer); controller?.abort(); };
  }, [id, online, refresh]);
  const changed = reading?.changed;
  const version = machine.version ?? reading?.version;
  return <section aria-label={machine.name + " status"} className={styles.health}>
    <div><span>{version ? "v" + version : "Version unknown"}{reading?.api ? " · API v" + reading.api : ""}</span>
      <span>{!online ? "Not connected" : state === "failed" ? "Check failed" : state === "checking" ? "Checking…" : reading?.ms + " ms round trip"}</span></div>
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
