"use client";

import { archivedProjectsFor } from "@/hooks/useArchivedProjects";
import { favoriteConversationsFor } from "@/hooks/useFavoriteConversations";
import { recentListFor } from "@/lib/recent-conversations";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { SessionInfo } from "@/lib/types";
import type { ProjectWorkspace } from "@/lib/project-workspaces";
import type { ActivityTarget } from "@/lib/rail-activity";
import { notificationOpenWorkspace } from "@/lib/activity-notifications";
import { isBotWorkspace } from "@/lib/bot-types";
import { ArrowUpRight, Search, Settings, Star, Zap } from "lucide-react";
import { findQuickActions, type QuickAction, type QuickActionId } from "@/lib/quick-actions";
import { matchConversations, resolveFavorites, sessionFileConversation, type ConversationKind, type RecentConversation } from "@/lib/recent-conversations";
import { messageQueryReady, type MessageSearchResponse, type MessageSearchResult } from "@/lib/message-search-summary";

import { isFavoriteConversation, useFavoriteConversations } from "@/hooks/useFavoriteConversations";
import { FAVORITE_COLOR } from "./FavoriteButton";
import { getFileIcon } from "./FileIcons";
import { useFavoriteFiles } from "@/hooks/useFavoriteFiles";
import { useRecentFiles } from "@/hooks/useRecentFiles";
import { getFileName, joinFilePath } from "@/lib/file-paths";
import { projectRelativePath } from "@/lib/recent-files";
import { useDialogEscape } from "./agents/use-dialog-escape";
import { isComposingKeyEvent } from "@/lib/keyboard";

interface QuickSwitcherProps {
  onRunAction: (id: QuickActionId) => void;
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
  /** Opens a file in its project, switching to (or reopening) that project first. */
  onOpenFile: (workspace: ProjectWorkspace, filePath: string) => void;
}

const KIND_LABELS: Record<ConversationKind, string> = { pi: "Pi", claude: "Claude", codex: "Codex" };
// Searched on the client: the newest of each kind are loaded.
const SEARCH_LIMIT = 200;
// File names are searched on the server, in every project open in the rail.
const FILE_QUERY_MIN = 2;
const FILE_MATCHES_PER_PROJECT = 8;
const FILE_SEARCH_PROJECTS = 8;
const RECENT_FILES_SHOWN = 5;
// Message text is searched on the server once typing pauses.
const MESSAGE_SEARCH_DELAY = 300;

type Entry =
  | { kind: "action"; key: string; label: string; action: QuickAction }
  | { kind: "project"; key: string; label: string; workspace: ProjectWorkspace; current: boolean }
  | { kind: "tab"; key: string; label: string; id: string }
  | { kind: "conversation"; key: string; label: string; conversation: RecentConversation; workspace: ProjectWorkspace; favorite: boolean }
  | { kind: "file"; key: string; label: string; path: string; detail: string; workspace: ProjectWorkspace; favorite: boolean }
  | { kind: "message"; key: string; label: string; conversation: RecentConversation; workspace: ProjectWorkspace; found: MessageSearchResult };

/** The snippet with the query marked. */
function Snippet({ found }: { found: MessageSearchResult }) {
  const { snippet, match } = found;
  return <>
    {snippet.slice(0, match.start)}
    <mark style={{ background: "transparent", color: "var(--accent)", fontWeight: 600 }}>{snippet.slice(match.start, match.start + match.length)}</mark>
    {snippet.slice(match.start + match.length)}
  </>;
}

/** The project a file belongs to: the open one whose folder or root holds it, else its recorded project, reopened. */
function fileWorkspace(path: string, projectRoot: string, projects: ProjectWorkspace[]): ProjectWorkspace {
  // The deepest holder wins, e.g. a worktree open inside its main checkout.
  const holder = (dir: (workspace: ProjectWorkspace) => string) => projects
    .filter((workspace) => path.startsWith(`${dir(workspace)}/`))
    .sort((a, b) => dir(b).length - dir(a).length)[0];
  return holder((workspace) => workspace.cwd) ?? holder((workspace) => workspace.projectRoot)
    ?? notificationOpenWorkspace({ cwd: projectRoot, projectRoot }, projects).workspace;
}

