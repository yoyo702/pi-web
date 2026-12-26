"use client";

import { sessionGroupsFor } from "@/hooks/useSessionGroups";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, CirclePlay, Folder, FolderPlus, MessageCircle, Pencil, Plus, X } from "lucide-react";
import type { SessionInfo } from "@/lib/types";
import { SESSION_GROUP_NAME_MAX, sessionForkSubtree, sessionGroupActivity, sessionGroupFor, sessionProjectLabel, type SessionGroup } from "@/lib/session-groups";
import { getProductStatus } from "@/lib/product-status";
import { getSessionDisplayTitle, sortSessionsByRecent } from "@/lib/session-list";

import { useDialogEscape } from "./agents/use-dialog-escape";
import { useSessionListCollapse } from "@/hooks/useSessionListCollapse";

const buttonStyle: CSSProperties = { display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 5, minHeight: 30, padding: "5px 10px", border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg-hover)", color: "var(--text)", font: "inherit", fontSize: 12, cursor: "pointer" };
const inputStyle: CSSProperties = { width: "100%", boxSizing: "border-box", minHeight: 34, padding: "7px 9px", border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg)", color: "var(--text)", font: "inherit", fontSize: 13 };

export function GroupDialog({ title, busy, onClose, children }: { title: string; busy: boolean; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useDialogEscape(onClose, busy);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    ref.current?.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, []);
  return createPortal(<div onClick={(event) => { event.stopPropagation(); if (event.target === event.currentTarget && !busy) onClose(); }}
    style={{ position: "fixed", inset: 0, zIndex: 1400, display: "grid", placeItems: "center", padding: 16, background: "rgba(0,0,0,.4)" }}>
    <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={titleId} onKeyDown={(event) => {
      event.stopPropagation();
      if (event.key !== "Tab") return;
      const items = [...(ref.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex="0"]') ?? [])];
      const next = event.shiftKey ? items[items.length - 1] : items[0];
      if ((event.shiftKey && document.activeElement === items[0]) || (!event.shiftKey && document.activeElement === items[items.length - 1])) { event.preventDefault(); next?.focus(); }
    }} style={{ display: "flex", flexDirection: "column", gap: 12, width: "min(520px, 100%)", maxHeight: "min(720px, 85dvh)", minHeight: 0, padding: 16, border: "1px solid var(--border)", borderRadius: 12, background: "var(--bg-panel)", color: "var(--text)", boxShadow: "0 20px 70px #0005", overflow: "hidden" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexShrink: 0 }}>
        <strong id={titleId} style={{ fontSize: 15 }}>{title}</strong>
        <button type="button" aria-label="Close group dialog" disabled={busy} onClick={onClose} style={{ ...buttonStyle, padding: 5, background: "none", border: 0 }}><X size={16} /></button>
      </div>
      {children}
    </div>
  </div>, document.body);
}

function ProjectIdentity({ path }: { path: string }) {
  return <div style={{ minWidth: 0, flexShrink: 0 }}>
    <div style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 12, fontWeight: 600 }}><Folder size={13} />{sessionProjectLabel(path)}</div>
    <div title={path} style={{ marginTop: 3, color: "var(--text-dim)", fontSize: 11, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{path}</div>
  </div>;
}

export function SessionGroupEditor({ group, projectRoot, sessions, groups, initialSessionIds = [], onClose, onSaved }: {
  group?: SessionGroup; projectRoot: string; sessions: SessionInfo[]; groups: SessionGroup[]; initialSessionIds?: string[]; onClose: () => void; onSaved?: () => void;
}) {
  const scope = useWorkspaceScope();
  const { changeSessionGroups } = sessionGroupsFor(scope);

  const candidates = sortSessionsByRecent(sessions.filter((session) => (session.projectRoot ?? session.cwd) === projectRoot));
  const [name, setName] = useState(group?.name ?? "");
  const [selected, setSelected] = useState(() => new Set((group?.sessionIds ?? initialSessionIds).filter((id) => candidates.some((session) => session.id === id))));
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const visible = candidates.filter((session) => `${getSessionDisplayTitle(session)} ${session.cwd}`.toLowerCase().includes(query.trim().toLowerCase()));
  async function save(remove = false) {
    setBusy(true); setError(null);
    try {
      await changeSessionGroups(remove ? { action: "delete", id: group!.id, revision: group!.revision } : {
        action: "save", ...(group ? { id: group.id, revision: group.revision } : {}), name, projectRoot, sessionIds: [...selected],
      });
      onSaved?.(); onClose();
    } catch (error) { setError(error instanceof Error ? error.message : "Could not save group"); }
    finally { setBusy(false); }
  }
  return <GroupDialog title={group ? "Edit session group" : "New session group"} busy={busy} onClose={onClose}>
    <ProjectIdentity path={projectRoot} />
    <label style={{ display: "grid", gap: 5, fontSize: 12 }}>Group name
      <input data-autofocus aria-label="Group name" value={name} maxLength={SESSION_GROUP_NAME_MAX} disabled={busy} placeholder="e.g. Sign-in redesign" onChange={(event) => setName(event.target.value)} style={inputStyle} />
    </label>
    <div style={{ fontSize: 12, color: "var(--text-muted)" }}>Select the conversations for this feature. Sessions selected here move from their previous group.</div>
    <input type="search" aria-label="Search group sessions" placeholder="Search conversations…" value={query} onChange={(event) => setQuery(event.target.value)} style={inputStyle} />
    <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, flexShrink: 0 }}><span style={{ flex: 1 }}>{selected.size} selected</span>
      <button type="button" disabled={busy} onClick={() => setSelected((current) => new Set([...current, ...visible.map((session) => session.id)]))} style={buttonStyle}>Select shown</button>
      <button type="button" disabled={busy} onClick={() => setSelected((current) => new Set([...current].filter((id) => !visible.some((session) => session.id === id))))} style={buttonStyle}>Clear shown</button>
    </div>
    <div style={{ overflowY: "auto", minHeight: 70, flex: "1 1 auto", border: "1px solid var(--border)", borderRadius: 7 }}>
      {!visible.length && <p style={{ padding: 10, fontSize: 12, color: "var(--text-muted)" }}>No matching conversations</p>}
      {visible.map((session) => {
        const previous = sessionGroupFor(session, groups);
        return <label key={session.id} style={{ display: "flex", alignItems: "flex-start", gap: 9, padding: "10px", cursor: "pointer", background: selected.has(session.id) ? "var(--bg-selected)" : "transparent" }}>
          <input type="checkbox" aria-label={getSessionDisplayTitle(session)} checked={selected.has(session.id)} disabled={busy} onChange={(event) => {
            const checked = event.target.checked;
            setSelected((current) => { const next = new Set(current); if (checked) next.add(session.id); else next.delete(session.id); return next; });
          }} style={{ marginTop: 3, accentColor: "var(--accent)" }} />
          <span style={{ minWidth: 0, flex: 1 }}><span style={{ display: "block", fontSize: 12, overflowWrap: "anywhere" }}>{getSessionDisplayTitle(session)}</span>
            <span style={{ display: "block", marginTop: 3, fontSize: 10, color: "var(--text-dim)", overflowWrap: "anywhere" }}>{previous?.name ?? "Ungrouped"}{session.archived ? " · Archived" : ""}{session.worktreeBranch ? ` · ${session.worktreeBranch}` : ""} · #{session.id.slice(0, 8)}</span>
          </span>
        </label>;
      })}
    </div>
    {error && <div role="alert" style={{ color: "#f87171", fontSize: 12, whiteSpace: "pre-wrap" }}>{error}</div>}
    {deleting ? <div style={{ display: "grid", gap: 8, flexShrink: 0 }}>
      <div style={{ fontSize: 12 }}>Remove this group? Its conversations will stay in Ungrouped.</div>
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}><button type="button" disabled={busy} onClick={() => setDeleting(false)} style={buttonStyle}>Keep group</button><button type="button" disabled={busy} onClick={() => void save(true)} style={{ ...buttonStyle, color: "#f87171" }}>Ungroup sessions</button></div>
    </div> : <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, flexShrink: 0 }}>
      {group && <button type="button" disabled={busy} onClick={() => setDeleting(true)} style={{ ...buttonStyle, marginRight: "auto", color: "#f87171" }}>Delete group</button>}
      <button type="button" disabled={busy} onClick={onClose} style={buttonStyle}>Cancel</button>
      <button type="button" disabled={busy || !name.trim()} onClick={() => void save()} style={{ ...buttonStyle, background: "var(--accent)", color: "white", opacity: busy || !name.trim() ? .5 : 1 }}>{busy ? "Saving…" : "Save group"}</button>
    </div>}
  </GroupDialog>;
}

