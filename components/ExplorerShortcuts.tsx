"use client";

import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { workspaceService } from "@/lib/workspace-scope";
import { useState } from "react";
import { ChevronRight, Star } from "lucide-react";
import { getFileIcon } from "./FileIcons";
import { FAVORITE_COLOR } from "./FavoriteButton";
import { FavoriteGroupButton, FavoriteGroupHeading } from "./FavoriteGroups";
import { useWorkspaceActions } from "./workspace/WorkspaceActions";
import { useFavoriteFiles } from "@/hooks/useFavoriteFiles";
import { useRecentFiles } from "@/hooks/useRecentFiles";
import { groupFavorites } from "@/lib/favorite-groups";
import { getFileName, getRelativeFilePath } from "@/lib/file-paths";

const RECENT_SHOWN = 6;
const COLLAPSED_STORAGE_KEY = "pi-web:explorer-shortcuts-collapsed:v1";

type Section = "starred" | "recent";

/**
 * Starred and recently opened files of the Explorer's folder, above its tree.
 * Stars live in the server's archive (every device); recent files in this browser.
 */
export function ExplorerShortcuts({ cwd, onOpenFile }: { cwd: string; onOpenFile: (filePath: string, fileName: string) => void }) {
  const scope = useWorkspaceScope();
  const { loadCollapsed } = explorerShortcutsFor(scope);
  const { workspaceStorage } = scope;

  const actions = useWorkspaceActions();
  const inFolder = (path: string) => path.startsWith(`${cwd}/`);
  const starred = useFavoriteFiles().filter((file) => inFolder(file.path));
  const starredPaths = new Set(starred.map((file) => file.path));
  const recent = useRecentFiles().filter((file) => inFolder(file.path) && !starredPaths.has(file.path)).slice(0, RECENT_SHOWN);
  const [collapsed, setCollapsed] = useState(loadCollapsed);

  const toggleSection = (section: Section) => setCollapsed((current) => {
    const next = { ...current, [section]: !current[section] };
    try { workspaceStorage.setItem(COLLAPSED_STORAGE_KEY, JSON.stringify(next)); } catch { /* storage may be unavailable */ }
    return next;
  });

  if (starred.length === 0 && recent.length === 0) return null;

  const row = (path: string, isStarred: boolean, group?: string) => {
    const name = getFileName(path);
    const folder = getRelativeFilePath(path, cwd).slice(0, -name.length).replace(/\/$/, "");
    return <li key={path} style={{ display: "flex", alignItems: "center", minWidth: 0 }}>
      <button type="button" onClick={() => onOpenFile(path, name)} title={getRelativeFilePath(path, cwd)} style={rowStyle}>
        {getFileIcon(name, 14)}
        <span style={{ flexShrink: 0, maxWidth: "70%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{name}</span>
        {folder && <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text-dim)", fontSize: 10 }}>{folder}</span>}
      </button>
      {isStarred && <FavoriteGroupButton target={{ type: "file", path }} name={name} group={group} size={11} style={{ width: 22, height: 22, borderRadius: 4 }} />}
      {isStarred && <button type="button" onClick={() => actions.toggleFavoriteFile(path)} aria-label={`Remove ${name} from favorites`} title="Remove from favorites" style={{ ...iconButtonStyle, color: FAVORITE_COLOR }}><Star size={11} aria-hidden="true" fill="currentColor" /></button>}
    </li>;
  };

  const section = (id: Section, label: string, count: number, rows: React.ReactNode) => count > 0 && <section aria-label={`${label} files`}>
    <button type="button" onClick={() => toggleSection(id)} aria-expanded={!collapsed[id]} style={headerStyle}>
      <ChevronRight size={11} aria-hidden="true" style={{ transform: collapsed[id] ? undefined : "rotate(90deg)", transition: "transform .12s" }} />
      {label}
      <span style={{ marginLeft: "auto", fontWeight: 400 }}>{count}</span>
    </button>
    {!collapsed[id] && rows}
  </section>;

  return <div style={{ padding: "3px 4px", borderBottom: "1px solid var(--border)" }}>
    {section("starred", "Starred", starred.length, groupFavorites(starred, (file) => file.group).map((group) => group.group === null
      ? <ul key="" style={listStyle}>{group.items.map((file) => row(file.path, true))}</ul>
      : <div key={group.group} role="group" aria-label={`${group.group} group`}>
        <FavoriteGroupHeading group={group.group} count={group.items.length} style={{ padding: "2px 4px 0 16px" }} />
        <ul style={listStyle}>{group.items.map((file) => row(file.path, true, file.group))}</ul>
      </div>))}
    {section("recent", "Recent", recent.length, <ul style={listStyle}>{recent.map((file) => row(file.path, false))}</ul>)}
  </div>;
}

const listStyle: React.CSSProperties = { listStyle: "none", margin: 0, padding: 0 };
const headerStyle: React.CSSProperties = { width: "100%", height: 22, display: "flex", alignItems: "center", gap: 4, padding: "0 4px", border: 0, background: "transparent", color: "var(--text-dim)", cursor: "pointer", font: "600 10px/1 inherit", textTransform: "uppercase", letterSpacing: "0.04em" };
const rowStyle: React.CSSProperties = { minWidth: 0, flex: 1, height: 24, display: "flex", alignItems: "center", gap: 6, padding: "0 7px 0 16px", border: 0, borderRadius: 4, background: "transparent", color: "var(--text)", cursor: "pointer", font: "11px/1.2 inherit", textAlign: "left" };
const iconButtonStyle: React.CSSProperties = { width: 22, height: 22, flexShrink: 0, display: "grid", placeItems: "center", padding: 0, border: 0, borderRadius: 4, background: "transparent", cursor: "pointer" };

const explorerShortcutsFor = workspaceService(scope => {
  const { workspaceStorage } = scope;
  function loadCollapsed(): Record<Section, boolean> {
    try {
      const stored = JSON.parse(workspaceStorage.getItem(COLLAPSED_STORAGE_KEY) || "null") as Partial<Record<Section, unknown>> | null;
      return { starred: stored?.starred === true, recent: stored?.recent === true };
    } catch {
      return { starred: false, recent: false };
    }
  }

  return { loadCollapsed };
});
