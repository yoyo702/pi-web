"use client";

import { useEffect, useRef, useState } from "react";
import { CodexRequestCard, isCodexCardRequest, type CodexServerRequest } from "@/components/agents/codex/CodexRequestCard";
import { ClaudePermissionCard, type ClaudePermissionRequest } from "@/components/agents/claude/ClaudePermissionCard";
import type { HubRecent } from "@/lib/hub-shell";
import type { HubRow } from "@/lib/hub-reader";
import { useQuickReplies } from "@/hooks/useReplyList";
import { nodeApi } from "@/lib/workspace-scope";

type Pending = { runtimeId: string; requests: (ClaudePermissionRequest | CodexServerRequest)[] };

export function InboxAction({ row, onDone }: { row: HubRecent & HubRow; onDone: () => void }) {
  const [pending, setPending] = useState<Pending>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [reply, setReply] = useState("");
  const replies = useQuickReplies(true);
  const locked = useRef(false);
  const base = nodeApi(row.machineId, row.kind === "pi" ? "/api/agent/" + encodeURIComponent(row.id)
    : "/api/" + row.kind + "/chat/" + encodeURIComponent(row.id));
  useEffect(() => {
    if (row.kind === "pi") return;
    const controller = new AbortController();
    void fetch(base + "/sync?inbox=1&cwd=" + encodeURIComponent(row.cwd), {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]), cache: "no-store",
    }).then(async response => {
      if (!response.ok) throw Error();
      const data: Pending = await response.json();
      if (!data.runtimeId || !Array.isArray(data.requests) || !data.requests.length) throw Error();
      setPending(data);
    }).catch(() => {
      if (!controller.signal.aborted) setError("Request unavailable. Open the conversation to check its status.");
    });
    return () => controller.abort();
  }, [base, row.cwd, row.kind]);

  async function answer(requestId: string, value: Record<string, unknown>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    try {
      const response = await fetch(base + (row.kind === "pi" ? "" : row.kind === "codex" ? "/approve" : "/respond"), {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(30000),
        body: JSON.stringify(row.kind === "pi" ? { type: "prompt", message: reply.trim(), replyToNotice: row.replyId }
          : { ...value, cwd: row.cwd, runtimeId: pending?.runtimeId, requestId }),
      });
      if (response.status === 409) {
        setError("Request changed or expired. Refresh the inbox.");
        return;
      }
      if (!response.ok) throw Error();
      if (pending && pending.requests.length > 1) {
        setPending({ ...pending, requests: pending.requests.slice(1) });
        locked.current = false;
        setBusy(false);
      } else onDone();
    } catch {
      setError("Delivery unconfirmed. Check the conversation before trying again.");
    }
  }
  const request = pending?.requests[0];
  return <fieldset className="hub-inbox-action" disabled={busy}>
    {error && <p role="alert">{error}</p>}
    {row.kind === "pi" ? <>
      <div>{replies.slice(0,3).map(text=><button type="button" key={text} onClick={()=>setReply(v=>v?v+"\n"+text:text)}>{text}</button>)}</div>
      <textarea rows={3} value={reply} aria-label="Reply to question" placeholder="Reply to question" onChange={event => setReply(event.target.value)} />
      {reply.trimStart().startsWith("/") && <p>Open the conversation to run a slash command.</p>}
      <button type="button" disabled={!reply.trim() || reply.trimStart().startsWith("/")} onClick={() => void answer("", {})}>Send reply</button>
    </> : !request ? !error && <p>Checking request…</p>
    : "request_id" in request && row.kind === "claude" && request.request ?
      <ClaudePermissionCard key={request.request_id} request={request} position={1} total={pending!.requests.length} onAnswer={answer} />
    : "method" in request && row.kind === "codex" && isCodexCardRequest(request.method) && request.params ?
      <CodexRequestCard key={request.id} request={request} position={1} total={pending!.requests.length} onAnswer={answer} />
    : <p>Open this conversation to respond.</p>}
  </fieldset>;
}
