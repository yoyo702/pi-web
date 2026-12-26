"use client";

import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useWorkspaceActions } from "@/components/workspace/WorkspaceActions";
import { chatDockItems, dockMenuLeft, nextDockIndex, type ChatDockContext, type ChatDockEngine, type ChatDockItem } from "@/lib/chat-dock";
import { CHAT_DOCK_ITEMS } from "@/lib/chat-dock-items";
import styles from "./dock/ChatDock.module.css";

interface Props {
  engine: ChatDockEngine;
  cwd: string;
  sessionId: string | null;
  isMobile: boolean;
  /** Defaults to the registry in lib/chat-dock-items.ts. */
  items?: readonly ChatDockItem[];
}

const EDGE = 8;
const GAP = 6;
const enabledEntries = (menu: HTMLElement | null) => [...(menu?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];

/**
 * The slim icon row directly above a chat composer. One icon per feature module (lib/chat-dock-items.ts);
 * each opens that module's popover menu above it. One popover at a time.
 */
export function ChatDock({ engine, cwd, sessionId, isMobile, items = CHAT_DOCK_ITEMS }: Props) {
  const actions = useWorkspaceActions();
  const list = useMemo(() => chatDockItems(items, engine), [items, engine]);
  const [note, setNote] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [tip, setTip] = useState<string | null>(null);
  const [rovingId, setRovingId] = useState<string | null>(null);
  const menuId = useId();
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  useEffect(() => { setNote(null); setOpenId(null); }, [cwd, sessionId]);
  const ctx = useMemo<ChatDockContext>(() => ({ cwd, sessionId, engine, isMobile, actions, notify: setNote }), [cwd, sessionId, engine, isMobile, actions]);

  const openRef = useRef<string | null>(null);
  openRef.current = openId;
  const close = useCallback((refocus: boolean) => {
    const current = openRef.current;
    setOpenId(null);
    if (current && refocus) buttons.current.get(current)?.focus();
  }, []);

  if (!list.length) return null;
  const roving = list.some((item) => item.id === rovingId) ? rovingId : list[0].id;
  const moveFocus = (from: number, key: string) => {
    const target = list[nextDockIndex(from, key, list.length)];
    if (!target) return;
    setRovingId(target.id);
    buttons.current.get(target.id)?.focus();
  };
  const open = openId ? list.find((item) => item.id === openId) ?? null : null;

  return <div className={styles.root} data-testid="chat-dock" data-engine={engine} data-chat-dock-bounds="">
    <div className={styles.row} role="toolbar" aria-label="Chat tools" aria-orientation="horizontal">
      {list.map((item, index) => <Fragment key={item.id}>
        {index > 0 && item.group !== list[index - 1].group && <span className={styles.separator} aria-hidden="true" />}
        <DockIcon item={item} ctx={ctx} open={openId === item.id} menuId={menuId} tabbable={roving === item.id}
          onFocusIcon={() => setRovingId(item.id)} onNavigate={(key) => moveFocus(index, key)}
          register={(element) => { if (element) buttons.current.set(item.id, element); else buttons.current.delete(item.id); }}
          onToggle={() => setOpenId((current) => (current === item.id ? null : item.id))}
          onOpen={() => setOpenId(item.id)} onTip={(show) => setTip((current) => (show ? item.id : current === item.id ? null : current))} />
      </Fragment>)}
    </div>
    {note && <div className={styles.note} role="alert" data-testid="chat-dock-note">
      <span>{note}</span>
      <button type="button" className={styles.dismiss} aria-label="Dismiss notice" title="Close" onClick={() => setNote(null)}><X size={12} aria-hidden="true" /></button>
    </div>}
    {open && <DockPopover key={open.id} id={menuId} item={open} ctx={ctx} anchor={buttons.current.get(open.id) ?? null} close={close} />}
    {tip && tip !== openId && <DockTooltip label={list.find((item) => item.id === tip)?.label ?? ""} anchor={buttons.current.get(tip) ?? null} />}
  </div>;
}

function DockIcon({ item, ctx, open, menuId, tabbable, onFocusIcon, onNavigate, register, onToggle, onOpen, onTip }: {
  item: ChatDockItem; ctx: ChatDockContext; open: boolean; menuId: string; tabbable: boolean;
  onFocusIcon(): void; onNavigate(key: string): void;
  register(element: HTMLButtonElement | null): void; onToggle(): void; onOpen(): void; onTip(show: boolean): void;
}) {
  // A module's badge hook; the item list is fixed per mount, so the hook order never changes.
  const badge = item.useBadge?.(ctx) ?? null;
  const badgeId = useId();
  const count = badge && badge > 0 ? badge : 0;
  return <button type="button" ref={register} className={styles.icon} data-testid={item.testId ?? `chat-dock-${item.id}`} data-dock-item={item.id}
    aria-label={item.label} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined} tabIndex={tabbable ? 0 : -1} aria-describedby={count ? badgeId : undefined}
    onClick={onToggle}
    onKeyDown={(event) => {
      if (event.key === "ArrowUp" || event.key === "ArrowDown") { event.preventDefault(); onOpen(); }
      else if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) { event.preventDefault(); onNavigate(event.key); }
    }}
    onPointerEnter={event => { if (event.pointerType === "mouse") onTip(true); }} onPointerLeave={() => onTip(false)} onFocus={() => { onFocusIcon(); onTip(true); }} onBlur={() => onTip(false)}>
    {item.icon}
    {count > 0 && <span className={styles.badge} aria-hidden="true">{count > 99 ? "99+" : count}</span>}
    {count > 0 && <span id={badgeId} hidden>{`${count} items need your attention`}</span>}
  </button>;
}

