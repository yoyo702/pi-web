"use client";

import { useContext, useEffect, useId, useState } from "react";
import { createPortal } from "react-dom";
import { Activity, CircleAlert, CircleX, Clock3, GitBranch, ListOrdered, Signal, WifiOff } from "lucide-react";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { watchTasks } from "@/lib/hub-task-store";
import type { HubRow } from "@/lib/hub-reader";
import type { HubRecent, HubMachine } from "@/lib/hub-shell";
import { formatRunDuration } from "@/lib/run-duration";
import { startVisiblePoll } from "@/lib/visible-poll";
import { useMachineHealth } from "@/hooks/useMachineHealth";
import { HubStatusHost } from "@/components/ChatSync";

export type TaskFilter = "Running" | "Waiting" | "Failed";

function useReading<T>(url: string, request: typeof fetch, refresh = 0) {
  const [reading, setReading] = useState<{ url: string; data?: T }>();
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    let busy = false;
    const read = async () => {
      if (document.hidden || busy) return;
      busy = true;
      try {
        const result = await request(url, { cache: "no-store", redirect: "error",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]) });
        if (!result.ok) throw new Error();
        const data = await result.json();
        if (!controller.signal.aborted) setReading({ url, data });
      } catch {
        if (!controller.signal.aborted) setReading({ url });
      } finally { busy = false; }
    };
    void read();
    const stop = startVisiblePoll(read, 30000);
    document.addEventListener("visibilitychange", read);
    return () => { stop(); controller.abort(); document.removeEventListener("visibilitychange", read); };
  }, [url, request, refresh]);
  return reading?.url === url ? reading : undefined;
}

export function MobileLatency({ machine, live, open }: { machine: HubMachine; live: boolean; open: () => void }) {
  const online = live && machine.connection === "online";
  const { reading, state } = useMachineHealth(online ? machine.id : undefined);
  const ms = reading?.ms;
  const failed = !online || state === "failed";
  const text = !live ? "Hub disconnected" : !online ? "Not connected" : failed ? "Check failed"
    : ms === undefined ? "Checking" : ms + " ms";
  return <button type="button" className="hub-mobile-latency" aria-haspopup="dialog"
    aria-label={machine.name + " connection · " + text} onClick={open}
    data-warning={failed || (ms != null && ms > 1000)}>
    {failed ? <WifiOff size={15} /> : <><Signal size={13} />{ms == null ? "…" : ms + "ms"}</>}
  </button>;
}

export function HubStatus({ machines, currentId, live, tasks, manage, open }: {
  open:(recent:HubRecent)=>void;
  machines: HubMachine[]; currentId: string | null; live: boolean; tasks: (filter: TaskFilter) => void; manage: () => void;
}) {
  const online = machines.filter(m => live && m.connection === "online");
  const current = online.find(m => m.id === currentId);
  const { reading, state } = useMachineHealth(current?.id);
  const offline = machines.filter(m => m.connection === "offline");
  const counts = [
    ["Running", Activity, online.reduce((n,m) => n + m.working, 0)],
    ["Waiting", CircleAlert, online.reduce((n,m) => n + m.approval, 0)],
    ["Failed", CircleX, online.reduce((n,m) => n + m.projects.reduce((sum,p) => sum + (p.failed || 0), 0), 0)],
  ] as const;
  const hint = current?.name + " · Browser–Hub–agent round trip · Manage machines";
  return <>
    <LatestTask machines={online} open={open}/>
    {counts.map(([label, Icon, count]) => count > 0 && <button key={label} className="hub-indicator"
      data-warning={label !== "Running"} title={label + (label === "Failed" ? " in online projects" : " across online machines")}
      aria-label={label + " tasks (" + count + ")"} onClick={() => tasks(label)}><Icon size={13}/>{count}</button>)}
    {(!live || offline.length > 0) && <button className="hub-indicator" data-warning="true" onClick={manage}
      title={live ? "Offline · " + offline.map(m => m.name).join(", ") : "Hub disconnected"}><WifiOff size={13}/>{live ? offline.length : "Hub"}</button>}
    {current && <button className="hub-indicator hub-latency" title={hint} aria-label={hint} onClick={manage}
      data-warning={state === "failed" || (reading?.ms ?? 0) > 1000}><Signal size={13}/>{state === "failed" ? "Check failed" : reading ? reading.ms + " ms" : "…"}</button>}
  </>;
}

