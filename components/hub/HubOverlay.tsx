"use client";

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useDialogEscape } from "@/components/agents/use-dialog-escape";

/** How much of the window the on-screen keyboard takes, for app/globals.css. It only changes the visual viewport. */
function useCoveredByKeyboard() {
  const [covered, setCovered] = useState({ top: 0, bottom: 0 });
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const measure = () => {
      const { height, offsetTop, scale } = viewport;
      // When zoomed in, the visual viewport is a detail of the window.
      const isZoomed = scale > 1.01;
      const top = isZoomed ? 0 : Math.max(0, offsetTop);
      const bottom = isZoomed ? 0 : Math.max(0, window.innerHeight - offsetTop - height);
      setCovered((current) => current.top === top && current.bottom === bottom ? current : { top, bottom });
    };
    measure();
    viewport.addEventListener("resize", measure);
    viewport.addEventListener("scroll", measure);
    return () => {
      viewport.removeEventListener("resize", measure);
      viewport.removeEventListener("scroll", measure);
    };
  }, []);
  return { "--covered-top": `${covered.top}px`, "--covered-bottom": `${covered.bottom}px` } as CSSProperties;
}

/** Something modal in the hub's shell: a dialog, or with `sheet` a panel at the bottom of the screen. Escape and a click outside close it. */
export function HubOverlay({ label, sheet = false, onClose, children }: { label: string; sheet?: boolean; onClose: () => void; children: ReactNode }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  /** Had the focus before. */
  const [opener] = useState(() => document.activeElement);
  const startedOutside = useRef(false);
  const covered = useCoveredByKeyboard();
  useDialogEscape(onClose, false);

  useLayoutEffect(() => {
    const root = rootRef.current!;
    if (!root.contains(document.activeElement)) (root.querySelector<HTMLElement>('[aria-current="page"]') ?? sectionRef.current!).focus();
    const keepFocus = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const items = [...root.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled)")];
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
        if (!root.isConnected && document.activeElement === document.body && opener instanceof HTMLElement && opener.tagName !== "IFRAME") opener.focus();
      });
    };
  }, [opener]);

  // On the click, not when it begins: on a touch screen the rest of it would go to what is underneath.
  return <div ref={rootRef} role="dialog" aria-modal="true" aria-label={label} className={`hub-overlay${sheet ? " is-sheet" : ""}`} style={covered}
    onMouseDown={(event) => { startedOutside.current = event.target === event.currentTarget; }}
    onClick={(event) => { if (startedOutside.current && event.target === event.currentTarget) onClose(); }}>
    <section ref={sectionRef} tabIndex={-1}>{children}</section>
  </div>;
}