/** Places `element` above `anchor`, centred on it and clamped to the viewport. */
function usePlaceAbove(ref: RefObject<HTMLElement | null>, anchor: HTMLElement | null) {
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || !anchor) return;
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      // Left-aligned to the icon, kept inside the chat column (the sidebar and rail sit beside it) and the viewport.
      const column = (anchor.closest(".pi-mobile-actions") ?? anchor.closest("[data-chat-dock-bounds]"))?.getBoundingClientRect();
      const bounds = {
        left: Math.max(EDGE, column?.left ?? 0),
        right: Math.min(document.documentElement.clientWidth - EDGE, column?.right ?? Infinity),
      };
      element.style.setProperty("--dock-available-width", `${bounds.right - bounds.left}px`);
      element.style.left = `${dockMenuLeft(rect, element.offsetWidth, bounds)}px`;
      element.style.bottom = `${window.innerHeight - rect.top + GAP}px`;
      element.style.maxHeight = `${Math.max(120, rect.top - GAP - EDGE)}px`;
    };
    place();
    // The menu can change size after opening (header, disabled reason); old Safari has no ResizeObserver.
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(place) : null;
    observer?.observe(element);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => { observer?.disconnect(); window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
  }, [ref, anchor]);
}

function DockTooltip({ label, anchor }: { label: string; anchor: HTMLElement | null }) {
  const ref = useRef<HTMLDivElement>(null);
  usePlaceAbove(ref, anchor);
  if (!anchor) return null;
  return createPortal(<div ref={ref} className={styles.tooltip} role="tooltip" data-testid="chat-dock-tooltip">{label}</div>, document.body);
}

function DockPopover({ id, item, ctx, anchor, close }: { id: string; item: ChatDockItem; ctx: ChatDockContext; anchor: HTMLElement | null; close(refocus: boolean): void }) {
  const ref = useRef<HTMLDivElement>(null);
  usePlaceAbove(ref, anchor);
  const closeAndFocus = useCallback(() => close(true), [close]);
  useEffect(() => {
    enabledEntries(ref.current)[0]?.focus();
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!ref.current?.contains(target) && !anchor?.contains(target)) close(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [anchor, close]);
  if (!anchor) return null;
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const entries = enabledEntries(ref.current);
    const index = entries.indexOf(document.activeElement as HTMLElement);
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeAndFocus(); }
    else if (event.key === "Tab") { event.preventDefault(); close(true); }
    else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) && entries.length) {
      event.preventDefault();
      const next = event.key === "Home" ? 0 : event.key === "End" ? entries.length - 1
        : (index + (event.key === "ArrowDown" ? 1 : -1) + entries.length) % entries.length;
      entries[next].focus();
    }
  };
  return createPortal(<div ref={ref} id={id} className={styles.menu} role="menu" aria-label={item.label} data-testid={item.testId ? `${item.testId}-menu` : `chat-dock-menu-${item.id}`}
    onKeyDown={onKeyDown}
    onBlur={(event) => { const next = event.relatedTarget as Node | null; if (next && !ref.current?.contains(next) && !anchor.contains(next)) close(false); }}>
    <item.Menu ctx={ctx} close={closeAndFocus} />
  </div>, document.body);
}
