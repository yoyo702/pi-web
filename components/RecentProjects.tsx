"use client";

import { fetchJsonFor } from "@/lib/fetch-json";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useState } from "react";
import { FolderOpen, History } from "lucide-react";
import { parseRecentProjects, RECENT_PROJECTS_STORAGE_KEY, type ProjectWorkspace } from "@/lib/project-workspaces";
import { GroupDialog } from "./SessionGroups";

export function RecentProjects({ workspaces, archivedPaths, onOpen, onSelect, onClose }: {
  workspaces: ProjectWorkspace[]; archivedPaths: ReadonlySet<string>; onOpen(path: string): void | Promise<void>;
  onSelect(workspace: ProjectWorkspace): void; onClose(): void;
}) {
  const scope = useWorkspaceScope();
  const { workspaceStorage } = scope;
  const { fetchJsonWithTimeout } = fetchJsonFor(scope);

  const [recent] = useState(() => {
    try { return parseRecentProjects(workspaceStorage.getItem(RECENT_PROJECTS_STORAGE_KEY)); } catch { return []; }
  });
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const visible = recent.filter((project) => !archivedPaths.has(project.path) && `${project.label}\n${project.path}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  async function open(path: string) {
    setBusy(path); setError(null);
    try {
      const { response, body } = await fetchJsonWithTimeout<{ cwd?: string; error?: string }>("/api/cwd/validate", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cwd: path }),
      });
      if (!response.ok || !body.cwd) throw new Error(body.error || "Project is no longer accessible");
      const known = workspaces.find((workspace) => workspace.projectRoot === path);
      if (known) onSelect(known); else await onOpen(body.cwd);
      onClose();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not open project"); }
    finally { setBusy(null); }
  }
  return <GroupDialog title="Recent projects" busy={busy !== null} onClose={onClose}>
    <div className="project-recents">
      <input data-autofocus type="search" aria-label="Search recent projects" placeholder="Search recent projects…" value={query} onChange={(event) => setQuery(event.target.value)} />
      <div className="project-recents-list">
        {!visible.length && <p>{query.trim() ? "No matching recent projects" : "No recently opened projects"}</p>}
        {visible.map((project) => <button key={project.path} type="button" disabled={busy !== null} onClick={() => void open(project.path)} title={project.path}>
          <History size={16} /><span><strong>{project.label}</strong><small>{project.path}</small></span><small>{busy === project.path ? "Opening…" : workspaces.some((workspace) => workspace.projectRoot === project.path) ? "Open" : <FolderOpen size={14} />}</small>
        </button>)}
      </div>
      {error && <div role="alert" className="project-group-error">{error}</div>}
    </div>
  </GroupDialog>;
}
