"use client";

import { fetchJsonFor } from "@/lib/fetch-json";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useEffect, useState } from "react";

import { contextUsageExplanation, compactionTriggerExplanation } from "@/lib/context-usage";
import type { SessionUsageDetails as UsageDetails } from "@/lib/session-usage";

const number = (value: number | null) => value === null ? "Unknown" : value.toLocaleString();
const duration = (ms: number | null) => ms === null ? "Unknown" : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;

function Metrics({ rows }: { rows: { label: string; value: string; title?: string }[] }) {
  return <dl className="session-usage-metrics">{rows.map((row) => <div key={row.label} title={row.title}><dt>{row.label}</dt><dd>{row.value}</dd></div>)}</dl>;
}

export function SessionUsageDetails({ sessionId, leafId, revision }: { sessionId: string; leafId: string | null; revision: string }) {
  const nodeScope = useWorkspaceScope();
  const { fetchJsonWithTimeout } = fetchJsonFor(nodeScope);

  const scope = `${sessionId}:${leafId ?? "tip"}`;
  const [snapshot, setSnapshot] = useState<{ scope: string; details?: UsageDetails; error?: string } | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const query = leafId ? `?${new URLSearchParams({ leafId })}` : "";
    void fetchJsonWithTimeout<UsageDetails & { error?: string }>(`/api/sessions/${encodeURIComponent(sessionId)}/usage${query}`, { signal: controller.signal, cache: "no-store" }).then(({ response, body }) => {
      if (controller.signal.aborted) return;
      if (!response.ok || !body.context) throw new Error(body.error || "Could not load context usage");
      setSnapshot({ scope, details: body });
    }).catch((cause) => { if (!controller.signal.aborted) setSnapshot({ scope, error: cause instanceof Error ? cause.message : "Could not load context usage" }); });
    return () => controller.abort();
  }, [sessionId, leafId, scope, revision, retry, fetchJsonWithTimeout]);
  const current = snapshot?.scope === scope ? snapshot : null;
  const details = current?.details;
  const ctx = details?.context;
  const percent = ctx?.contextWindow ? ctx.tokens / ctx.contextWindow * 100 : null;
  const request = details?.lastRequest;
  const turn = details?.lastTurn;
  return <section className="session-usage" aria-label="Context usage details">
    <header><strong>Context usage</strong><span>{ctx?.live ? "Current branch · preflight reading" : "Selected branch · saved data"}</span></header>
    {current?.error ? <p role="alert">{current.error} <button type="button" onClick={() => setRetry((value) => value + 1)}>Retry</button></p> : !details || !ctx ? <p role="status">Loading context usage…</p> : <>
      <div className="session-usage-capacity">
        <div><strong>{percent === null ? "Capacity unknown" : `${percent.toFixed(1)}% used`}</strong><span>{number(ctx.tokens)} / {number(ctx.contextWindow)} tokens</span></div>
        {percent !== null && <div role="meter" aria-label="Context capacity used" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, percent)} aria-valuetext={`${percent.toFixed(1)}% used`} className="session-usage-meter"><span style={{ width: `${Math.min(100, percent)}%`, background: percent > 90 ? "var(--status-failed)" : percent > 70 ? "var(--status-approval)" : "var(--accent)" }} /></div>}
        {ctx.live && ctx.contextWindow && <small>{contextUsageExplanation({ ...ctx, contextWindow: ctx.contextWindow, model: ctx.model ?? undefined, percent })}</small>}
        <small>{ctx.contextWindow ? `${number(Math.max(0, ctx.contextWindow - ctx.tokens))} tokens remaining. ` : ""}{ctx.source === "usage" ? "Based on the latest valid request plus later messages." : "Estimated from saved context; actual provider usage may differ."}{ctx.windowSource === "configured" ? " Capacity uses current local model settings." : ""}</small>
      </div>
      {percent!==null && percent>=85 && <p role="status">Context nearly full. Compact the chat or use Hand off to agent before continuing.</p>}
      {!!details.models?.length && <details className="workbench-tools">
        <summary>Branch usage · {details.models.length} model(s)</summary>
        <small>Latest {details.trend?.length} requests · tokens including cache and output. Gaps indicate missing usage.</small>
        <div style={{display:"flex",gap:3,alignItems:"end",height:44}}>
          {details.trend?.map((value,i)=><span key={i} title={number(value)+" tokens"} style={{flex:1,height:value===null?0:Math.max(2,42*value/Math.max(1,...details.trend!.map(v=>v??0))),background:"var(--accent)",borderRadius:2}}/>)}
        </div>
        {details.models.map(row=><p key={row.name}>{row.name} · {row.requests} requests · {number(row.tokens)} tokens · {row.cost===null?"Cost unknown":"$"+row.cost.toFixed(4)}</p>)}
        <small>Recorded model costs, not a bill. Totals are unknown if any measurement is missing.</small>
      </details>}
      <div className="session-usage-sections">
        <section aria-label="Latest model request"><h3>Latest model request</h3>{request ? <>
          <p className="session-usage-model">{request.provider} / {request.model}{request.status === "error" ? " · Failed" : request.status === "aborted" ? " · Aborted" : ""}</p>
          <Metrics rows={[
            { label: "Input", value: number(request.input) }, { label: "Output", value: number(request.output) },
            { label: "Cache read", value: number(request.cacheRead) }, { label: "Cache write", value: number(request.cacheWrite) },
            { label: "Cache hit", value: request.cacheHitPercent === null ? "Unknown" : `${request.cacheHitPercent.toFixed(1)}%`, title: "Cache read / (input + cache read + cache write)" },
            { label: "Request time", value: duration(request.requestMs), title: "Elapsed time including request preparation, waiting and streaming; excludes tool execution." },
            { label: "Avg. output rate", value: request.outputPerSecond === null ? "Unknown" : `${request.outputPerSecond.toFixed(1)} tok/s`, title: "Output tokens / total request time, including waiting. Not streaming-only speed." },
          ]} />
        </> : <p>No model requests recorded.</p>}</section>
        <section aria-label="Latest user turn"><h3>Latest user turn</h3>{turn ? <>
          <p className="session-usage-model">{turn.requests} model request{turn.requests === 1 ? "" : "s"} · {turn.measuredRequests} with token usage</p>
          <Metrics rows={[
            { label: "Input total", value: number(turn.input) }, { label: "Output total", value: number(turn.output) },
            { label: "Cache read total", value: number(turn.cacheRead) }, { label: "Cache write total", value: number(turn.cacheWrite) },
            { label: "Request time total", value: duration(turn.requestMs) },
          ]} />
          <small>Totals include all tool-loop requests in this turn. Request time excludes tools. Missing measurements show as unknown.</small>
        </> : <p>No user turns recorded.</p>}</section>
      </div>
      {details.compaction && <section className="session-usage-compaction" aria-label="Latest compaction"><h3>Latest compaction</h3><Metrics rows={[{ label: "Before", value: number(details.compaction.tokensBefore) }, { label: "After (estimated)", value: number(details.compaction.estimatedTokensAfter) }]} />{details.compaction.trigger && <p>{compactionTriggerExplanation(details.compaction.trigger)}</p>}</section>}
      <small className="session-usage-note">Timing is recorded for new requests. Older sessions may have token usage without timing.</small>
    </>}
  </section>;
}
