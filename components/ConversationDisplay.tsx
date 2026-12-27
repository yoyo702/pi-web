"use client";

import { createContext, useContext, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { ChevronRight, ListFilter, X } from "lucide-react";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { MarkdownBody } from "@/components/MarkdownBody";
import { CopyTextButton } from "@/components/CopyTextButton";

const modes = { compact: "Compact", thinking: "Thinking", detailed: "Detailed" };
type Mode = keyof typeof modes;
type Display = { keepLoaded?: boolean; mode: Mode; live: boolean; fold: boolean };
const defaults: Display = { mode: "compact", live: true, fold: false };
const base = "pi-web:conversation-display:v1";
const changes = new EventTarget();
const fallback = new Map<string, string>();
function subscribe(update: () => void) {
  changes.addEventListener("change", update);
  window.addEventListener("storage", update);
  return () => {
    changes.removeEventListener("change", update);
    window.removeEventListener("storage", update);
  };
}
function read(key: string) {
  if (fallback.has(key)) return fallback.get(key)!;
  try { return localStorage.getItem(key) || ""; } catch { return ""; }
}
function parse(raw: string, inherited: Display): Display {
  try {
    const value = JSON.parse(raw);
    if (Object.hasOwn(modes, value.mode) && typeof value.live === "boolean" && typeof value.fold === "boolean") return value;
  } catch { /* Invalid or missing preference. */ }
  return inherited;
}

export function useConversationDisplay(conversation?: string) {
  const scope = useWorkspaceScope();
  const key = conversation ? scope.workspaceKey(base + ":" + conversation) : base;
  const global = useSyncExternalStore(subscribe, () => read(base), () => "");
  const local = useSyncExternalStore(subscribe, () => read(key), () => "");
  const legacy = useSyncExternalStore(subscribe, () => read(scope.workspaceKey("pi-codex-expand-details")), () => "");
  const display = useMemo(() => {
    const inherited = parse(global, legacy === "1" && conversation && !conversation.startsWith("pi:")
      ? { ...defaults, mode: "detailed" } : defaults);
    return parse(local, inherited);
  }, [conversation, legacy, global, local]);
  function change(patch?: Partial<Display>) {
    changes.dispatchEvent(new CustomEvent("before", { detail: key }));
    const value = patch ? JSON.stringify({ ...display, ...patch }) : "";
    try {
      if (value) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
      fallback.delete(key);
    } catch { fallback.set(key, value); }
    changes.dispatchEvent(new Event("change"));
  }
  return { display, change, overridden: !!conversation && !!local };
}

// Expansion can change the height of every preceding turn. Keep the first
// visible reply in place while React and deferred Markdown settle.
export function useDisplayAnchor(viewport: RefObject<HTMLElement | null>, conversation?: string) {
  const scope = useWorkspaceScope();
  useEffect(() => {
    let cancel: (() => void) | undefined;
    function capture(event: Event) {
      const key = (event as CustomEvent<string>).detail;
      if (key !== base && key !== scope.workspaceKey(base + ":" + conversation)) return;
      cancel?.();
      const el = viewport.current;
      if (!el?.clientHeight) return;
      const { top, bottom } = el.getBoundingClientRect();
      const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
      const anchor = !atEnd && Array.from(el.querySelectorAll<HTMLElement>("[data-entry-id][data-readable]")).find(row => {
        const rect = row.getBoundingClientRect();
        return rect.bottom > top && rect.top < bottom;
      });
      if (!anchor && !atEnd) return;
      const offset = anchor ? anchor.getBoundingClientRect().top - top : 0;
      const id = anchor && anchor.dataset.entryId;
      const controller = new AbortController();
      const restore = () => {
        if (!el.clientHeight) return;
        if (atEnd) el.scrollTo({ top: el.scrollHeight, behavior: "instant" });
        else if (id) {
          const row = el.querySelector<HTMLElement>('[data-entry-id="' + CSS.escape(id) + '"]');
          if (!row) return;
          const delta = row.getBoundingClientRect().top - el.getBoundingClientRect().top - offset;
          if (Math.abs(delta) > 1) el.scrollTo({ top: el.scrollTop + delta, behavior: "instant" });
        }
      };
      const frame = requestAnimationFrame(restore);
      const timers = [60, 160, 400].map(delay => window.setTimeout(restore, delay));
      const end = window.setTimeout(() => controller.abort(), 450);
      cancel = () => {
        controller.abort();
        cancelAnimationFrame(frame);
        timers.forEach(timer => clearTimeout(timer));
        clearTimeout(end);
      };
      for (const type of ["pointerdown", "wheel", "keydown", "touchstart"]) {
        el.addEventListener(type, cancel, { signal: controller.signal, passive: true });
      }
    }
    changes.addEventListener("before", capture);
    return () => { cancel?.(); changes.removeEventListener("before", capture); };
  }, [viewport, scope, conversation]);
}

export const ActiveTurn = createContext(false);
export const DisplayContext = createContext(defaults);
export function DisplayOptions({ conversation }: { conversation?: string }) {
  const { display, change, overridden } = useConversationDisplay(conversation);
  return <div className="conversation-options">
    <div role="group" aria-label="Conversation display mode">
      {(Object.keys(modes) as Mode[]).map(mode => <button key={mode} type="button"
        aria-pressed={display.mode === mode} onClick={() => change({ mode })}>{modes[mode]}</button>)}
    </div>
    <p>{display.mode === "compact" ? "Keep thinking and finished tools in process details."
      : display.mode === "thinking" ? "Read thinking inline with replies. Tool details stay collapsed."
      : "Show thinking and tool details inline."}</p>
    {conversation?.startsWith("pi:") && <label title="Use browser Find across all loaded replies. Large sessions use more memory.">
      <input type="checkbox" checked={display.keepLoaded === true} onChange={e => change({ keepLoaded: e.target.checked })}/> Keep all loaded messages for browser Find
    </label>}
    {display.mode !== "compact" && <>
      <label><input type="checkbox" checked={display.live} onChange={e => change({ live: e.target.checked })}/> Show thinking as it streams</label>
      <label><input type="checkbox" checked={display.fold} onChange={e => change({ fold: e.target.checked })}/> Collapse thinking after each turn</label>
    </>}
    {conversation ? <button type="button" className="display-reset" disabled={!overridden} onClick={() => change()}>
      {overridden ? "Use device default" : "Using device default"}</button> : <small>Default for all machines in this browser.</small>}
  </div>;
}

export function DisplayMenu({ conversation }: { conversation?: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  return <>
    <button type="button" className="display-trigger" aria-label="Conversation display" data-hint="Conversation display" aria-haspopup="dialog"
      onClick={e => {
        const rect = e.currentTarget.getBoundingClientRect();
        const panel = dialog.current!;
        const left = rect.left + 310 <= innerWidth - 8 ? rect.left : rect.right - 310;
        panel.style.setProperty("--display-left", Math.max(8, left) + "px");
        panel.style.setProperty("--display-top", rect.bottom + 6 + "px");
        panel.showModal();
      }}><ListFilter size={16}/></button>
    <dialog ref={dialog} className="display-menu" aria-labelledby={title} onClick={e => {
      if (e.target === e.currentTarget) dialog.current?.close();
    }}>
      <div>
        <div className="display-heading"><strong id={title}>{conversation ? "Conversation display" : "Device default"}</strong>
          <button type="button" aria-label="Close display settings" onClick={() => dialog.current?.close()}><X size={16}/></button></div>
        <DisplayOptions conversation={conversation}/>
      </div>
    </dialog>
  </>;
}

export function useDisplay() { return useContext(DisplayContext); }

export function InlineThinking({ text, duration, live, load }: {
  text: string; duration?: number; live?: boolean; load?: () => Promise<string>;
}) {
  const display = useDisplay();
  const active = useContext(ActiveTurn);
  const automatic = display.mode !== "compact" && (live ? display.live : active || !display.fold);
  const [manual, setManual] = useState<{ mode: Mode; open: boolean }>();
  const open = manual?.mode === display.mode ? manual.open : automatic;
  const root = useRef<HTMLDivElement>(null);
  const [content, setContent] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!open || !load || !root.current || content !== undefined || failed) return;
    let cancelled = false;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(e => e.isIntersecting)) return;
      observer.disconnect();
      void load().then(value => { if (!cancelled) setContent(value); }, () => { if (!cancelled) setFailed(true); });
    }, { rootMargin: "320px" });
    observer.observe(root.current);
    return () => { cancelled = true; observer.disconnect(); };
  }, [open, load, content, failed]);
  const body = load ? content : text;
  return <div className="inline-thinking" ref={root}>
    <div className="thinking-heading">
      <button type="button" aria-expanded={open} onClick={() => setManual({ mode: display.mode, open: !open })}>
        <ChevronRight size={13}/>Thinking{duration !== undefined && <span>{duration}s</span>}
      </button>
      {open && body && <CopyTextButton text={body} ariaLabel="Copy thinking" />}
    </div>
    {open && <div className="thinking-text">
      {failed ? <button type="button" onClick={() => setFailed(false)}>Thinking unavailable · Retry</button>
        : body === undefined ? "Loading thinking…" : <MarkdownBody isStreaming={live}>{body}</MarkdownBody>}
    </div>}
  </div>;
}
