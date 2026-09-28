"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { SessionInfo } from "@/lib/types";
import type { ProjectWorkspace } from "@/lib/project-workspaces";
import type { ActivityTarget } from "@/lib/rail-activity";
import { notificationOpenWorkspace } from "@/lib/activity-notifications";
import { Star } from "lucide-react";
import { loadRecentConversations, matchConversations, resolveFavorites, type ConversationKind, type RecentConversation } from "@/lib/recent-conversations";
import { archivedProjectPaths, loadArchivedProjects } from "@/hooks/useArchivedProjects";
import { favoriteConversationList, isFavoriteConversation, loadFavoriteConversations, useFavoriteConversations } from "@/hooks/useFavoriteConversations";
import { FAVORITE_COLOR } from "./FavoriteButton";
import { useDialogEscape } from "./agents/use-dialog-escape";
import { isComposingKeyEvent } from "@/lib/keyboard";

interface QuickSwitcherProps {
  open: boolean;
  onClose: () => void;
  projects: ProjectWorkspace[];
  activeProjectId: string | null;
  onSelectProject: (workspace: ProjectWorkspace) => void;
  tabs: { id: string; label: string }[];
  onSelectTab: (id: string) => void;
  activeCwd: string | null;
  onSelectSession: (session: SessionInfo) => void;
  /** Opens a Claude or Codex conversation in its workspace, reopening a closed project first. */
  onOpenConversation: (workspace: ProjectWorkspace, target: ActivityTarget) => void;
}

const KIND_LABELS: Record<ConversationKind, string> = { pi: "Pi", claude: "Claude", codex: "Codex" };
// Searched on the client: the newest of each kind are loaded.
const SEARCH_LIMIT = 200;

type Entry =
  | { kind: "project"; key: string; label: string; workspace: ProjectWorkspace; current: boolean }
  | { kind: "tab"; key: string; label: string; id: string }
  | { kind: "conversation"; key: string; label: string; conversation: RecentConversation; workspace: ProjectWorkspace; favorite: boolean };

