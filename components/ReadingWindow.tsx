import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

// Keep stable scroll, outline and reading-position targets even when the Markdown is unmounted.
const listeners = new WeakMap<Element, (visible: boolean) => void>();
const windows = new WeakMap<Element, IntersectionObserver>();
export function ReadingWindow({ children, enabled }: { children: ReactNode; enabled: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const height = useRef(126);
  const [near, setNear] = useState(!enabled);
  useLayoutEffect(() => {
    const el = host.current;
    if (!el || !enabled) return;
    if (!window.IntersectionObserver) {
      setNear(true);
      return;
    }
    const root = el.closest("[data-reading-viewport]") ?? document.documentElement;
    const observer =
      windows.get(root) ??
      new IntersectionObserver(
        (entries) => {
          for (const entry of entries) listeners.get(entry.target)?.(entry.isIntersecting);
        },
        { root, rootMargin: "1000px 0px" },
      );
    windows.set(root, observer);
    listeners.set(el, (visible) => {
      if (
        !visible &&
        (el.contains(document.activeElement) ||
          el.querySelector("textarea, [aria-expanded=true], details[open]") ||
          window.getSelection()?.containsNode(el, true))
      )
        return;
      if (!visible && el.firstChild && el.offsetHeight) height.current = el.offsetHeight;

      setNear(visible);
    });
    observer.observe(el);
    return () => {
      observer?.unobserve(el);
      listeners.delete(el);
    };
  }, [enabled]);
  return (
    <div ref={host} style={{ display: "flow-root", minHeight: enabled && !near ? height.current : undefined }}>
      {(!enabled || near) && children}
    </div>
  );
}
