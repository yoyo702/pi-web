"use client";
import { projectGroupsFor } from "@/hooks/useProjectGroups";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useId, useState } from "react";
import { ArrowDown, ArrowUp, Folder, Plus } from "lucide-react";
import { PROJECT_GROUP_NAME_MAX, sortProjectGroups, type ProjectGroup } from "@/lib/project-groups";
import { projectLabel, type ProjectWorkspace } from "@/lib/project-workspaces";

import { GroupDialog } from "./SessionGroups";

export function ProjectGroupEditor({ changeProjectGroups: changeOverride, displayPath = value => value, group, groups, workspaces, initialRoot, onClose }: {
  displayPath?: (key: string) => string; changeProjectGroups?: (body: Record<string, unknown>) => Promise<void>; group?: ProjectGroup; groups: ProjectGroup[]; workspaces: ProjectWorkspace[]; initialRoot?: string; onClose(): void;
}) {
  const scope = useWorkspaceScope();
  const { changeProjectGroups: changeLocalGroups } = projectGroupsFor(scope);
  const changeProjectGroups = changeOverride ?? changeLocalGroups;

  const [name, setName] = useState(group?.name ?? "");
  const [selected, setSelected] = useState(() => new Set(group?.projectRoots ?? (initialRoot ? [initialRoot] : [])));
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const membershipId = useId();
  const ordered = sortProjectGroups(groups);
  const position = group ? ordered.findIndex((item) => item.id === group.id) : -1;
  async function move(direction: -1 | 1) {
    const target = ordered[position + direction];
    if (!group || !target) return;
    setBusy(true); setError(null);
    try { await changeProjectGroups({ action: "reorder", sourceId: group.id, targetId: target.id, position: direction < 0 ? "before" : "after" }); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Could not reorder groups"); }
    finally { setBusy(false); }
  }
  const candidates = new Map(workspaces.map((workspace) => [workspace.projectRoot, { path: workspace.projectRoot, label: workspace.label, open: true }]));
  for (const item of groups) for (const path of item.projectRoots) if (!candidates.has(path)) candidates.set(path, { path, label: projectLabel(path), open: false });
  const visible = [...candidates.values()].filter((item) => `${item.label}\n${displayPath(item.path)}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  async function save(remove = false) {
    setBusy(true); setError(null);
    try {
      await changeProjectGroups(remove ? { action: "delete", id: group!.id, revision: group!.revision } : {
        action: "save", name, projectRoots: [...selected], ...(group ? { id: group.id, revision: group.revision } : {}),
      });
      onClose();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not save project group"); }
    finally { setBusy(false); }
  }
  return <GroupDialog title={group ? "Edit project group" : "New project group"} busy={busy} onClose={onClose}>
    <form className="project-group-editor" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <label>Group name<input data-autofocus aria-label="Project group name" maxLength={PROJECT_GROUP_NAME_MAX} disabled={busy} value={name} placeholder="e.g. Work, Personal, Experiments" onChange={(event) => setName(event.target.value)} /></label>
      {group && <div className="project-group-selection"><span aria-live="polite">Position {position + 1} of {ordered.length}</span><button type="button" aria-label="Move group up" title="Move group up" disabled={busy || position <= 0} onClick={() => void move(-1)}><ArrowUp size={14} /></button><button type="button" aria-label="Move group down" title="Move group down" disabled={busy || position < 0 || position >= ordered.length - 1} onClick={() => void move(1)}><ArrowDown size={14} /></button></div>}
      <p>Projects selected here move from their previous group.</p>
      <input type="search" aria-label="Search group projects" placeholder="Search projects or paths…" value={query} onChange={(event) => setQuery(event.target.value)} />
      <div className="project-group-selection"><span>{selected.size} selected</span><button type="button" disabled={busy} onClick={() => setSelected((current) => new Set([...current, ...visible.map((item) => item.path)]))}>Select shown</button><button type="button" disabled={busy} onClick={() => setSelected((current) => new Set([...current].filter((path) => !visible.some((item) => item.path === path))))}>Clear shown</button></div>
      <div className="project-group-candidates">
        {!visible.length && <p>No matching projects</p>}
        {visible.map((item, index) => {
          const previous = groups.find((candidate) => candidate.projectRoots.includes(item.path));
          const willMove = selected.has(item.path) && (!group || previous?.id !== group.id);
          const willUngroup = !!group && previous?.id === group.id && !selected.has(item.path);
          const descriptionId = `${membershipId}-${index}`;
          return <label key={item.path} className="project-group-candidate">
            <input type="checkbox" disabled={busy} aria-label={item.label} aria-describedby={descriptionId} checked={selected.has(item.path)} onChange={() => setSelected((current) => { const next = new Set(current); if (next.has(item.path)) next.delete(item.path); else next.add(item.path); return next; })} />
            <span><strong>{item.label}{!item.open && <small> · Closed</small>}</strong><small title={displayPath(item.path)}>{displayPath(item.path)}</small>
              <span id={descriptionId} className="project-group-membership">
                <span className={`project-group-membership-badge${previous ? " is-grouped" : ""}`} title={previous?.name ?? "Ungrouped"}>Current group: {previous?.name ?? "Ungrouped"}</span>
                {willMove && <small className="project-group-pending-move">Will move to {name.trim() || "new group"} on save</small>}
                {willUngroup && <small className="project-group-pending-move">Will become ungrouped on save</small>}
              </span>
            </span>
          </label>;
        })}
      </div>
      {error && <div role="alert" className="project-group-error">{error}</div>}
      {deleting && <div className="project-group-delete-confirm">Remove “{group?.name}”? Its projects will become ungrouped and stay open.<button type="button" disabled={busy} onClick={() => void save(true)}>Confirm remove group</button><button type="button" disabled={busy} onClick={() => setDeleting(false)}>Keep group</button></div>}
      <footer>{group && <button type="button" disabled={busy} onClick={() => setDeleting(true)}>Remove group</button>}<span /><button type="button" disabled={busy} onClick={onClose}>Cancel</button><button type="submit" className="is-primary" disabled={busy || !name.trim()}>{busy ? "Saving…" : "Save group"}</button></footer>
    </form>
  </GroupDialog>;
}

export function ProjectGroupPicker({ changeProjectGroups: changeOverride, workspace, groups, onClose, onNew }: { changeProjectGroups?: (body: Record<string, unknown>) => Promise<void>; workspace: ProjectWorkspace; groups: ProjectGroup[]; onClose(): void; onNew(): void }) {
  const scope = useWorkspaceScope();
  const { changeProjectGroups: changeLocalGroups } = projectGroupsFor(scope);
  const changeProjectGroups = changeOverride ?? changeLocalGroups;

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = groups.find((group) => group.projectRoots.includes(workspace.projectRoot));
  async function move(groupId: string | null) {
    setBusy(true); setError(null);
    try { await changeProjectGroups({ action: "assign", projectRoot: workspace.projectRoot, groupId }); onClose(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Could not move project"); }
    finally { setBusy(false); }
  }
  return <GroupDialog title={`Move ${workspace.label} to group`} busy={busy} onClose={onClose}>
    <div className="project-group-picker">
      <button data-autofocus type="button" disabled={busy} aria-pressed={!current} onClick={() => void move(null)}><Folder size={15} />Ungrouped{!current && <small>Current</small>}</button>
      {sortProjectGroups(groups).map((group) => <button key={group.id} type="button" disabled={busy} aria-pressed={current?.id === group.id} onClick={() => void move(group.id)}><Folder size={15} />{group.name}{current?.id === group.id && <small>Current</small>}</button>)}
      <button type="button" disabled={busy} onClick={onNew}><Plus size={15} />New project group…</button>
      {error && <div role="alert" className="project-group-error">{error}</div>}
    </div>
  </GroupDialog>;
}
