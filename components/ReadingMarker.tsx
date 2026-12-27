"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";

type Reading = { revision: string; value: string; conflict?: boolean };

// Only share stable entry ids. Local pixel/paragraph restoration remains
// independent so another browser can never scroll this one remotely.
export function ReadingMarker({ viewport, conversation, tail }: {
  viewport: RefObject<HTMLElement | null>; conversation: string; tail?: string;
}) {
  const scope = useWorkspaceScope();
  const [target, setTarget] = useState<HTMLElement>();
  const [failed, setFailed] = useState(false);
  const schedule = useRef<() => void>(undefined);
  useEffect(() => {
    const el = viewport.current;
    const machineId = scope.workspaceMachine();
    if (!el || !machineId) return;
    const controller = new AbortController();
    let timer = 0;
    let marker: Reading | undefined;
    let saving = false;
    let initial = true;
    let refresh = true;
    function resetBoundary() {
      firstNew?.removeAttribute("data-new-messages");
      firstNew = undefined;
      setTarget(undefined);
      initial = true;
    }
    function resume() {
      refresh = true;
      later();
    }
    const visible = () => !document.hidden && el.clientHeight > 0 && !el.closest("[inert], [aria-hidden=true]");
    let firstNew: HTMLElement | undefined;
    const entries = () => Array.from(el.querySelectorAll<HTMLElement>("[data-entry-id][data-readable]"));
    async function request(edit?: { base: string; value: string }): Promise<Reading | undefined> {
      try {
        const response = await scope.fetch("/api/hub/reading", {
          method: "POST", headers: { "Content-Type": "application/json" },
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]),
          body: JSON.stringify({ machineId, key: conversation, ...edit }),
        });
        if (response.ok) {
          const result: Reading = await response.json();
          if (!controller.signal.aborted) setFailed(false);
          return result;
        }
      } catch { /* Local reading and navigation still work offline. */ }
      if (!controller.signal.aborted) {
        refresh = true;
        setFailed(true);
      }
    }
    async function update() {
      if (controller.signal.aborted || !visible() || !el) return;
      if (saving) { later(); return; }
      saving = true;
      try {
        if (refresh || !marker) {
          refresh = false;
          const latest = await request();
          if (!latest || controller.signal.aborted || refresh || !visible()) return;
          marker = latest;
          resetBoundary();
        }
        if (!marker || controller.signal.aborted || !visible()) return;
        const rows = entries();
        if (firstNew && !el.contains(firstNew)) { firstNew = undefined; setTarget(undefined); }
        const previous = marker.value ? rows.findIndex(row => row.dataset.entryId === marker?.value) : -1;
        // A different branch or an older page is not evidence of progress.
        if (marker.value && previous < 0) return;
        const bounds = el.getBoundingClientRect();
        const next = rows[previous + 1];
        const showBoundary = initial || el.scrollHeight - el.scrollTop - el.clientHeight > 48;
        initial = false;
        if (showBoundary && previous >= 0 && next && !firstNew) {
          firstNew = next;
          next.setAttribute("data-new-messages", "New messages");
          if (next.getBoundingClientRect().top < bounds.top - 48) {
            setTarget(next);
            return;
          }
        }
        if (firstNew && firstNew.getBoundingClientRect().top >= bounds.top - 48) setTarget(undefined);
        const last = rows.findLastIndex(row => {
          const rect = row.getBoundingClientRect();
          return rect.height > 0 && rect.bottom <= bounds.bottom + 2 && rect.bottom > bounds.top;
        });
        const value = rows[last]?.dataset.entryId;
        if (!value || last <= previous) return;
        const saved = await request({ base: marker.revision, value });
        if (!saved || controller.signal.aborted) return;
        marker = saved;
        if (saved.conflict) {
          resetBoundary();
          later();
        }
      } finally { saving = false; }
    }
    function later() {
      clearTimeout(timer);
      timer = window.setTimeout(update, 1200);
    }
    // A switcher can cover the active workspace without hiding the document.
    const workspace = el.closest(".hub-workspace");
    const observer = new MutationObserver(resume);
    if (workspace) observer.observe(workspace, { attributes: true, attributeFilter: ["inert"] });
    schedule.current = later;
    const options = { signal: controller.signal, passive: true };
    el.addEventListener("scroll", later, options);
    document.addEventListener("visibilitychange", resume, options);
    window.addEventListener("online", resume, options);
    later();
    return () => {
      observer.disconnect();
      controller.abort();
      clearTimeout(timer);
      firstNew?.removeAttribute("data-new-messages");
      schedule.current = undefined;
    };
  }, [scope, conversation, viewport]);
  useEffect(() => { schedule.current?.(); }, [tail]);
  if (failed) return <button type="button" className="reading-resume" onClick={() => schedule.current?.()}>
    Reading position not synced · Retry
  </button>;
  return target ? <button type="button" className="reading-resume" onClick={() => {
    const el = viewport.current;
    if (el?.contains(target)) el.scrollTop += target.getBoundingClientRect().top - el.getBoundingClientRect().top;
    setTarget(undefined);
  }}>↑ New messages</button> : null;
}