export function SessionGroupAction({ session, sessions, groups }: { session: SessionInfo; sessions: SessionInfo[]; groups: SessionGroup[] }) {
  const scope = useWorkspaceScope();
  const { changeSessionGroups } = sessionGroupsFor(scope);

  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [target, setTarget] = useState("");
  const [includeDescendants, setIncludeDescendants] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const projectRoot = session.projectRoot ?? session.cwd;
  const current = sessionGroupFor(session, groups);
  const descendants = useMemo(() => open || creating ? sessionForkSubtree(sessions, session.id) : [], [open, creating, sessions, session.id]);
  return <>
    <button type="button" aria-label={`Group session: ${getSessionDisplayTitle(session)}`} title={current ? `Group: ${current.name}` : "Move session to a group"}
      onClick={(event) => { event.stopPropagation(); setTarget(current?.id ?? ""); setIncludeDescendants(false); setError(null); setOpen(true); }}
      style={{ display: "grid", placeItems: "center", width: 24, height: 28, flexShrink: 0, padding: 0, border: 0, borderRadius: 5, background: "none", color: current ? "var(--accent)" : "var(--text-dim)", cursor: "pointer" }}><Folder size={13} /></button>
    {open && <GroupDialog title="Move session to group" busy={busy} onClose={() => setOpen(false)}>
      <ProjectIdentity path={projectRoot} />
      <div style={{ fontSize: 13, overflowWrap: "anywhere" }}>{getSessionDisplayTitle(session)}</div>
      <select data-autofocus aria-label="Session group" value={target} disabled={busy} onChange={(event) => setTarget(event.target.value)} style={inputStyle}>
        <option value="">Ungrouped</option>
        {groups.filter((group) => group.projectRoot === projectRoot).map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
      </select>
      {descendants.length > 1 && <fieldset style={{ display: "grid", gap: 9, padding: 10, border: "1px solid var(--border)", borderRadius: 6, fontSize: 12 }}>
        <legend>Move scope</legend>
        <label style={{ display: "flex", gap: 7 }}><input type="radio" name={`move-scope-${session.id}`} checked={!includeDescendants} disabled={busy} onChange={() => setIncludeDescendants(false)} />Only this session</label>
        <label style={{ display: "flex", gap: 7 }}><input type="radio" name={`move-scope-${session.id}`} checked={includeDescendants} disabled={busy} onChange={() => setIncludeDescendants(true)} />Entire fork tree ({descendants.length})</label>
        {includeDescendants && <span style={{ fontSize: 11, color: "var(--text-muted)" }}>Includes all descendant conversations, including archived forks and forks in other groups.</span>}
      </fieldset>}
      {error && <div role="alert" style={{ color: "#f87171", fontSize: 12 }}>{error}</div>}
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
        <button type="button" disabled={busy} onClick={() => { setOpen(false); setCreating(true); }} style={buttonStyle}><FolderPlus size={13} />New group</button>
        <button type="button" disabled={busy} style={buttonStyle} onClick={async () => {
          setBusy(true); setError(null);
          try { await changeSessionGroups({ action: "assign", sessionId: session.id, groupId: target || null, includeDescendants }); setOpen(false); }
          catch (error) { setError(error instanceof Error ? error.message : "Could not move session"); }
          finally { setBusy(false); }
        }}>{busy ? "Moving…" : "Move session"}</button>
      </div>
    </GroupDialog>}
    {creating && <SessionGroupEditor projectRoot={projectRoot} sessions={sessions} groups={groups} initialSessionIds={includeDescendants ? descendants.map((item) => item.id) : [session.id]} onClose={() => setCreating(false)} />}
  </>;
}

function GroupSection({ collapseKey, name, count, onEdit, onNewSession, activity, revealKey, query, children }: {
  collapseKey: string; name: string; count: number; onEdit?: () => void; onNewSession?: () => Promise<void>;
  activity: { running: number; replyPending: number }; revealKey?: number; query: string; children: ReactNode;
}) {
  const [collapsed, setCollapsed] = useSessionListCollapse(collapseKey, query);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { if (revealKey !== undefined) setCollapsed(false); }, [revealKey, setCollapsed]);
  return <section aria-label={`Session group: ${name}`}>
    <div style={{ display: "flex", alignItems: "center", gap: 4, padding: "3px 8px", background: "var(--bg-hover)" }}>
      <button type="button" aria-label={`${collapsed ? "Expand" : "Collapse"} group: ${name}`} aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)} style={{ display: "flex", alignItems: "center", gap: 6, flex: 1, minWidth: 0, minHeight: 29, padding: 0, border: 0, background: "none", color: "var(--text-muted)", cursor: "pointer", textAlign: "left", fontSize: 11, fontWeight: 600 }}>
        <ChevronDown size={12} style={{ flexShrink: 0, transform: collapsed ? "rotate(-90deg)" : undefined }} /><Folder size={12} style={{ flexShrink: 0 }} />
        <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{name}</span>
        {activity.running > 0 && <span role="status" aria-label={`${activity.running} running`} title={`${activity.running} running`} style={{ display: "flex", alignItems: "center", gap: 3, color: getProductStatus("running").color }}><CirclePlay size={11} />{activity.running}</span>}
        {activity.replyPending > 0 && <span role="status" aria-label={`${activity.replyPending} awaiting reply`} title={`${activity.replyPending} awaiting reply`} style={{ display: "flex", alignItems: "center", gap: 3, color: getProductStatus("approval").color }}><MessageCircle size={11} />{activity.replyPending}</span>}
        <span title={`${count} sessions`}>{count}</span>
      </button>
      {onNewSession && <button type="button" aria-label={`New session in group: ${name}`} title={creating ? "Creating session…" : "New session in this group"} disabled={creating}
        onClick={async () => { setCreating(true); setError(null); try { await onNewSession(); } catch (error) { setError(error instanceof Error ? error.message : "Could not create session"); } finally { setCreating(false); } }}
        style={{ ...buttonStyle, border: 0, width: 25, padding: 0, opacity: creating ? .5 : 1 }}><Plus size={13} /></button>}
      {onEdit && <button type="button" aria-label={`Edit group: ${name}`} title="Edit group and its sessions" onClick={onEdit} style={{ ...buttonStyle, border: 0, width: 27, padding: 0 }}><Pencil size={12} /></button>}
    </div>
    {error && <div role="alert" style={{ padding: "6px 10px", fontSize: 11, color: "#f87171", overflowWrap: "anywhere" }}>{error}</div>}
    <div hidden={collapsed}>{count ? children : <div style={{ padding: "9px 14px", color: "var(--text-dim)", fontSize: 11 }}>No sessions in this group</div>}</div>
  </section>;
}

