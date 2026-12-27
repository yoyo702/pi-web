"use client";

import { fetchJsonFor } from "@/lib/fetch-json";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { chatPorts } from "@/components/composer/ChatBridge";
import { useEffect, useState, useSyncExternalStore } from "react";

import type { TurnFileChange, TurnFileEdit } from "@/lib/turn-changes";
import type { TurnChangesTab } from "@/lib/workspace/tabs";
import { ReviewBoard } from "./composer/ReviewBoard";
import { DiffView } from "./DiffView";
import { useWorkspaceActions } from "./workspace/WorkspaceActions";
import { TurnFileRevert } from "./TurnFileRevert";

function unavailableText(edit: TurnFileEdit) {
  return edit.unavailable === "large-file" ? "This edit exceeds the recorded diff limit."
    : edit.unavailable === "binary-file" ? "A text diff is unavailable for this file."
      : "No before/after diff was recorded for this operation.";
}

export function TurnChangesPanel({ tab }: { tab: TurnChangesTab }) {
  const scope = useWorkspaceScope();
  const ports = chatPorts(scope);
  const draft = tab.provider && tab.provider !== "pi" ? tab.provider + ":" + tab.sessionId : tab.sessionId;
  const ready = useSyncExternalStore(ports.subscribe, () => ports.ready(draft), () => false);
  const { fetchJsonWithTimeout } = fetchJsonFor(scope);

  const [result, setResult] = useState<{ file: TurnFileChange; truncated: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [review,setReview] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [retry, setRetry] = useState(0);
  const actions = useWorkspaceActions();
  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ entryId: tab.replyEntryId, path: tab.filePath });
    const external = tab.provider === "codex" || tab.provider === "claude";
    if (external && tab.cwd) query.set("cwd", tab.cwd);
    const endpoint = external ? `/api/agent-changes/${tab.provider}/${encodeURIComponent(tab.sessionId)}` : `/api/sessions/${encodeURIComponent(tab.sessionId)}/changes`;
    void fetchJsonWithTimeout<{ file: TurnFileChange; truncated: boolean; error?: string }>(`${endpoint}?${query}`, { signal: controller.signal, cache: "no-store" }).then(({ response, body }) => {
      if (controller.signal.aborted) return;
      if (!response.ok || !body.file) throw new Error(body.error || "Could not load recorded changes");
      setError(null); setResult(body);
    }).catch((cause) => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not load recorded changes"); });
    return () => controller.abort();
  }, [tab.sessionId, tab.replyEntryId, tab.filePath, tab.provider, tab.cwd, retry, fetchJsonWithTimeout]);
  return <section className="turn-changes-panel" aria-label="Recorded turn changes">
    <header><div><strong>{tab.filePath.split("/").pop()}</strong><small>Recorded changes · {tab.provider ?? "pi"} · {tab.replyEntryId.slice(0, 8)}</small></div><button type="button" onClick={() => actions.openFile(tab.filePath, tab.provider && tab.provider !== "pi" ? undefined : { sourceSessionId: tab.sessionId })}>Open current file</button></header>
    {error ? <div role="alert" className="turn-changes-panel-notice">{error}<button type="button" onClick={() => setRetry((value) => value + 1)}>Retry</button></div> : !result ? <p role="status" className="turn-changes-panel-notice">Loading recorded changes…</p> : <>
    <TurnFileRevert key={`${tab.provider}:${tab.sessionId}:${tab.replyEntryId}:${tab.filePath}`} tab={tab} hasCheckpoints={!result.truncated && result.file.path === tab.filePath && result.file.edits.length > 0 && result.file.edits.every((edit) => !!edit.checkpointId && !edit.fragment)} />
    {review !== null ? <ReviewBoard key={draft} draft={draft} line={review} close={()=>setReview(null)}
      insert={ready ? text=>!!actions.quoteRecordedLine?.(draft,text) : undefined}/> :
    <div className="turn-quote-help" role="status"><button type="button" onClick={()=>setReview("")}>Batch review</button> {ready ? notice || "Tap a line number to quote it in the original chat." : "Open the original chat to enable line quotes."}</div>}
    <div className="turn-changes-diffs">
      {result.file.edits.map((edit, index) => <section key={edit.toolCallId} aria-label={`Recorded edit ${index + 1}`}><h3>Edit {index + 1}</h3>{edit.fragment && <p className="turn-changes-panel-notice">Saved replacement fragment. File line positions and total line counts were not recorded.</p>}{edit.patch ? <DiffView patch={edit.patch} quoteReady={review!==null || ready} quote={line => {
        const side = line.type === "removed" ? "before" : "after";
        const position = (edit.fragment ? "fragment " : "") + side + " line " + (line.newLineNo ?? line.oldLineNo);
        const source = [tab.provider ?? "pi", tab.replyEntryId, "edit " + (index + 1), position].join(" · ");
        const text = "> " + tab.filePath + " (" + source + ")\n> " + line.text + "\n";
        if (review!==null) return setReview(text);
        setNotice(actions.quoteRecordedLine?.(draft, text) ? "Quoted " + position + " in the original draft." : "Reopen the original chat to quote this line.");
      }} /> : <p className="turn-changes-panel-notice">{edit.patch === "" ? "Empty file change." : unavailableText(edit)}</p>}</section>)}
      {result.truncated && <p className="turn-changes-panel-notice">Only the first recorded edits fit in this preview.</p>}
    </div></>}
  </section>;
}
