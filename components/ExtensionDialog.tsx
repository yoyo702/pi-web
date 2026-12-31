"use client";

import { useUiLanguage } from "@/hooks/useUiLanguage";
import { approvalOption, approvalText } from "@/lib/bot-approval";
import { useRef, useState } from "react";
import type { ExtensionUiRequest } from "@/lib/types";
import { isComposingKeyEvent } from "@/lib/keyboard";
import { formatQuestionSelection, parseMultiSelectQuestion } from "@/lib/extension-question";

const COMPOSITION_END_ENTER_GRACE_MS = 150;

export type ExtensionDialogRequest = Extract<ExtensionUiRequest, { method: "select" | "confirm" | "input" | "editor" }>;

/** Mount it with the request's id as its key: the answer being typed belongs to that request. An effect that
 * resets it instead would also run when a chat in the background is shown again. */
export function ExtensionDialog({
  request,
  reference,
  onRespond,
  onRetryQuestion,
}: {
  request: ExtensionDialogRequest;
  reference?: { title: string; options: string[] };
  onRespond: (request: ExtensionDialogRequest, response: { value: string } | { confirmed: boolean } | { cancelled: true }) => void;
  onRetryQuestion?: (request: ExtensionDialogRequest) => Promise<string | null>;
}) {
  const { messages } = useUiLanguage();
  const approval = "botApproval" in request && request.botApproval;
  const translated = approval && approvalText(messages, approval, request.method === "confirm" ? request.message : "");
  const labels = messages.botApproval;
  const [value, setValue] = useState(request.method === "editor" ? request.prefill ?? "" : "");
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const multi = request.method === "input" ? parseMultiSelectQuestion(request.title, request.placeholder) : null;
  const prefill = request.method === "editor" ? request.prefill ?? "" : "";
  const unreadable = request.title.includes("\uFFFD") || (request.method === "select" && request.options.some((option) => option.includes("\uFFFD")));
  const composingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);
  const requestIdRef = useRef(request.id);
  requestIdRef.current = request.id;

  const unsaved = value !== prefill || selected.size > 0 || undefined;
  const submitValue = () => {
    if (request.method === "confirm") {
      onRespond(request, { confirmed: true });
    } else {
      onRespond(request, { value: multi && !value.trim() ? formatQuestionSelection(multi.options, selected) : value });
    }
  };

  if (collapsed) {
    return (
      <div role="region" aria-label={approval ? labels.waiting : "Pending question"} data-unsaved={unsaved} style={{ display: "flex", alignItems: "center", gap: 12, flexShrink: 0, padding: "10px 14px", borderBottom: "1px solid var(--border)", background: "var(--bg-panel)" }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ color: "var(--text-muted)", fontSize: 11 }}>{labels.waiting}</div>
          <div title={multi?.title ?? (translated ? translated.title : request.title)} style={{ color: "var(--text)", fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{(multi?.title ?? (translated ? translated.title : request.title)).split("\n")[0]}</div>
        </div>
        <button type="button" autoFocus onClick={() => setCollapsed(false)} style={{ flexShrink: 0, padding: "7px 10px", border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg)", color: "var(--text)", fontSize: 12, cursor: "pointer" }}>{labels.resume}</button>
      </div>
    );
  }

  return (
    <div
      data-unsaved={unsaved}
      onKeyDownCapture={(event) => {
        if (event.key !== "Escape" || composingRef.current || isComposingKeyEvent(event)) return;
        event.preventDefault();
        event.stopPropagation();
        if (!retrying) setCollapsed(true);
      }}
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 90,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 20,
        background: "rgba(0,0,0,0.18)",
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={multi?.title ?? (translated ? translated.title : request.title)}
        style={{
          width: "min(560px, 100%)",
          border: "1px solid var(--border)",
          borderRadius: 8,
          background: "var(--bg)",
          boxShadow: "0 20px 60px rgba(0,0,0,0.28)",
          overflow: "hidden",
          display: "flex",
          flexDirection: "column",
          maxHeight: "calc(100vh - 40px)",
        }}
      >
        <div style={{ display: "flex", alignItems: "flex-start", gap: 12, padding: "12px 14px", borderBottom: "1px solid var(--border)", flexShrink: 0, maxHeight: "35vh", overflow: "auto" }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ color: "var(--text)", fontSize: 14, fontWeight: 650, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{multi?.title ?? (translated ? translated.title : request.title)}</div>
            <div style={{ marginTop: 3, color: "var(--text-dim)", fontSize: 11, fontFamily: "var(--font-mono)" }}>{approval ? messages.botActivity.question : "extension request"}</div>
          </div>
          <button type="button" autoFocus={request.method === "select" || request.method === "confirm"} disabled={retrying} onClick={() => setCollapsed(true)} title={approval ? labels.view : "Keep this question pending while you read the conversation"} style={{ flexShrink: 0, padding: "5px 8px", border: "1px solid var(--border)", borderRadius: 5, background: "var(--bg-panel)", color: "var(--text-muted)", fontSize: 12, cursor: "pointer" }}>{labels.view}</button>
        </div>

        <div style={{ padding: 14, overflow: "auto", minHeight: 0 }}>
          {unreadable && <div role="alert" style={{ marginBottom: 12, padding: 10, border: "1px solid var(--status-failed)", borderRadius: 6, color: "var(--text-muted)", fontSize: 12, lineHeight: 1.5 }}>
            <div>The question contains unreadable characters. Ask the model to regenerate it before answering.</div>
            {onRetryQuestion && <button type="button" disabled={retrying} onClick={async () => {
              const id = request.id;
              setRetrying(true);
              setRetryError(null);
              try {
                const error = await onRetryQuestion(request);
                if (requestIdRef.current === id) setRetryError(error);
              }
              catch (error) { if (requestIdRef.current === id) setRetryError(error instanceof Error ? error.message : "Could not ask again"); }
              finally { if (requestIdRef.current === id) setRetrying(false); }
            }} style={{ marginTop: 6, padding: "4px 8px", border: "1px solid var(--border)", borderRadius: 5, background: "var(--bg-panel)", color: "var(--text)", cursor: "pointer" }}>{retrying ? "Asking…" : "Ask again"}</button>}
            {retryError && <div style={{ marginTop: 6 }}>{retryError}</div>}
          </div>}
          {request.method === "confirm" && (
            <div style={{ color: "var(--text-muted)", fontSize: 13, lineHeight: 1.6, whiteSpace: "pre-wrap" }}>{translated ? translated.detail : request.message}</div>
          )}
          {request.method === "select" && (
            <div style={{ display: "grid", gap: 8 }}>
              {request.options.map((option) => (
                <button
                  key={option}
                  disabled={retrying}
                  onClick={() => onRespond(request, { value: option })}
                  style={{
                    width: "100%",
                    padding: "9px 10px",
                    borderRadius: 7,
                    border: "1px solid var(--border)",
                    background: "var(--bg-panel)",
                    color: "var(--text)",
                    cursor: "pointer",
                    textAlign: "left",
                    fontSize: 13,
                    whiteSpace: "pre-wrap",
                    overflowWrap: "anywhere",
                  }}
                >
                  {approval ? approvalOption(messages, option) : option}
                </button>
              ))}
            </div>
          )}
          {request.method === "input" && (
            <div style={{ display: "grid", gap: 10 }}>
              {multi && <fieldset style={{ margin: 0, padding: 0, border: 0, minWidth: 0, display: "grid", gap: 8 }}>
                <legend style={{ marginBottom: 8, color: "var(--text-muted)", fontSize: 12 }}>Select all that apply</legend>
                {multi.options.map((option) => <label key={option.number} style={{ display: "flex", alignItems: "flex-start", gap: 9, padding: "10px 11px", border: "1px solid var(--border)", borderRadius: 7, background: selected.has(option.number) ? "var(--bg-selected)" : "var(--bg-panel)", color: "var(--text)", cursor: "pointer" }}>
                  <input type="checkbox" disabled={retrying} autoFocus={option.number === 1} checked={selected.has(option.number)} onChange={() => {
                    setValue("");
                    setSelected((current) => {
                      const next = new Set(current);
                      if (next.has(option.number)) next.delete(option.number);
                      else next.add(option.number);
                      return next;
                    });
                  }} style={{ marginTop: 3, flexShrink: 0, accentColor: "var(--accent)" }} />
                  <span style={{ display: "grid", gap: 4, minWidth: 0, fontSize: 13, lineHeight: 1.5, overflowWrap: "anywhere" }}>
                    <strong style={{ fontWeight: 500 }}>{option.number}. {option.label}</strong>
                    {option.description && <span style={{ color: "var(--text-muted)", fontSize: 12 }}>{option.description}</span>}
                  </span>
                </label>)}
              </fieldset>}
              {!multi && reference && (
                <div style={{ maxHeight: 240, overflow: "auto", padding: 10, border: "1px solid var(--border)", borderRadius: 7, background: "var(--bg-panel)" }}>
                  <div style={{ marginBottom: 8, color: "var(--text-muted)", fontSize: 12, whiteSpace: "pre-wrap" }}>{reference.title}</div>
                  <div style={{ display: "grid", gap: 5 }}>
                    {reference.options.map((option) => (
                      <div key={option} style={{ color: "var(--text)", fontSize: 12, lineHeight: 1.45 }}>{option}</div>
                    ))}
                  </div>
                </div>
              )}
              {multi && <label htmlFor={`extension-answer-${request.id}`} style={{ color: "var(--text-muted)", fontSize: 12 }}>Or write your own answer</label>}
              <input
                id={`extension-answer-${request.id}`}
                disabled={retrying}
                autoFocus={!multi}
                value={value}
                placeholder={multi ? "Your answer…" : request.placeholder}
                onChange={(e) => { setValue(e.target.value); if (multi) setSelected(new Set()); }}
                onCompositionStart={() => { composingRef.current = true; }}
                onCompositionEnd={() => {
                  composingRef.current = false;
                  lastCompositionEndAtRef.current = Date.now();
                }}
                onKeyDown={(e) => {
                  const recentlyComposed = Date.now() - lastCompositionEndAtRef.current < COMPOSITION_END_ENTER_GRACE_MS;
                  const isComposing = composingRef.current || isComposingKeyEvent(e);
                  if (e.key === "Enter") {
                    if (isComposing) return;
                    e.preventDefault();
                    if (!recentlyComposed && (e.metaKey || e.ctrlKey)) submitValue();
                    return;
                  }
                }}
                style={{
                  width: "100%",
                  padding: "9px 10px",
                  borderRadius: 7,
                  border: "1px solid var(--border)",
                  background: "var(--bg-panel)",
                  color: "var(--text)",
                  outline: "none",
                  fontSize: 13,
                }}
              />
              <div style={{ color: "var(--text-dim)", fontSize: 11 }}>Enter confirms IME text · Ctrl/⌘+Enter submits</div>
            </div>
          )}
          {request.method === "editor" && (
            <textarea
              disabled={retrying}
              autoFocus
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onCompositionStart={() => { composingRef.current = true; }}
              onCompositionEnd={() => {
                composingRef.current = false;
                lastCompositionEndAtRef.current = Date.now();
              }}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  if (composingRef.current || isComposingKeyEvent(e)) return;
                  e.preventDefault();
                  if (Date.now() - lastCompositionEndAtRef.current >= COMPOSITION_END_ENTER_GRACE_MS) submitValue();
                }
              }}
              style={{
                width: "100%",
                minHeight: 220,
                padding: 10,
                borderRadius: 7,
                border: "1px solid var(--border)",
                background: "var(--bg-panel)",
                color: "var(--text)",
                outline: "none",
                resize: "vertical",
                fontSize: 13,
                lineHeight: 1.55,
                fontFamily: "var(--font-mono)",
              }}
            />
          )}
        </div>

        <div style={{ display: "flex", flexShrink: 0, justifyContent: "flex-end", gap: 8, padding: "10px 14px", borderTop: "1px solid var(--border)", background: "var(--bg-panel)" }}>
          <button
            disabled={retrying}
            onClick={() => onRespond(request, { cancelled: true })}
            style={{
              padding: "6px 10px",
              borderRadius: 6,
              border: "1px solid var(--border)",
              background: "var(--bg)",
              color: "var(--text-muted)",
              cursor: "pointer",
            }}
          >
            {messages.dialog.cancel}
          </button>
          {request.method === "confirm" ? (
            <button
              disabled={retrying}
              onClick={submitValue}
              style={{
                padding: "6px 10px",
                borderRadius: 6,
                border: "1px solid var(--accent)",
                background: "var(--accent)",
                color: "#fff",
                cursor: "pointer",
              }}
            >
              {approval ? messages.tasks.allow : "Confirm"}
            </button>
          ) : request.method !== "select" ? (
            <button
              disabled={retrying}
              onClick={submitValue}
              style={{
                padding: "6px 10px",
                borderRadius: 6,
                border: "1px solid var(--accent)",
                background: "var(--accent)",
                color: "#fff",
                cursor: "pointer",
              }}
            >
              Submit
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
