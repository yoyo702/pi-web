"use client";

import { favoriteGroupsFor } from "@/hooks/useFavoriteGroups";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { Check, Folder, FolderInput, Pencil, X } from "lucide-react";
import { useFavoriteGroupNames, type FavoriteTarget } from "@/hooks/useFavoriteGroups";
import { FAVORITE_GROUP_MAX } from "@/lib/favorite-groups";

const MENU_WIDTH = 220;

/**
 * Puts a starred conversation, project or file in a group: a menu of the
 * groups in use (shared by every kind of favorite), "No group", and a field
 * for a new one.
 */
export function FavoriteGroupButton({ target, name, group, size = 12, style }: { target: FavoriteTarget; name: string; group?: string; size?: number; style?: CSSProperties }) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setAnchor(null), []);
  return <>
    <button ref={buttonRef} type="button" aria-label={`Move ${name} to a group`} aria-haspopup="menu" aria-expanded={anchor !== null} title={group ? `Group: ${group}` : "Move to a group"}
      onClick={(event) => { event.stopPropagation(); setAnchor(anchor ? null : event.currentTarget.getBoundingClientRect()); }}
      style={{ flexShrink: 0, display: "grid", placeItems: "center", width: 28, height: 28, padding: 0, border: 0, borderRadius: 5, background: "transparent", cursor: "pointer", ...style, color: group ? "var(--accent)" : "var(--text-dim)" }}>
      <FolderInput size={size} aria-hidden="true" />
    </button>
    {anchor && <FavoriteGroupMenu target={target} name={name} group={group} anchor={anchor} trigger={buttonRef} onClose={close} />}
  </>;
}

function FavoriteGroupMenu({ target, name, group, anchor, trigger, onClose }: { target: FavoriteTarget; name: string; group?: string; anchor: DOMRect; trigger: React.RefObject<HTMLButtonElement | null>; onClose: () => void }) {
  const scope = useWorkspaceScope();
  const { setFavoriteGroup } = favoriteGroupsFor(scope);

  const groups = useFavoriteGroupNames();
  const [draft, setDraft] = useState("");
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    menuRef.current?.querySelector<HTMLElement>("[aria-checked='true']")?.focus();
  }, []);

  useEffect(() => {
    // The button toggles the menu itself.
    const onPointerDown = (event: PointerEvent) => { if (!menuRef.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) onClose(); };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [onClose, trigger]);

  const choose = (next: string | null) => {
    onClose();
    trigger.current?.focus();
    if ((next ?? undefined) !== group) void setFavoriteGroup(target, next);
  };
  const item = (label: string, value: string | null) => <button key={label} type="button" role="menuitemradio" aria-checked={(value ?? undefined) === group} onClick={() => choose(value)} style={menuItemStyle}>
    <span style={{ width: 13, display: "grid", placeItems: "center" }}>{(value ?? undefined) === group && <Check size={12} aria-hidden="true" />}</span>
    {value === null ? <span style={{ color: "var(--text-dim)" }}>{label}</span> : <><Folder size={12} aria-hidden="true" style={{ flexShrink: 0, color: "var(--text-dim)" }} /><span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span></>}
  </button>;

  const left = Math.max(8, Math.min(anchor.right - MENU_WIDTH, window.innerWidth - MENU_WIDTH - 8));
  const height = Math.min(groups.length, 8) * 30 + 110;
  const top = anchor.bottom + height + 8 > window.innerHeight ? Math.max(8, anchor.top - height - 4) : anchor.bottom + 4;
  return createPortal(<div ref={menuRef} data-favorite-group-menu role="menu" aria-label={`Group for ${name}`} onClick={(event) => event.stopPropagation()}
    onKeyDown={(event) => {
      // React events bubble out of portals to the list around the trigger; keep them in the menu.
      event.stopPropagation();
      if (event.key === "Escape") { event.preventDefault(); onClose(); }
      else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && event.target instanceof HTMLButtonElement) {
        event.preventDefault();
        const items = [...(menuRef.current?.querySelectorAll<HTMLElement>("[role='menuitemradio']") ?? [])];
        const index = items.indexOf(event.target);
        items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
      }
    }}
    style={{ position: "fixed", zIndex: 1500, left, top, width: MENU_WIDTH, display: "grid", gap: 1, padding: 5, border: "1px solid var(--border)", borderRadius: 8, background: "var(--bg-panel)", boxShadow: "0 14px 38px rgba(0,0,0,.32)", color: "var(--text)", font: "12px/1.2 inherit" }}>
    <div style={{ maxHeight: 240, overflowY: "auto", display: "grid", gap: 1 }}>
      {item("No group", null)}
      {groups.map((name) => item(name, name))}
    </div>
    <div style={{ height: 1, margin: "3px 4px", background: "var(--border)" }} />
    <form onSubmit={(event) => { event.preventDefault(); if (draft.trim()) choose(draft); }} style={{ display: "flex", gap: 4 }}>
      <input value={draft} onChange={(event) => setDraft(event.target.value)} aria-label="New group name" placeholder="New group…" maxLength={FAVORITE_GROUP_MAX}
        autoFocus={groups.length === 0 && !group}
        style={{ minWidth: 0, flex: 1, height: 28, padding: "0 8px", border: "1px solid var(--border)", borderRadius: 5, outline: "none", background: "var(--bg)", color: "var(--text)", font: "12px/1 inherit" }} />
      <button type="submit" disabled={!draft.trim()} style={{ height: 28, padding: "0 9px", border: 0, borderRadius: 5, background: "var(--accent)", color: "white", cursor: draft.trim() ? "pointer" : "default", opacity: draft.trim() ? 1 : .55, font: "600 11px/1 inherit" }}>Add</button>
    </form>
  </div>, document.body);
}

