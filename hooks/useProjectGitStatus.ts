"use client";

import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useEffect, useMemo, useState } from "react";
import type { ProjectWorkspace } from "@/lib/project-workspaces";
import { GIT_OVERVIEW_MAX_PROJECTS, type GitOverviewEntry } from "@/lib/git-overview-summary";

export interface ProjectGitStatus {
  branch: string | null;
  changedFiles: number;
}

/** Branch and uncommitted-file count per open project, shared by the project rail and the bottom bar. */
export function useProjectGitStatus(workspaces: ProjectWorkspace[], refreshKey?: number): Record<string, ProjectGitStatus> {
  const scope = useWorkspaceScope();
  const { fetch } = scope;

  const [statusById, setStatusById] = useState<Record<string, ProjectGitStatus>>({});
  // Activating a tab updates lastActive and sessionId. Neither changes the
  // repositories, so leave the existing batch and its requests alone.
  const targets = useMemo(() => JSON.stringify(workspaces.map(({ id, cwd }) => ({ id, cwd }))), [workspaces]);
  useEffect(() => {
    type Target = Pick<ProjectWorkspace, "id" | "cwd">;
    const projects: Target[] = JSON.parse(targets);
    let cancelled = false;
    let refreshing = false;
    const mobile = window.matchMedia("(max-width: 768px)").matches;
    const controller = new AbortController();
    const refresh = async () => {
      if (refreshing) return;
      refreshing = true;
      try {
        // Saved projects need their grants restored after a server restart.
        const entries: [string, ProjectGitStatus][] = [];
        for (let offset = 0; offset < projects.length; offset += GIT_OVERVIEW_MAX_PROJECTS) {
          if (cancelled) return;
          const targets = projects.slice(offset, offset + GIT_OVERVIEW_MAX_PROJECTS);
          const validation = await fetch("/api/cwd/validate", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ cwds: targets.map(project => project.cwd) }),
            signal: controller.signal,
            priority: "low",
          } as RequestInit);
          if (!validation.ok) return;
          const { granted } = await validation.json() as { granted?: string[] };
          if (!Array.isArray(granted) || cancelled) return;
          const batch = targets.filter(project => granted.includes(project.cwd));
          if (!batch.length) continue;
          const response = await fetch("/api/git/overview?coalesce=rail", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ cwds: batch.map((workspace) => workspace.cwd) }),
            cache: "no-store",
            signal: controller.signal,
            priority: "low",
          } as RequestInit);
          if (!response.ok) continue;
          const data = await response.json() as { repositories?: GitOverviewEntry[] };
          batch.forEach((workspace, index) => {
            const status = data.repositories?.[index];
            if (status?.isGitRepository && !status.error) entries.push([workspace.id, {
              branch: status.branch,
              changedFiles: status.changed + status.untracked,
            }]);
          });
        }
        if (!cancelled) setStatusById(Object.fromEntries(entries));
      } catch { /* Keep the previous badges until the next refresh. */ }
      finally { refreshing = false; }
    };
    // Leave mobile connections available for the session and its event streams.
    const timer = mobile ? setTimeout(refresh, 2500) : undefined;
    if (!mobile) void refresh();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [targets, refreshKey, fetch]);
  return statusById;
}