export function GroupedSessionList({ sessions, groups, selectedProject, query, reveal, renderSessions, onEdit, onNewSession, activitySessions, runningIds, replyIds, showEmpty = true }: {
  sessions: SessionInfo[]; groups: SessionGroup[]; selectedProject: string | null; query: string;
  activitySessions: SessionInfo[]; runningIds: ReadonlySet<string>; replyIds: ReadonlySet<string>; onNewSession: (group: SessionGroup) => Promise<void>;
  showEmpty?: boolean;
  reveal?: { id: string; key: number } | null; renderSessions: (sessions: SessionInfo[]) => ReactNode; onEdit: (group: SessionGroup) => void;
}) {
  const roots = [...new Set([...sessions.map((session) => session.projectRoot ?? session.cwd),
    ...groups.filter((group) => showEmpty && (!selectedProject || group.projectRoot === selectedProject) && (!query.trim() || group.name.toLowerCase().includes(query.trim().toLowerCase()))).map((group) => group.projectRoot)])];
  return <>{roots.map((root) => {
    const projectSessions = sessions.filter((session) => (session.projectRoot ?? session.cwd) === root);
    const projectGroups = groups.filter((group) => group.projectRoot === root).sort((a, b) => a.name.localeCompare(b.name));
    const ungrouped = projectSessions.filter((session) => !sessionGroupFor(session, projectGroups));
    const activityProject = activitySessions.filter((session) => (session.projectRoot ?? session.cwd) === root);
    return <div key={root} style={{ marginBottom: 6 }}>
      <div style={{ padding: "7px 10px" }}><ProjectIdentity path={root} /></div>
      {projectGroups.map((group) => {
        const members = projectSessions.filter((session) => group.sessionIds.includes(session.id));
        if (!showEmpty && !members.length) return null;
        if (query.trim() && !members.length && !group.name.toLowerCase().includes(query.trim().toLowerCase())) return null;
        return <GroupSection key={group.id} collapseKey={`group:${group.id}`} name={group.name} count={members.length} query={query} onEdit={() => onEdit(group)} onNewSession={() => onNewSession(group)}
          activity={sessionGroupActivity(activityProject.filter((session) => group.sessionIds.includes(session.id)), runningIds, replyIds)}
          revealKey={reveal && group.sessionIds.includes(reveal.id) ? reveal.key : undefined}>
          {renderSessions(members)}
        </GroupSection>;
      })}
      {ungrouped.length > 0 && <GroupSection collapseKey={`ungrouped:${root}`} name="Ungrouped" count={ungrouped.length} query={query}
        activity={sessionGroupActivity(activityProject.filter((session) => !sessionGroupFor(session, projectGroups)), runningIds, replyIds)}
        revealKey={reveal && ungrouped.some((session) => session.id === reveal.id) ? reveal.key : undefined}>{renderSessions(ungrouped)}</GroupSection>}
    </div>;
  })}</>;
}