/** A group's heading in a favorites list, with rename and ungroup (its items stay starred). */
export function FavoriteGroupHeading({ group, count, style }: { group: string; count: number; style?: CSSProperties }) {
  const scope = useWorkspaceScope();
  const { renameFavoriteGroup } = favoriteGroupsFor(scope);

  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(group);
  if (renaming) {
    return <form role="group" aria-label={`Rename group ${group}`} onSubmit={(event) => { event.preventDefault(); setRenaming(false); if (draft.trim() && draft.trim() !== group) void renameFavoriteGroup(group, draft); }} style={{ display: "flex", alignItems: "center", gap: 4, ...style }}>
      <Folder size={11} aria-hidden="true" style={{ flexShrink: 0, color: "var(--text-dim)" }} />
      <input autoFocus value={draft} onChange={(event) => setDraft(event.target.value)} onBlur={() => setRenaming(false)} onKeyDown={(event) => {
          // Keep keys away from list keyboard handlers (project search opens the active row on Enter).
          event.stopPropagation();
          if (event.key === "Escape") { event.preventDefault(); setRenaming(false); }
        }} aria-label="Group name" maxLength={FAVORITE_GROUP_MAX}
        style={{ minWidth: 0, flex: 1, height: 22, padding: "0 6px", border: "1px solid var(--border)", borderRadius: 4, outline: "none", background: "var(--bg)", color: "var(--text)", font: "11px/1 inherit" }} />
    </form>;
  }
  return <div style={{ display: "flex", alignItems: "center", gap: 4, color: "var(--text-dim)", fontSize: 10, ...style }}>
    <Folder size={10} aria-hidden="true" style={{ flexShrink: 0 }} />
    <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: 600 }}>{group}</span>
    <span>{count}</span>
    <span style={{ marginLeft: "auto", display: "flex" }}>
      <button type="button" aria-label={`Rename group ${group}`} title="Rename group" onClick={() => { setDraft(group); setRenaming(true); }} style={headingButtonStyle}><Pencil size={10} aria-hidden="true" /></button>
      <button type="button" aria-label={`Ungroup ${group}`} title="Ungroup (its items stay starred)" onClick={() => void renameFavoriteGroup(group, null)} style={headingButtonStyle}><X size={11} aria-hidden="true" /></button>
    </span>
  </div>;
}

const menuItemStyle: CSSProperties = { minHeight: 28, display: "flex", alignItems: "center", gap: 6, padding: "0 7px", border: 0, borderRadius: 5, background: "transparent", color: "var(--text)", cursor: "pointer", textAlign: "left", font: "12px/1.2 inherit" };
const headingButtonStyle: CSSProperties = { width: 20, height: 20, display: "grid", placeItems: "center", padding: 0, border: 0, borderRadius: 4, background: "transparent", color: "var(--text-dim)", cursor: "pointer" };
