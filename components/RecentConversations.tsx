"use client";

import { useEffect, useState } from "react";
import { Bot, ChevronDown, ChevronRight, X } from "lucide-react";
import { ProductStatusDot } from "./ProductStatus";
import { useWorkspaceStatus } from "@/hooks/useWorkspaceStatus";
import { notificationAge, notificationOpenWorkspace } from "@/lib/activity-notifications";
import type { ProjectWorkspace } from "@/lib/project-workspaces";
import type { ActivityTarget } from "@/lib/rail-activity";
import { conversationState, hideConversation, isHiddenConversation, loadRecentConversations, RECENT_CONVERSATION_LIMIT, type ConversationKind, type HiddenConversations, type RecentConversation } from "@/lib/recent-conversations";
import { archivedProjectPaths, loadArchivedProjects } from "@/hooks/useArchivedProjects";

const KIND_LABELS: Record<ConversationKind, string> = { pi: "Pi", claude: "Claude", codex: "Codex" };
const STATE_STATUS = { working: "running", approval: "approval" } as const;
const STATE_LABELS = { working: "Working", approval: "Waiting for approval" } as const;
const COLLAPSED_STORAGE_KEY = "pi-web:recent-conversations-collapsed";

const HIDDEN_STORAGE_KEY = "pi-web:recent-conversations-hidden";
// Loaded beyond the shown 20 so removing a few fills the list back up.
const SPARE_ROWS = 10;

function readHidden(): HiddenConversations {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(HIDDEN_STORAGE_KEY) ?? "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter(([, at]) => typeof at === "number"));
  } catch { return {}; /* storage can be unavailable or hold bad JSON */ }
}

function readCollapsed() {
  try { return localStorage.getItem(COLLAPSED_STORAGE_KEY) === "1"; } catch { return false; /* storage can be unavailable */ }
}

/**
 * The newest Pi, Claude and Codex conversations across projects, loaded each
 * time the activity center opens, so any of them is one click away. Collapsing
 * the list is remembered on this device and skips loading it, as are removed
 * conversations (until they have newer activity).
 */
export function RecentConversations({ workspaces, onOpen }: {
  workspaces: ProjectWorkspace[];
  /** Opens the conversation in its workspace, reopening a closed project first. */
  onOpen: (workspace: ProjectWorkspace, target: ActivityTarget) => void;
}) {
  const [conversations, setConversations] = useState<RecentConversation[] | null>(null);
  const [failed, setFailed] = useState<ConversationKind[]>([]);
  const status = useWorkspaceStatus();
  const [now] = useState(() => Date.now());
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [hidden, setHidden] = useState(readHidden);
  const visible = conversations?.filter((conversation) => !isHiddenConversation(conversation, hidden)).slice(0, RECENT_CONVERSATION_LIMIT) ?? null;

  const remove = (conversation: RecentConversation) => {
    const next = hideConversation(hidden, conversation);
    setHidden(next);
    try { localStorage.setItem(HIDDEN_STORAGE_KEY, JSON.stringify(next)); } catch { /* storage can be unavailable */ }
  };
  const loadRequested = !collapsed || conversations !== null;

  const toggle = () => {
    const next = !collapsed;
    setCollapsed(next);
    try { localStorage.setItem(COLLAPSED_STORAGE_KEY, next ? "1" : "0"); } catch { /* storage can be unavailable */ }
  };

  useEffect(() => {
    if (!loadRequested) return;
    const controller = new AbortController();
    void loadArchivedProjects().then(() => loadRecentConversations({ signal: controller.signal, hidden, limit: RECENT_CONVERSATION_LIMIT + SPARE_ROWS, archivedProjects: archivedProjectPaths() })).then((result) => {
      if (controller.signal.aborted) return;
      setConversations(result.conversations);
      setFailed(result.failed);
    });
    return () => controller.abort();
    // Loaded once per opening (when first expanded); workspace edits while it is open don't reload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadRequested]);

  return <section aria-label="Recent conversations" style={{ display: "grid", gap: 1 }}>
    <header style={{ padding: "4px 3px 2px" }}>
      <button type="button" aria-expanded={!collapsed} onClick={toggle} style={{ display: "flex", alignItems: "center", gap: 4, width: "100%", padding: "4px", border: 0, borderRadius: 5, background: "transparent", color: "var(--text-muted)", cursor: "pointer", textAlign: "left", font: "inherit" }}>
        {collapsed ? <ChevronRight size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}
        <strong style={{ fontSize: 10, textTransform: "uppercase", letterSpacing: ".04em" }}>Recent conversations</strong>
        {collapsed && visible && visible.length > 0 && <span style={{ marginLeft: "auto", color: "var(--text-dim)", fontSize: 10 }}>{visible.length}</span>}
      </button>
    </header>
    {!collapsed && <>
    {conversations === null && <div style={{ padding: "6px 7px", color: "var(--text-dim)", fontSize: 11 }}>Loading…</div>}
    {visible?.map((conversation) => {
      const { workspace, closed } = notificationOpenWorkspace(conversation, workspaces);
      const state = conversationState(conversation, status);
      const meta = [workspace.label, KIND_LABELS[conversation.kind], state && STATE_LABELS[state], conversation.updatedAt ? notificationAge(conversation.updatedAt, now) : null].filter(Boolean).join(" · ");
      return <div key={conversation.key} style={{ display: "flex", alignItems: "center", gap: 2 }}><button
        type="button"
        aria-label={`${conversation.title} · ${KIND_LABELS[conversation.kind]} · ${workspace.label}${state ? ` · ${STATE_LABELS[state]}` : ""}`}
        title={`${conversation.title}\n${conversation.cwd}${closed ? "\nThis project is closed. Opening this conversation reopens it." : ""}`}
        onClick={() => onOpen(workspace, conversation.target)}
        style={{ minWidth: 0, flex: 1, minHeight: 36, display: "flex", alignItems: "center", gap: 8, padding: "4px 7px", border: 0, borderRadius: 6, background: "transparent", color: "var(--text)", cursor: "pointer", textAlign: "left", font: "11px/1.3 inherit" }}
      >
        <ProductStatusDot status={state ? STATE_STATUS[state] : "idle"} size={7} title={state ? STATE_LABELS[state] : "Idle"} />
        <Bot size={12} aria-hidden="true" style={{ flexShrink: 0, color: "var(--text-dim)" }} />
        <span style={{ minWidth: 0, flex: 1, display: "grid", gap: 2 }}>
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{conversation.title}</span>
          <small style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text-dim)", fontSize: 10 }}>{meta}</small>
        </span>
      </button>
      <button type="button" aria-label={`Remove ${conversation.title} from recent conversations`} title="Remove from this list (it comes back if it has new activity)" onClick={() => remove(conversation)} style={{ flexShrink: 0, display: "grid", placeItems: "center", width: 28, height: 28, border: 0, borderRadius: 5, background: "transparent", color: "var(--text-dim)", cursor: "pointer" }}>
        <X size={12} aria-hidden="true" />
      </button></div>;
    })}
    {visible?.length === 0 && failed.length === 0 && <div style={{ padding: "6px 7px", color: "var(--text-dim)", fontSize: 11 }}>No conversations yet</div>}
    {failed.length > 0 && <div role="status" style={{ padding: "4px 7px", color: "var(--text-dim)", fontSize: 10 }}>Could not load {failed.map((kind) => KIND_LABELS[kind]).join(", ")} conversations</div>}
    </>}
  </section>;
}