export function QuickSwitcher({ open, onClose, projects, activeProjectId, onSelectProject, tabs, onSelectTab, activeCwd, onSelectSession, onOpenConversation }: QuickSwitcherProps) {
  const [query, setQuery] = useState("");
  const [conversations, setConversations] = useState<RecentConversation[]>([]);
  const [loadedFavorites, setLoadedFavorites] = useState<RecentConversation[]>([]);
  const favorites = useFavoriteConversations();
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useDialogEscape(onClose, !open);

  useEffect(() => {
    if (!open) { setQuery(""); setActiveIndex(0); return; }
    // Restore focus to whatever had it before the switcher opened once it closes.
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    inputRef.current?.focus();
    const controller = new AbortController();
    // A source that fails is left out.
    void Promise.all([loadArchivedProjects(), loadFavoriteConversations()]).then(() => loadRecentConversations({ signal: controller.signal, limit: SEARCH_LIMIT, perKind: true, archivedProjects: archivedProjectPaths(), favorites: favoriteConversationList() })).then((result) => {
      if (controller.signal.aborted) return;
      setConversations(result.conversations);
      setLoadedFavorites(result.favorites);
    });
    return () => {
      controller.abort();
      previouslyFocused?.focus();
    };
  }, [open]);

  // Keeps Tab/Shift+Tab cycling inside the dialog instead of escaping to the page behind it.
  const trapTabFocus = (event: React.KeyboardEvent) => {
    if (event.key !== "Tab") return;
    const container = dialogRef.current;
    if (!container) return;
    const focusables = Array.from(
      container.querySelectorAll<HTMLElement>('input, button, [href], [tabindex]:not([tabindex="-1"])'),
    ).filter((el) => !el.hasAttribute("disabled"));
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    if (event.shiftKey) {
      if (active === first || !container.contains(active)) {
        event.preventDefault();
        last.focus();
      }
    } else if (active === last || !container.contains(active)) {
      event.preventDefault();
      first.focus();
    }
  };

  const entries = useMemo<Entry[]>(() => {
    const needle = query.trim().toLowerCase();
    const matchedProjects = projects
      .filter((workspace) => !needle || workspace.label.toLowerCase().includes(needle) || workspace.cwd.toLowerCase().includes(needle))
      .map((workspace): Entry => ({ kind: "project", key: `project:${workspace.id}`, label: workspace.label, workspace, current: workspace.id === activeProjectId }));
    const matchedTabs = tabs
      .filter((tab) => !needle || tab.label.toLowerCase().includes(needle))
      .map((tab): Entry => ({ kind: "tab", key: `tab:${tab.id}`, label: tab.label, id: tab.id }));
    const activeProjectRoot = projects.find((workspace) => workspace.id === activeProjectId)?.projectRoot ?? null;
    const toEntry = (favorite: boolean) => (conversation: RecentConversation): Entry => ({ kind: "conversation", key: conversation.key, label: conversation.title, conversation, workspace: notificationOpenWorkspace(conversation, projects).workspace, favorite });
    // Favorites of every project first; then, with a query, every project's conversations, without one the active project's.
    const matchedFavorites = matchConversations(resolveFavorites(favorites, [...loadedFavorites, ...conversations]), query, { cwd: null, projectRoot: null }, Infinity).map(toEntry(true));
    const matchedConversations = matchConversations(conversations.filter((conversation) => !isFavoriteConversation(favorites, conversation)), query, { cwd: activeCwd, projectRoot: activeProjectRoot })
      .map(toEntry(false));
    return [...matchedProjects, ...matchedTabs, ...matchedFavorites, ...matchedConversations];
  }, [projects, tabs, conversations, loadedFavorites, favorites, activeCwd, activeProjectId, query]);

  if (!open) return null;

  const select = (entry: Entry) => {
    onClose();
    if (entry.kind === "project") onSelectProject(entry.workspace);
    else if (entry.kind === "tab") onSelectTab(entry.id);
    else if (entry.conversation.target.kind === "pi") onSelectSession(entry.conversation.target.session);
    else onOpenConversation(entry.workspace, entry.conversation.target);
  };

  return (
    <div role="presentation" style={{ position: "fixed", inset: 0, zIndex: 2000, background: "rgb(0 0 0 / 45%)", display: "flex", alignItems: "flex-start", justifyContent: "center", paddingTop: "12vh" }} onClick={onClose}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Quick switcher"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={trapTabFocus}
        style={{ width: 480, maxHeight: "60vh", display: "flex", flexDirection: "column", background: "var(--bg-panel)", border: "1px solid var(--border)", borderRadius: 10, boxShadow: "0 24px 64px rgb(0 0 0 / 45%)", overflow: "hidden" }}
      >
        <input
          ref={inputRef}
          value={query}
          onChange={(event) => { setQuery(event.target.value); setActiveIndex(0); }}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") { event.preventDefault(); setActiveIndex((i) => Math.min(i + 1, entries.length - 1)); }
            else if (event.key === "ArrowUp") { event.preventDefault(); setActiveIndex((i) => Math.max(i - 1, 0)); }
            else if (event.key === "Enter") {
              // Mirrors ChatInput's IME guard: an Enter that commits IME
              // composition must not also select/close the switcher.
              if (isComposingKeyEvent(event)) return;
              event.preventDefault();
              const entry = entries[activeIndex];
              if (entry) select(entry);
            }
          }}
          placeholder="Jump to a project, tab, or conversation…"
          aria-label="Quick switcher search"
          style={{ padding: "12px 14px", border: "none", borderBottom: "1px solid var(--border)", background: "transparent", color: "var(--text)", font: "14px inherit", outline: "none" }}
        />
        <div role="listbox" aria-label="Quick switcher results" style={{ overflowY: "auto" }}>
          {entries.length === 0 && <div style={{ padding: "14px", color: "var(--text-dim)", fontSize: 12.5 }}>No matches</div>}
          {entries.map((entry, index) => (
            <button
              key={entry.key}
              type="button"
              role="option"
              aria-selected={index === activeIndex}
              onMouseEnter={() => setActiveIndex(index)}
              onClick={() => select(entry)}
              style={{
                display: "flex", width: "100%", alignItems: "center", gap: 8,
                padding: "8px 14px", border: "none", textAlign: "left",
                background: index === activeIndex ? "var(--bg-selected)" : "transparent",
                color: "var(--text)", cursor: "pointer", font: "13px inherit",
              }}
            >
              <span style={{ fontSize: 10, textTransform: "uppercase", color: "var(--text-dim)", flexShrink: 0, width: 52 }}>{entry.kind === "conversation" ? KIND_LABELS[entry.conversation.kind] : entry.kind}</span>
              {entry.kind === "conversation" && entry.favorite && <Star size={11} aria-label="Favorite" fill="currentColor" style={{ flexShrink: 0, color: FAVORITE_COLOR }} />}
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{entry.label}</span>
              {entry.kind === "project" && entry.current && <span style={{ marginLeft: "auto", flexShrink: 0, fontSize: 10, color: "var(--text-dim)" }}>current</span>}
              {entry.kind === "conversation" && <span style={{ marginLeft: "auto", flexShrink: 0, maxWidth: "40%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 10, color: "var(--text-dim)" }}>{entry.workspace.label}</span>}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
