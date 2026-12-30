"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";

/** The "…" of a row in a list, with its menu. */
export function ActionMenu({ label, title = "Session actions", children }: { label: string; title?: string; children: ReactNode }) {
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<DOMRect | null>(null);
  const keyboardOpen = useRef(false);
  const closeMenu = useCallback(() => {
    setPosition(null);
    triggerRef.current?.blur();
  }, []);

  useLayoutEffect(() => {
    if (!position || !menuRef.current || !anchorRef.current) return;
    const menuRect = menuRef.current.getBoundingClientRect();
    const anchor = anchorRef.current;
    const gutter = 8;
    const gap = 5;
    const left = Math.max(gutter, Math.min(window.innerWidth - menuRect.width - gutter, anchor.right - menuRect.width));
    const fitsBelow = anchor.bottom + gap + menuRect.height <= window.innerHeight - gutter;
    const top = fitsBelow
      ? anchor.bottom + gap
      : Math.max(gutter, anchor.top - menuRect.height - gap);
    if (Math.abs(position.top - top) > 0.5 || Math.abs(position.left - left) > 0.5) setPosition({ top, left });
    else if (keyboardOpen.current) {
      keyboardOpen.current = false;
      menuRef.current.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
    }
  }, [position]);

  useEffect(() => {
    if (!position) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!triggerRef.current?.contains(target) && !menuRef.current?.contains(target)) closeMenu();
    };
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") closeMenu(); };
    // Only when its row moves: a chat beside the list scrolls by itself while it is written.
    const onScroll = (event: Event) => { if (event.target instanceof Node && event.target.contains(triggerRef.current)) closeMenu(); };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", closeMenu);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", closeMenu);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [closeMenu, position]);

  const toggle = () => {
    if (position) { closeMenu(); return; }
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    anchorRef.current = rect;
    const width = 172;
    setPosition({ top: rect.bottom + 5, left: Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width)) });
  };

  return <>
    <button ref={triggerRef} className="agent-action-trigger" type="button" aria-label={label} aria-haspopup="menu" aria-expanded={Boolean(position)} title={title} onClick={event => { keyboardOpen.current = event.detail === 0; toggle(); }} style={{ ...menuTriggerStyle, ...(position ? menuTriggerOpenStyle : {}) }}>
      <svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="3" cy="8" r="1.25" /><circle cx="8" cy="8" r="1.25" /><circle cx="13" cy="8" r="1.25" /></svg>
    </button>
    {position && createPortal(<div ref={menuRef} className="agent-action-menu" role="menu" aria-label={label} style={{ ...menuStyle, top: position.top, left: position.left }} onClick={closeMenu}>{children}</div>, document.body)}
  </>;
}

export const MenuDivider = () => <span role="separator" style={{ display: "block", height: 1, margin: "4px 5px", background: "var(--border)" }} />;

export function MenuButton({ children, danger, disabled, title, hint, onClick }: { children: ReactNode; danger?: boolean; disabled?: boolean; title?: string; hint?: string; onClick: () => void }) {
  const hintId = useId();
  return <button className="agent-action-menu-item" role="menuitem" type="button" disabled={disabled} title={title}
    aria-label={hint && typeof children === "string" ? children : undefined} aria-describedby={hint ? hintId : undefined}
    data-hint={hint}
    onClick={onClick} style={{ ...menuButtonStyle, color: danger ? "#f87171" : "var(--text)", ...(disabled && { opacity: .5, cursor: "default" }) }}>
    {children}
    {hint && <span id={hintId} className="agent-action-hint">{hint}</span>}
  </button>;
}

const menuTriggerStyle: CSSProperties = { display: "grid", width: 28, height: 30, marginRight: 1, padding: 0, placeItems: "center", alignSelf: "center", flex: "0 0 auto", border: "1px solid transparent", borderRadius: 6, background: "transparent", color: "var(--text-dim)", cursor: "pointer" };
const menuTriggerOpenStyle: CSSProperties = { color: "var(--text)" };
const menuStyle: CSSProperties = { position: "fixed", zIndex: 1100, width: 184, maxHeight: "calc(100vh - 16px)", overflowY: "auto", boxSizing: "border-box", padding: 6, border: "1px solid var(--border)", borderRadius: 9, background: "var(--bg-panel)", boxShadow: "0 16px 42px rgb(0 0 0 / 38%), 0 2px 8px rgb(0 0 0 / 18%)" };
const menuButtonStyle: CSSProperties = { display: "flex", alignItems: "center", width: "100%", minHeight: 31, padding: "7px 10px", border: 0, borderRadius: 6, background: "transparent", cursor: "pointer", textAlign: "left", font: "12px/1.35 inherit", whiteSpace: "nowrap" };
