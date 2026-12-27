"use client";

import { useCallback, useEffect, useState } from "react";
import { BottomBarTabs, type BottomBarTab } from "./BottomBarTabs";
import { bottomBarShortcut, bottomBarWorkspace, type BottomBarEntry } from "@/lib/bottom-bar";
import type { ProjectWorkspace } from "@/lib/project-workspaces";
import type { WorkspaceActivity } from "@/lib/rail-activity";
import type { ProjectGitStatus } from "@/hooks/useProjectGitStatus";

interface Props {
  entries: BottomBarEntry[];
  workspaces: ProjectWorkspace[];
  activeId: string | null;
  statusById: Record<string, ProjectGitStatus>;
  activityById: Record<string, WorkspaceActivity>;
  /** Opens the project (reopening it first when it was closed or archived). */
  onSelect: (workspace: ProjectWorkspace) => void | Promise<void>;
  onRemove: (id: string) => void;
  onMove: (sourceId: string, targetId: string, position: "before" | "after") => void;
}

/** Projects the user keeps in reach, above every rail group and pin. */
export function ProjectBottomBar({ entries, workspaces, activeId, statusById, activityById, onSelect, onRemove, onMove }: Props) {
  // Highlight immediately during validation. Only the latest click or
  // keyboard shortcut can clear its own pending highlight.
  const [pending, setPending] = useState<{ id: string } | null>(null);
  const select = useCallback(async (workspace: ProjectWorkspace) => {
    const request = { id: workspace.id };
    setPending(request);
    try { await onSelect(workspace); }
    finally { setPending(current => current === request ? null : current); }
  }, [onSelect]);
  useEffect(() => { setPending(null); }, [activeId]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const index = bottomBarShortcut(event);
      const entry = index === null ? undefined : entries[index];
      if (!entry) return;
      event.preventDefault();
      void select(bottomBarWorkspace(entry, workspaces).workspace);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [entries, workspaces, select]);

  if (!entries.length) return null;
  const items = entries.map((entry) => bottomBarWorkspace(entry, workspaces));
  const tabs = items.map(({ workspace: { id, label, projectRoot }, open }): BottomBarTab => {
    const activity = open ? activityById[id] : undefined;
    return {
      key: id, label, title: projectRoot, working: activity?.working, failed: activity?.failed,
      state: activity?.state ?? "idle", waiting: activity?.approval ?? 0,
      changed: open ? statusById[id]?.changedFiles ?? 0 : 0, open, dimmed: !open,
    };
  });
  const activeKey = pending ? pending.id : items.find(({ workspace, open }) => open && workspace.id === activeId)?.workspace.id ?? null;
  return <BottomBarTabs tabs={tabs} activeKey={activeKey} onRemove={onRemove} onMove={onMove}
    onSelect={(key) => { const item = items.find(({ workspace }) => workspace.id === key); if (item) void select(item.workspace); }} />;
}
