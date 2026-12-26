"use client";

import { gitRepositorySelectionFor } from "@/lib/git-repository-selection";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { GitBranch, RefreshCw } from "lucide-react";
import { GIT_OVERVIEW_MAX_PROJECTS, gitOverviewBadges, sortGitOverview, type GitOverviewEntry, type GitOverviewTone } from "@/lib/git-overview-summary";

import type { ProjectWorkspace } from "@/lib/project-workspaces";

const TONE_COLOR: Record<GitOverviewTone, string> = { danger: "var(--status-failed)", warning: "var(--status-git-changes)", accent: "var(--accent)", dim: "var(--text-dim)" };

/**
 * Branch, uncommitted changes and unpushed/unpulled commits of every open
 * project, read when the activity center opens (never fetches). Projects that
 * need attention come first; a row opens Git Review in its project. A project
 * folder that is not a repository shows the repositories inside it.
 */
export function GitOverview({ workspaces, onOpenGit }: { workspaces: ProjectWorkspace[]; onOpenGit: (workspace: ProjectWorkspace) => void }) {
  const scope = useWorkspaceScope();
  const { fetch } = scope;
  const { selectGitRepository } = gitRepositorySelectionFor(scope);

  const [entries, setEntries] = useState<Map<string, GitOverviewEntry> | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const cwds = [...new Set(workspaces.map((workspace) => workspace.cwd))].slice(0, GIT_OVERVIEW_MAX_PROJECTS);
  const cwdKey = cwds.join("\0");
  const requestRef = useRef<AbortController | null>(null);

  // A new read (another project list or Refresh) cancels the one in flight.
  const load = useCallback(async () => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    const { signal } = controller;
    const list = cwdKey ? cwdKey.split("\0") : [];
    if (!list.length) { setEntries(new Map()); setLoading(false); return; }
    setLoading(true);
    try {
      const response = await fetch("/api/git/overview", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cwds: list }), signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json() as { repositories?: GitOverviewEntry[] };
      setEntries(new Map((data.repositories ?? []).map((entry) => [entry.cwd, entry])));
      setFailed(false);
    } catch {
      if (signal.aborted) return;
      setFailed(true);
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [cwdKey, fetch]);

  useEffect(() => {
    void load();
    return () => requestRef.current?.abort();
  }, [load]);

  const rows = sortGitOverview(workspaces.flatMap((workspace): { workspace: ProjectWorkspace; entry: GitOverviewEntry; label: string }[] => {
    const entry = entries?.get(workspace.cwd);
    if (!entry) return [];
    if (entry.nested) return entry.nested.map((nested) => ({ workspace, entry: nested, label: `${workspace.label} / ${nested.relativePath}` }));
    return [{ workspace, entry, label: workspace.label }];
  }));
  // Nothing to say about a set of non-Git projects.
  if (entries && !rows.length && !failed) return null;

  return <section aria-label="Git overview" aria-busy={loading} style={{ display: "grid", gap: 1, marginTop: 4, borderTop: "1px solid var(--border)" }}>
    <header style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 7px 4px" }}>
      <strong style={{ flex: 1, color: "var(--text-muted)", fontSize: 10, textTransform: "uppercase", letterSpacing: ".04em" }}>Git</strong>
      <button type="button" aria-label="Refresh Git overview" title="Refresh (does not fetch from remotes)" disabled={loading} onClick={() => void load()} style={{ width: 22, height: 22, display: "grid", placeItems: "center", padding: 0, border: 0, borderRadius: 5, background: "transparent", color: "var(--text-dim)", cursor: loading ? "default" : "pointer" }}>
        <RefreshCw size={11} aria-hidden="true" style={loading ? { animation: "spin 1s linear infinite" } : undefined} />
      </button>
    </header>
    {failed && <div role="alert" style={{ padding: "4px 7px", color: TONE_COLOR.danger, fontSize: 11 }}>Could not read Git status</div>}
    {!entries && !failed && <div style={{ padding: "4px 7px", color: "var(--text-dim)", fontSize: 11 }}>Reading Git status…</div>}
    {rows.map(({ workspace, entry, label }) => {
      const badges = gitOverviewBadges(entry);
      const branch = entry.branch ?? "detached HEAD";
      return <button key={`${workspace.id}\0${entry.cwd}`} type="button"
        onClick={() => {
          if (entry.cwd !== workspace.cwd) selectGitRepository(workspace.cwd, entry.cwd);
          onOpenGit(workspace);
        }}
        aria-label={`${label} · ${branch} · ${badges.length ? badges.map((badge) => badge.title).join(", ") : "clean"}`}
        title={`${entry.cwd}\nOpen Git Review`}
        style={rowStyle}>
        <GitBranch size={12} aria-hidden="true" style={{ flexShrink: 0, color: "var(--text-dim)" }} />
        <span style={{ minWidth: 0, flex: 1, display: "grid", gap: 2 }}>
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: 600 }}>{label}</span>
          <small style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text-dim)", font: "10px/1.2 var(--font-mono)" }}>{branch}</small>
        </span>
        <span style={{ flexShrink: 0, display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: 4, maxWidth: "55%" }}>
          {badges.length
            ? badges.map((badge) => <small key={badge.label} title={badge.title} style={{ padding: "2px 5px", borderRadius: 4, background: `color-mix(in srgb,${TONE_COLOR[badge.tone]} 14%,transparent)`, color: TONE_COLOR[badge.tone], fontSize: 10, whiteSpace: "nowrap" }}>{badge.label}</small>)
            : <small style={{ color: "var(--text-dim)", fontSize: 10 }}>Clean</small>}
        </span>
      </button>;
    })}
  </section>;
}

const rowStyle: CSSProperties = { width: "100%", minHeight: 40, display: "flex", alignItems: "center", gap: 8, padding: "5px 7px", border: 0, borderRadius: 6, background: "transparent", color: "var(--text)", cursor: "pointer", textAlign: "left", font: "11px/1.3 inherit" };
