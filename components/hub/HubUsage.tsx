"use client";
import { useEffect, useState } from "react";
import { UsageChart } from "@/components/UsageOverview";
import type { HubMachine } from "@/lib/hub-shell";
import { nodeApi } from "@/lib/workspace-scope";
import { USAGE_PROVIDERS, USAGE_WINDOWS, usageLine, usageTokenTotal, formatTokenCount, type UsageReport, type UsageWindow } from "@/lib/usage-summary";

export function HubUsage({machines}:{machines:HubMachine[]}) {
  const [hours,setHours]=useState<UsageWindow>(24);
  const [refresh,setRefresh]=useState(0);
  const [data,setData]=useState<Record<string,UsageReport|null>>({});
  const online=JSON.stringify(machines.filter(m=>m.connection==="online").map(m=>m.id));
  useEffect(()=>{
    const controller=new AbortController();
    const pending:string[]=JSON.parse(online);
    setData({});
    async function load(){
      while(pending.length && !controller.signal.aborted){
        const id=pending.shift()!;
        let report:UsageReport|null=null;
        try {
          const res=await fetch(nodeApi(id,"/api/usage?hours="+hours),{cache:"no-store",signal:AbortSignal.any([controller.signal,AbortSignal.timeout(30000)])});
          if (!res.ok) throw Error();
          const body:UsageReport=await res.json();
          if (!Array.isArray(body.hours) || !Number.isFinite(body.since) || !Number.isFinite(usageTokenTotal(body.totals.tokens)) ||
            !USAGE_PROVIDERS.every(p=>Number.isFinite(usageTokenTotal(body.providers[p].tokens)))) throw Error();
          report=body;
        } catch { /* One unavailable machine must not block the others. */ }
        if(!controller.signal.aborted) setData(prev=>({...prev,[id]:report}));
      }
    }
    for(let i=0;i<3;i++) void load();
    return ()=>controller.abort();
  },[online,hours,refresh]);
  const reports=Object.values(data).filter((r):r is UsageReport=>!!r);
  const now=Date.now();
  return <section aria-label="Machine usage" className="hub-usage">
    <div className="hub-task-controls">{USAGE_WINDOWS.map(h=><button key={h} aria-pressed={hours===h} onClick={()=>setHours(h)}>{h===24?"24h":h/24+"d"}</button>)}
      <button onClick={()=>setRefresh(r=>r+1)}>Refresh usage</button></div>
    <strong>{formatTokenCount(reports.reduce((n,r)=>n+usageTokenTotal(r.totals.tokens),0))} tokens · {reports.length}/{machines.length} machines</strong>
    {machines.map(m=>{
      const r=data[m.id];
      return <article key={m.id}>
        <strong>{m.name}</strong>
        {m.connection!=="online" ? " · Offline" : r===null ? " · Unavailable" : !r ? " · Loading…" : <>
          <UsageChart data={r} hours={hours} now={now}/>
          {USAGE_PROVIDERS.map(p=><div key={p}>{p} · {usageLine(r.providers[p])}</div>)}
          {r.codexQuota?.length ? r.codexQuota.map(q=><small key={q.window}>Codex · {q.minutes ? q.minutes+" min" : q.window} · {q.resetsAt<=now ? "Snapshot expired" :
            Math.round(q.remaining)+"% remaining · Resets "+new Date(q.resetsAt).toLocaleString()} · Recorded {new Date(q.at).toLocaleString()}</small>)
            : <small>No provider quota reported</small>}
        </>}
      </article>;
    })}
    <small>From session records. Costs are recorded by Pi. Quotas are snapshots and may refer to the same account on multiple machines.</small>
  </section>;
}