export function QuickSwitcher({ open, onClose, onRunAction, projects, activeProjectId, onSelectProject, tabs, onSelectTab, activeCwd, onSelectSession, onOpenConversation, onOpenFile }: QuickSwitcherProps) {
  const scope = useWorkspaceScope();
  const { loadArchivedProjects, archivedProjectPaths } = archivedProjectsFor(scope);
  const { loadFavoriteConversations, favoriteConversationList } = favoriteConversationsFor(scope);
  const { loadRecentConversations } = recentListFor(scope);
  const { fetch } = scope;

  const [query, setQuery] = useState("");
  const favoriteFiles = useFavoriteFiles();
  const recentFiles = useRecentFiles();
  const [fileMatches, setFileMatches] = useState<{ query: string; files: { path: string; workspace: ProjectWorkspace }[] }>({ query: "", files: [] });
  const [messageMatches, setMessageMatches] = useState<{ query: string; found: MessageSearchResponse | null }>({ query: "", found: null });
  const [conversations, setConversations] = useState<RecentConversation[]>([]);
  const [loadedFavorites, setLoadedFavorites] = useState<RecentConversation[]>([]);
  const favorites = useFavoriteConversations();
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const resultsId = useId();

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
  }, [archivedProjectPaths, favoriteConversationList, loadArchivedProjects, loadFavoriteConversations, loadRecentConversations, open]);

  // The rail projects' files matching the query, the active project first
  // (capped, so a long rail doesn't start a search per project per keystroke).
  const fileQuery = open ? query.trim() : "";
  useEffect(() => {
    if (fileQuery.length < FILE_QUERY_MIN) return;
    const controller = new AbortController();
    const ordered = projects.filter((workspace) => !isBotWorkspace(workspace.id)).sort((a, b) => Number(b.id === activeProjectId) - Number(a.id === activeProjectId)).slice(0, FILE_SEARCH_PROJECTS);
    const timer = setTimeout(() => {
      void Promise.all(ordered.map(async (workspace) => {
        try {
          const response = await fetch(`/api/file-index?cwd=${encodeURIComponent(workspace.cwd)}&q=${encodeURIComponent(fileQuery)}`, { signal: controller.signal });
          if (!response.ok) return [];
          const data = await response.json() as { matches?: { path: string; isDir: boolean }[] };
          return (data.matches ?? []).filter((match) => !match.isDir).slice(0, FILE_MATCHES_PER_PROJECT)
            .map((match) => ({ path: joinFilePath(workspace.cwd, match.path), workspace }));
        } catch {
          // A project that can't be searched (e.g. no longer allowed) is left out.
          return [];
        }
      })).then((results) => {
        if (!controller.signal.aborted) setFileMatches({ query: fileQuery, files: results.flat() });
      });
    }, 150);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [activeProjectId, fetch, fileQuery, projects]);

  // Sessions of every CLI whose messages contain the query (not only titles);
  // null `found` means the search failed.
  const messageQuery = open && messageQueryReady(query) ? query.trim() : "";
  useEffect(() => {
    if (!messageQuery) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetch(`/api/message-search?q=${encodeURIComponent(messageQuery)}`, { signal: controller.signal })
        .then(async (response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          setMessageMatches({ query: messageQuery, found: await response.json() as MessageSearchResponse });
        })
        .catch(() => { if (!controller.signal.aborted) setMessageMatches({ query: messageQuery, found: null }); });
    }, MESSAGE_SEARCH_DELAY);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [fetch, messageQuery]);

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
    // Starred files of every project; recent files of the active project, or with a query of every project.
    const fileEntry = (path: string, projectRoot: string, favorite: boolean, workspace = fileWorkspace(path, projectRoot, projects)): Entry => ({
      kind: "file", key: `file:${path}`, label: getFileName(path), path, detail: `${workspace.label} · ${projectRelativePath(path, workspace.cwd)}`, workspace, favorite,
    });
    // By the path inside its project, not the folders above it.
    const fileMatchesQuery = (file: { path: string; projectRoot: string }) => !needle || projectRelativePath(file.path, file.projectRoot).toLowerCase().includes(needle);
    const starredPaths = new Set(favoriteFiles.map((file) => file.path));
    const matchedStarredFiles = favoriteFiles.filter(fileMatchesQuery).map((file) => fileEntry(file.path, file.projectRoot, true));
    const matchedRecentFiles = recentFiles
      .filter((file) => !starredPaths.has(file.path) && (needle ? fileMatchesQuery(file) : file.projectRoot === activeProjectId))
      .slice(0, RECENT_FILES_SHOWN)
      .map((file) => fileEntry(file.path, file.projectRoot, false));
    const listed = new Set([...matchedStarredFiles, ...matchedRecentFiles].map((entry) => entry.key));
    const searchedFiles = fileMatches.query === query.trim() && query.trim().length >= FILE_QUERY_MIN
      ? fileMatches.files.filter((file) => !listed.has(`file:${file.path}`)).map((file) => fileEntry(file.path, file.workspace.projectRoot, false, file.workspace))
      : [];
    // Last, as they arrive last; a conversation already listed by its title isn't repeated.
    const listedConversations = new Set([...matchedFavorites, ...matchedConversations].map((entry) => entry.key));
    const foundMessages = messageMatches.query === query.trim() && messageMatches.found
      ? messageMatches.found.results.flatMap((found): Entry[] => {
        const conversation = sessionFileConversation(found);
        return listedConversations.has(conversation.key) ? [] : [{ kind: "message", key: `message:${conversation.key}`, label: conversation.title, conversation, workspace: notificationOpenWorkspace(conversation, projects).workspace, found }];
      })
      : [];
    const actions = findQuickActions(query, Boolean(activeCwd)).map((action): Entry => ({ kind: "action", key: action.id, label: action.label, action }));
    const content = [...matchedProjects, ...matchedTabs, ...matchedStarredFiles, ...matchedRecentFiles, ...matchedFavorites, ...matchedConversations, ...searchedFiles, ...foundMessages];
    // Short abbreviations such as "pi" should still prefer existing content.
    return needle && needle.length < 3 ? [...content, ...actions] : [...actions, ...content];
  }, [projects, tabs, conversations, loadedFavorites, favorites, favoriteFiles, recentFiles, fileMatches, messageMatches, activeCwd, activeProjectId, query]);

  const selectedIndex = Math.max(0, Math.min(activeIndex, entries.length - 1));
  useEffect(() => {
    if (open) document.getElementById(`${resultsId}-${selectedIndex}`)?.scrollIntoView({ block: "nearest" });
  }, [open, resultsId, selectedIndex, entries.length]);

  if (!open) return null;
  const messagesDone = messageMatches.query === messageQuery;
  const messageStatus = !messageQuery ? null
    : !messagesDone ? "Searching messages…"
      : !messageMatches.found ? "Could not search messages"
        : messageMatches.found.truncated ? "Only the newest matching sessions are shown; type more to narrow the search" : null;

  const select = (entry: Entry) => {
    onClose();
    if (entry.kind === "action") onRunAction(entry.action.id);
    else if (entry.kind === "project") onSelectProject(entry.workspace);
    else if (entry.kind === "tab") onSelectTab(entry.id);
    else if (entry.kind === "file") onOpenFile(entry.workspace, entry.path);
    else if (entry.conversation.target.kind === "pi") onSelectSession(entry.conversation.target.session);
    else onOpenConversation(entry.workspace, entry.conversation.target);
  };

  return (
    <div role="presentation" className="quick-switcher-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Quick switcher"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={trapTabFocus}
        className="quick-switcher"
      >
        <div className="quick-switcher-search"><Search size={17} aria-hidden="true" />
        <input
          ref={inputRef}
          value={query}
          onChange={(event) => { setQuery(event.target.value); setActiveIndex(0); }}
          onKeyDown={(event) => {
            if (isComposingKeyEvent(event)) return;
            if (event.key === "ArrowDown") { event.preventDefault(); setActiveIndex(Math.min(selectedIndex + 1, Math.max(0, entries.length - 1))); }
            else if (event.key === "ArrowUp") { event.preventDefault(); setActiveIndex(Math.max(selectedIndex - 1, 0)); }
            else if (event.key === "Enter") {
              // Mirrors ChatInput's IME guard: an Enter that commits IME
              // composition must not also select/close the switcher.
              if (isComposingKeyEvent(event)) return;
              event.preventDefault();
              const entry = entries[selectedIndex];
              if (entry) select(entry);
            }
          }}
          placeholder="Search projects, files, conversations, commands or settings…"
          aria-label="Quick switcher search"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={true}
          aria-controls={resultsId}
          aria-activedescendant={entries.length ? `${resultsId}-${selectedIndex}` : undefined}
          style={{ padding: "12px 14px", border: "none", background: "transparent", color: "var(--text)", fontSize: 14, fontFamily: "inherit", outline: "none" }}
        />
        </div>
        <div id={resultsId} role="listbox" aria-label="Quick switcher results" className="quick-switcher-results">
          {entries.length === 0 && (!messageQuery || messagesDone) && <div style={{ padding: "14px", color: "var(--text-dim)", fontSize: 12.5 }}>No matches</div>}
          {entries.map((entry, index) => (
            <button
              key={entry.key}
              id={`${resultsId}-${index}`}
              type="button"
              role="option"
              aria-selected={index === selectedIndex}
              onMouseEnter={() => setActiveIndex(index)}
              onClick={() => select(entry)}
              style={{
                display: "flex", width: "100%", alignItems: "center", gap: 8,
                padding: "8px 14px", border: "none", textAlign: "left",
                background: index === selectedIndex ? "var(--bg-selected)" : "transparent",
                color: "var(--text)", cursor: "pointer", font: "13px inherit",
              }}
            >
              <span style={{ fontSize: 10, textTransform: "uppercase", color: "var(--text-dim)", flexShrink: 0, width: 52 }}>{entry.kind === "action" ? entry.action.kind : entry.kind === "conversation" || entry.kind === "message" ? KIND_LABELS[entry.conversation.kind] : entry.kind === "project" && isBotWorkspace(entry.workspace.id) ? "bot" : entry.kind}</span>
              {entry.kind === "action" && (entry.action.kind === "setting" ? <Settings size={13} aria-hidden="true" /> : <Zap size={13} aria-hidden="true" />)}
              {entry.kind === "file" && getFileIcon(entry.label, 13)}
              {(entry.kind === "conversation" || entry.kind === "file") && entry.favorite && <Star size={11} aria-label="Favorite" fill="currentColor" style={{ flexShrink: 0, color: FAVORITE_COLOR }} />}
              {entry.kind === "action" ? <span className="quick-switcher-action"><span>{entry.label}</span><small>{entry.action.description}</small></span> : entry.kind === "message"
                ? <span style={{ minWidth: 0, flex: 1, display: "grid", gap: 2 }}>
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{entry.label}</span>
                  <small data-testid="message-snippet" title={entry.found.matches > 1 ? `${entry.found.matches} matching messages` : undefined} style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 11, color: "var(--text-muted)" }}>
                    {entry.found.role === "assistant" ? "Reply: " : ""}<Snippet found={entry.found} />
                  </small>
                </span>
                : <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{entry.label}</span>}
              {entry.kind === "action" && <ArrowUpRight size={13} aria-hidden="true" style={{ marginLeft: "auto", flexShrink: 0, color: "var(--text-dim)" }} />}
              {entry.kind === "project" && entry.current && <span style={{ marginLeft: "auto", flexShrink: 0, fontSize: 10, color: "var(--text-dim)" }}>current</span>}
              {entry.kind === "file" && <span title={entry.path} style={{ marginLeft: "auto", flexShrink: 1, minWidth: 0, maxWidth: "55%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 10, color: "var(--text-dim)" }}>{entry.detail}</span>}
              {(entry.kind === "conversation" || entry.kind === "message") && <span style={{ marginLeft: "auto", flexShrink: 0, maxWidth: "40%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 10, color: "var(--text-dim)" }}>{entry.workspace.label}</span>}
            </button>
          ))}
          {messageStatus && <div role="status" style={{ padding: "8px 14px", color: "var(--text-dim)", fontSize: 11.5 }}>{messageStatus}</div>}
        </div>
        <footer className="quick-switcher-footer"><span>↑ ↓ Navigate · Enter Open</span><span>Esc Close</span></footer>
      </div>
    </div>
  );
}
