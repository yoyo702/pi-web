"use client";

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useDialogEscape } from "@/components/agents/use-dialog-escape";

/** Something modal in the hub's shell: the switcher becomes a bottom sheet on phones. Escape and a click outside close it. */
export function HubOverlay({ label, switcher = false, onClose, children }: { label: string; switcher?: boolean; onClose: () => void; children: ReactNode }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  /** Had the focus before. */
  const [opener] = useState(() => document.activeElement);
  const startedOutside = useRef(false);
  useDialogEscape(onClose, false);

  useLayoutEffect(() => {
    const root = rootRef.current!;
    if (!root.contains(document.activeElement)) (root.querySelector<HTMLElement>('[aria-current="page"]') ?? sectionRef.current!).focus();
    const keepFocus = (event: KeyboardEvent) => {
      // A question above it keeps its own focus.
      if (event.key !== "Tab" || document.activeElement?.closest("dialog[open]")) return;
      const items = [...root.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled), select:not(:disabled)")];
      const [first, last] = [items[0], items.at(-1)];
      if (items.includes(document.activeElement as HTMLElement) && document.activeElement !== (event.shiftKey ? first : last)) return;
      event.preventDefault();
      (event.shiftKey ? last : first)?.focus();
    };
    document.addEventListener("keydown", keepFocus);
    return () => {
      document.removeEventListener("keydown", keepFocus);
      // Once it is really gone, and unless the focus went somewhere else. A machine's page gets it from the shell.
      queueMicrotask(() => {
        if (root.isConnected || document.activeElement !== document.body) return;
        // The button of a panel that is gone too, or the page of a machine that is offline: then its card's button.
        const candidates = [...(opener instanceof HTMLElement && opener.tagName === "BUTTON" ? [opener] : []), ...document.querySelectorAll<HTMLElement>("[data-hub-switch]")];
        candidates.find((candidate) => candidate.offsetParent)?.focus();
      });
    };
  }, [opener]);

  // On the click, not when it begins: on a touch screen the rest of it would go to what is underneath.
  return <div ref={rootRef} role="dialog" aria-modal="true" aria-label={label} className={`hub-overlay${switcher ? " is-switcher" : ""}`}
    onMouseDown={(event) => { startedOutside.current = event.target === event.currentTarget; }}
    onClick={(event) => { if (startedOutside.current && event.target === event.currentTarget) onClose(); }}>
    <section ref={sectionRef} tabIndex={-1}>{children}</section>
  </div>;
}
