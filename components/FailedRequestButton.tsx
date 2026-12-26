"use client";

import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AssistantMessage } from "@/lib/types";
import type { RequestDiagnostic } from "@/lib/request-diagnostics";
import { CopyTextButton } from "./CopyTextButton";
import { useDialogEscape } from "./agents/use-dialog-escape";

export function FailedRequestButton({ sessionId, message }: { sessionId?: string; message: AssistantMessage }) {
  const [open, setOpen] = useState(false);
  const available = !!sessionId && Number.isFinite(message.timestamp) && !!message.provider && !!message.model;
  return <>
    <button type="button" className="copy-text-button" disabled={!available} onClick={() => setOpen(true)}>View request</button>
    {open && available && <RequestDetails sessionId={sessionId!} message={message} onClose={() => setOpen(false)} />}
  </>;
}

function RequestDetails({ sessionId, message, onClose }: { sessionId: string; message: AssistantMessage; onClose: () => void }) {
  const scope = useWorkspaceScope();
  const { fetch } = scope;

  const dialog = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const [result, setResult] = useState<{ diagnostic: RequestDiagnostic | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useDialogEscape(onClose, false);
  useEffect(() => {
    const previousFocus = document.activeElement as HTMLElement | null;
    dialog.current?.querySelector<HTMLButtonElement>("[data-close]")?.focus();
    return () => previousFocus?.focus();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("Request details timed out. Try again.")), 10_000);
    const query = new URLSearchParams({ timestamp: String(message.timestamp), provider: message.provider, model: message.model });
    setError(null);
    setResult(null);
    void (async () => {
      try {
        const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/request?${query}`, { cache: "no-store", signal: controller.signal });
        const body = await response.json();
        if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
        if (!controller.signal.aborted) setResult(body);
      } catch (cause) {
        if (controller.signal.aborted && controller.signal.reason?.name === "AbortError") return;
        setError(controller.signal.aborted ? String(controller.signal.reason?.message || "Request timed out") : cause instanceof Error ? cause.message : String(cause));
      } finally { clearTimeout(timer); }
    })();
    return () => { clearTimeout(timer); controller.abort(); };
  }, [sessionId, message.timestamp, message.provider, message.model, attempt, fetch]);
  const diagnostic = result?.diagnostic;
  const text = diagnostic ? JSON.stringify(diagnostic.payload, null, 2) : "";
  return createPortal(<div className="failed-request-backdrop" onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby={titleId} className="failed-request-dialog"
      onKeyDown={(event) => {
        if (event.key !== "Tab") return;
        const targets = dialog.current?.querySelectorAll<HTMLElement>('button, [tabindex="0"]');
        if (!targets?.length) return;
        const first = targets[0];
        const last = targets[targets.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }}>
    <div className="failed-request-content">
      <div className="failed-request-heading">
        <h2 id={titleId}>Failed request</h2>
        {diagnostic && <CopyTextButton text={text} label="Copy request" />}
        <button type="button" className="copy-text-button" onClick={onClose} data-close>Close</button>
      </div>
      <div className="failed-request-meta">{message.provider} / {message.model}</div>
      {!result && !error && <p role="status">Loading request…</p>}
      {error && <div role="alert"><p>{error}</p><button type="button" className="copy-text-button" onClick={() => setAttempt((value) => value + 1)}>Retry</button></div>}
      {result && !diagnostic && <p>No saved request is available for this message. Requests made before capture was enabled, outside this web app, or removed by the storage limit cannot be restored exactly. New failed requests will be saved here.</p>}
      {diagnostic && <>
        <div className="failed-request-meta">Captured {new Date(diagnostic.capturedAt).toLocaleString("en-GB")}</div>
        <p>Provider request body after extension changes, including instructions, conversation context and tools when present. Credentials and image/file bytes are omitted.</p>
        {diagnostic.truncated && <p role="status">This request exceeded the diagnostic size limit. Some content is truncated.</p>}
        <pre tabIndex={0} aria-label="Request body" className="failed-request-body">{text}</pre>
      </>}
    </div>
    </div>
  </div>, document.body);
}