type Summary = { branch: string | null; files: number; additions?: number; deletions?: number };
export function WorkspaceGitStatus({ cwd, refresh, open }: { cwd: string; refresh: number; open: (tab: "branch" | "changes") => void }) {
  const host = useContext(HubStatusHost);
  const scope = useWorkspaceScope();
  const reading = useReading<Summary | { isGitRepository: boolean; branch: string | null; files: unknown[] }>(host ? "/api/git/status?" + new URLSearchParams({ cwd, summary: "1" }) : "", scope.fetch, refresh);
  const result = reading?.data;
  if (!host || !result) return null;
  // Older nodes return the full status even when asked for a summary.
  const data: Summary | null = "isGitRepository" in result
    ? result.isGitRepository && Array.isArray(result.files) ? { branch: result.branch, files: result.files.length } : null
    : result;
  if (!data || !Number.isInteger(data.files)) return null;
  const branch = data.branch || "HEAD";
  const lines = !!(data.additions || data.deletions);
  return createPortal(<div className="hub-git">
    <button className="hub-indicator" title={"Manage branches · " + branch} onClick={() => open("branch")}><GitBranch size={13}/><span>{branch}</span></button>
    {data.files > 0 && <button className="hub-indicator" title={data.files + " changed files · Review changes" + (lines ? " · Tracked text lines vs HEAD" : "")} onClick={() => open("changes")}>
      {lines ? <><span style={{color:"var(--status-running)"}}>+{data.additions}</span><span style={{color:"var(--status-failed)"}}>−{data.deletions}</span></> : data.files + (data.files === 1 ? " file" : " files")}
    </button>}
  </div>, host);
}

function Elapsed({ start }: { start?: number | null }) {
  const [first] = useState(Date.now);
  const [now, setNow] = useState(first);
  useEffect(() => {
    const id = setInterval(() => { if (!document.hidden) setNow(Date.now()); }, 1000);
    return () => clearInterval(id);
  }, []);
  return <span className="hub-indicator hub-elapsed" title={start ? "Current turn duration" : "Running time observed in this view"}>
    <Clock3 size={12}/>{formatRunDuration(now - (start ?? first))}</span>;
}

function ContextStatus({ label, usage }: { label: string; usage: { used: number; limit?: number } }) {
  const id = useId();
  return <>
    <button className="hub-indicator hub-context" title="Current context usage" popoverTarget={id}>{label}</button>
    <div id={id} popover="auto" className="hub-context-info">
      <strong>Current context</strong>
      <div>{usage.used.toLocaleString()}{usage.limit ? " / " + usage.limit.toLocaleString() : ""} tokens</div>
    </div>
  </>;
}

export function RunStatus({ running, queued, start, context, usage }: {
  running: boolean; queued: number; start?: number | null; context?: string; usage?: { used: number; limit?: number } | null;
}) {
  const host = useContext(HubStatusHost);
  if (!host) return null;
  return createPortal(<>
    {running && <Elapsed start={start}/>}
    {queued > 0 && <span className="hub-indicator" title="Queued messages"><ListOrdered size={13}/>{queued}</span>}
    {context && usage && <ContextStatus label={context} usage={usage} />}
  </>, host);
}

function LatestTask({machines,open}:{machines:HubMachine[];open:(recent:HubRecent)=>void}){
  const ids=JSON.stringify(machines.filter(m=>m.working||m.approval).map(m=>m.id));
  const [latest,set]=useState<(HubRow&HubRecent)>();
  useEffect(()=>{
    const active:string[]=JSON.parse(ids);
    const wide=window.matchMedia("(min-width: 1400px)");
    const rows=new Map<string,(HubRow&HubRecent)[]>();
    let stops:(()=>void)[]=[];
    function resize(){
      stops.forEach(stop=>stop());
      rows.clear();
      set(undefined);
      stops=wide.matches ? active.map(machineId=>watchTasks(machineId,data=>{
        rows.set(machineId,(data?.rows??[]).filter(r=>r.state==="approval"||r.state==="working").map(r=>({...r,machineId})));
        set(Array.from(rows.values()).flat().sort((a,b)=>b.updatedAt-a.updatedAt)[0]);
      })) : [];
    }
    resize();
    wide.addEventListener("change",resize);
    return ()=>{wide.removeEventListener("change",resize);stops.forEach(stop=>stop());};
  },[ids]);
  const machine=machines.find(m=>m.id===latest?.machineId&&(m.working||m.approval));
  if(!latest||!machine)return null;
  const label=[machine.name,latest.state==="approval"?"Waiting":"Running",latest.elapsedMs!=null&&formatRunDuration(latest.elapsedMs),latest.title,latest.snippet].filter(Boolean).join(" · ");
  return <button type="button" className="hub-indicator hub-latest-task" title={label} onClick={()=>open(latest)}><span>{label}</span></button>;
}
