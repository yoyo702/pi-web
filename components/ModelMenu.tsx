"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Check } from "lucide-react";
import { SearchField } from "./chat-list/ChatListTools";

export interface ModelEntry { key: string; label: string; detail?: string; group?: string }

const GAP = 6, EDGE = 8, SEARCH_FROM = 8;

const CHOICES = '[role="option"], button:not(:disabled)';
/** Opens beside its button, above it where there is no room below, and closes on Escape or a press elsewhere. ↑ and ↓ go through what is in it. */
export function Popover({ anchor, label, className = "", align = "start", onClose, children }: { anchor: RefObject<HTMLElement | null>; label: string; className?: string; align?: "start" | "end"; onClose(): void; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null), close = useRef(onClose);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  useEffect(() => { close.current = onClose; });
  useEffect(() => {
    const outside = (event: PointerEvent) => { if (!panel.current?.contains(event.target as Node) && !anchor.current?.contains(event.target as Node)) close.current(); };
    const keys = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.stopPropagation(); close.current(); anchor.current?.focus(); return; }
      const inside = panel.current, down = event.key === "ArrowDown", field = event.target instanceof HTMLInputElement;
      if (!inside?.contains(event.target as Node) || !(down || event.key === "ArrowUp" || (!field && (event.key === "Home" || event.key === "End")))) return;
      const choices = [...inside.querySelectorAll<HTMLElement>(CHOICES)], at = choices.indexOf(document.activeElement as HTMLElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? choices.length - 1 : down ? (at + 1) % choices.length : (at <= 0 ? choices.length : at) - 1;
      event.preventDefault();
      choices[next]?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", keys, true);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", keys, true); };
  }, [anchor]);
  useLayoutEffect(() => {
    const put = () => {
      const from = anchor.current?.getBoundingClientRect(), size = panel.current?.getBoundingClientRect(), view = window.visualViewport;
      if (!from || !size) return;
      const height = view?.height ?? window.innerHeight, fits = from.bottom + GAP + size.height <= height - EDGE;
      const next = { left: Math.max(EDGE, Math.min(align === "end" ? from.right - size.width : from.left, window.innerWidth - size.width - EDGE)), top: fits ? from.bottom + GAP : Math.max(EDGE, from.top - size.height - GAP) };
      setPlace((current) => current?.left === next.left && current.top === next.top ? current : next);
    };
    put();
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(put);
    if (panel.current) sizes?.observe(panel.current);
    window.addEventListener("resize", put); window.addEventListener("scroll", put, true);
    return () => { sizes?.disconnect(); window.removeEventListener("resize", put); window.removeEventListener("scroll", put, true); };
  }, [align, anchor]);
  // It lies at the end of the page, where Tab would not find it from its button.
  const placed = place !== null;
  useLayoutEffect(() => {
    const inside = panel.current, from = anchor.current;
    if (!placed || !inside) return;
    if (!inside.contains(document.activeElement)) (inside.querySelector<HTMLElement>('[aria-selected="true"]') ?? inside.querySelector<HTMLElement>(CHOICES))?.focus({ preventScroll: true });
    return () => { if (inside.contains(document.activeElement)) from?.focus({ preventScroll: true }); };
  }, [anchor, placed]);
  return createPortal(<div ref={panel} className={`popover ${className}`} role="dialog" data-owns-escape aria-label={label} style={place ?? { visibility: "hidden" }}>{children}</div>, document.body);
}

/** The models one can choose, the same list wherever a model is chosen, and for the other choices of a message box. `none` is what happens without a choice. */
export function ModelList({ label, models, value, none, note, custom, search = true, autoFocus, onPick }: {
  label: string;
  models: ModelEntry[];
  /** The key of the chosen one; "" for none, null while it is of another list. */
  value: string | null;
  none?: string;
  note?: string;
  /** Takes a model that is not listed: what was typed before, and which text is one. */
  custom?: { value: string; pattern: string; placeholder: string };
  /** Once there are many. */
  search?: boolean;
  /** Not on phones, where the keyboard would cover the list. */
  autoFocus?: boolean;
  onPick(key: string): void;
}) {
  const [query, setQuery] = useState(""), needle = query.trim().toLowerCase();
  const shown = models.filter((item) => !needle || `${item.label} ${item.detail ?? ""} ${item.group ?? ""} ${item.key}`.toLowerCase().includes(needle));
  const grouped = new Set(models.map((item) => item.group)).size > 1;
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => { list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" }); }, []);
  const option = (key: string, text: string, detail?: string) => <button key={key} type="button" role="option" aria-selected={value === key} aria-label={text} onClick={() => onPick(key)}><span><strong>{text}</strong>{detail && <small>{detail}</small>}</span>{value === key && <Check size={14} aria-hidden="true" />}</button>;
  return <div className="model-list">
    {search && models.length >= SEARCH_FROM && <SearchField autoFocus={autoFocus} label={`Search ${label}`} placeholder={`Search ${label}`} value={query} onChange={setQuery} />}
    <div ref={list} role="listbox" aria-label={label}>
      {none && !needle && option("", none)}
      {shown.map((item, index) => [grouped && item.group && item.group !== shown[index - 1]?.group && <h4 key={`group:${item.group}:${index}`}>{item.group}</h4>, option(item.key, item.label, item.detail)])}
      {needle && !shown.length && <p>No matching model</p>}
      {note && <p role="note">{note}</p>}
    </div>
    {/* In the page it lies in the form of a message box, which would send. */}
    {custom && <form onSubmit={(event) => { event.preventDefault(); event.stopPropagation(); const typed = String(new FormData(event.currentTarget).get("model") ?? "").trim(); if (typed) onPick(typed); }}>
      <input name="model" aria-label="Model ID" placeholder={custom.placeholder} defaultValue={custom.value} pattern={custom.pattern} maxLength={120} autoComplete="off" spellCheck={false} /><button type="submit">Use</button>
    </form>}
  </div>;
}
