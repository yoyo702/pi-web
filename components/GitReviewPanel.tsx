"use client";

import { GitJourney } from "./GitJourney";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { workspaceService } from "@/lib/workspace-scope";
import { confirmAction, promptAction } from "@/lib/confirm-action";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  GitBranch,
  GitBranchesResponse,
  GitCommitDetail,
  GitCommitFile,
  GitCommitSummary,
  GitDiffScope,
  GitFileDiffResponse,
  GitFileStatus,
  GitFileStatusKind,
  GitLineAction,
  GitLogResponse,
  GitStatusResponse,
  GitStashEntry,
} from "@/lib/git-types";
import { getFileName, getRelativeFilePath } from "@/lib/file-paths";
import { discardConfirmMessage } from "@/lib/git-discard";
import { SELECT_GIT_REPOSITORY_EVENT, selectedRepositoryStorageKey, type SelectGitRepositoryDetail } from "@/lib/git-repository-selection";
import { DiffView } from "./DiffView";
import { GitLineDiffView } from "./GitLineDiffView";
import { PrecommitChecks } from "./PrecommitChecks";
import { ArrowLeft } from "lucide-react";
import { useIsMobile } from "@/hooks/useIsMobile";

type PanelTab = "changes" | "branch" | "history";

type ChangeGroup = "staged" | "unstaged" | "untracked";

type SelectedChange = {
  file: GitFileStatus;
  scope: ChangeGroup;
};

interface GitRepositoryEntry {
  path: string;
  repositoryRoot: string;
  label: string;
  relativePath: string;
}

/** Per-repository draft key; null for a missing repository so drafts never land on a shared key. */
export function commitDraftStorageKey(repositoryCwd: string | null | undefined): string | null {
  const repository = repositoryCwd?.trim();
  return repository ? `pi-web:git-commit-draft:${encodeURIComponent(repository)}` : null;
}

const TABS: Array<{ key: PanelTab; label: string }> = [
  { key: "changes", label: "Changes" },
  { key: "branch", label: "Branch" },
  { key: "history", label: "History" },
];

const GROUPS: Array<{ key: ChangeGroup; label: string; scope: ChangeGroup }> = [
  { key: "staged", label: "Staged", scope: "staged" },
  { key: "unstaged", label: "Changes", scope: "unstaged" },
  { key: "untracked", label: "Untracked", scope: "untracked" },
];

const STATUS_COLORS: Record<GitFileStatusKind, string> = {
  modified: "#d6a84b",
  added: "#4ade80",
  deleted: "#f87171",
  renamed: "#60a5fa",
  untracked: "#4ade80",
  conflict: "#f87171",
};

const KIND_LETTER: Record<GitFileStatusKind, string> = {
  modified: "M",
  added: "A",
  deleted: "D",
  renamed: "R",
  untracked: "?",
  conflict: "U",
};

function belongsToGroup(file: GitFileStatus, group: ChangeGroup): boolean {
  if (group === "untracked") return file.indexStatus === "?" && file.worktreeStatus === "?";
  if (group === "staged") return file.indexStatus !== " " && file.indexStatus !== "?";
  return file.worktreeStatus !== " " && file.worktreeStatus !== "?";
}

/** The selection, while its file still has changes in the selected group. */
function keepSelection(current: SelectedChange | null, next: GitStatusResponse): SelectedChange | null {
  const file = current && next.files.find((candidate) => candidate.filePath === current.file.filePath);
  return current && file && belongsToGroup(file, current.scope) ? current : null;
}

function statusLetter(file: GitFileStatus, scope: GitDiffScope): string {
  if (scope === "staged") return file.indexStatus;
  if (scope === "unstaged") return file.worktreeStatus;
  return "?";
}

function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("en-GB");
}

function formatRelative(iso: string): string {
  const date = new Date(iso);
  const ms = Date.now() - date.getTime();
  if (Number.isNaN(ms)) return iso;
  const sec = Math.round(ms / 1000);
  if (sec < 60) return "just now";
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.round(hr / 24);
  if (day < 30) return `${day}d ago`;
  return date.toLocaleDateString("en-GB");
}

// A draggable split: tracks one pane's size (px) with min/max clamping and
// localStorage persistence. axis "x" resizes width (col-resize), "y" height.
function useSplit(storageKey: string, defaultSize: number, min: number, max: number, axis: "x" | "y" = "x") {
  const scope = useWorkspaceScope();
  const { workspaceStorage } = scope;

  const [size, setSize] = useState(defaultSize);
  const sizeRef = useRef(defaultSize);
  sizeRef.current = size;
  useEffect(() => {
    const v = Number(workspaceStorage.getItem(storageKey));
    if (Number.isFinite(v) && v > 0) setSize(Math.min(max, Math.max(min, v)));
  }, [storageKey, min, max, workspaceStorage]);
  const onDragStart = useCallback((event: React.MouseEvent) => {
    event.preventDefault();
    const origin = axis === "x" ? event.clientX : event.clientY;
    const startSize = sizeRef.current;
    let latest = startSize;
    const onMove = (ev: MouseEvent) => {
      const pos = axis === "x" ? ev.clientX : ev.clientY;
      latest = Math.min(max, Math.max(min, startSize + (pos - origin)));
      setSize(latest);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") finish();
    };
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", finish);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("blur", finish);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      try { workspaceStorage.setItem(storageKey, String(Math.round(latest))); } catch {}
    };
    document.body.style.cursor = axis === "x" ? "col-resize" : "row-resize";
    document.body.style.userSelect = "none";
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", finish);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("blur", finish);
  }, [axis, max, min, workspaceStorage, storageKey]);
  return { size, onDragStart };
}

export function GitReviewPanel({ target, cwd, refreshKey = 0, onRepoChanged }: { target?: { tab: PanelTab }; cwd: string | null; refreshKey?: number; onRepoChanged?: () => void }) {
  const scope = useWorkspaceScope();
  const { fetch, workspaceStorage } = scope;
  const { loadGitFileDiff } = gitReviewPanelFor(scope);

  const [tab, setTab] = useState<PanelTab>(target?.tab ?? "changes");
  useEffect(() => { if (target) setTab(target.tab); }, [target]);
  const changesSplit = useSplit("pi-git-changes-split", 240, 150, 520);
  const isMobile = useIsMobile();
  const [nonce, setNonce] = useState(0);
  const [status, setStatus] = useState<GitStatusResponse | null>(null);
  const [selected, setSelected] = useState<SelectedChange | null>(null);
  const [diff, setDiff] = useState<GitFileDiffResponse | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  // Bumped to load the selected diff again after the repository changed.
  const [diffNonce, setDiffNonce] = useState(0);
  const loadedDiffKey = useRef<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Read after a confirmation dialog: another write may have started meanwhile.
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const [actionError, setActionError] = useState<string | null>(null);
  const [generatingCommitMessage, setGeneratingCommitMessage] = useState(false);
  const [generationNotice, setGenerationNotice] = useState<string | null>(null);
  const [commitMessage, setCommitMessage] = useState("");
  const [commitDraftSaved, setCommitDraftSaved] = useState(true);
  const [amend, setAmend] = useState(false);
  const [amendTarget, setAmendTarget] = useState<{ shortHash: string; subject: string; pushed: boolean } | null>(null);
  const [draftRepository, setDraftRepository] = useState<string | null>(null);
  const [repositories, setRepositories] = useState<GitRepositoryEntry[]>([]);
  const [selectedRepositoryPath, setSelectedRepositoryPath] = useState<string | null>(null);
  const [repositoriesLoading, setRepositoriesLoading] = useState(false);
  const [repositoriesError, setRepositoriesError] = useState<string | null>(null);
  const repositoryCwd = selectedRepositoryPath;

  useEffect(() => {
    setRepositories([]);
    setSelectedRepositoryPath(null);
    setRepositoriesError(null);
    setStatus(null);
    setSelected(null);
    if (!cwd) return;

    const controller = new AbortController();
    setRepositoriesLoading(true);
    void fetch(`/api/git/repositories?${new URLSearchParams({ cwd })}`, { signal: controller.signal })
      .then(async (response) => {
        const data = await response.json() as { repositories?: GitRepositoryEntry[]; error?: string };
        if (!response.ok) throw new Error(data.error ?? `Failed to discover Git repositories (${response.status})`);
        const next = data.repositories ?? [];
        let storedPath: string | null = null;
        try { storedPath = workspaceStorage.getItem(selectedRepositoryStorageKey(cwd)); } catch { /* storage can be unavailable */ }
        const selectedPath = next.some((repository) => repository.path === storedPath) ? storedPath : next[0]?.path ?? null;
        setRepositories(next);
        setSelectedRepositoryPath(selectedPath);
      })
      .catch((cause: unknown) => {
        if (cause instanceof DOMException && cause.name === "AbortError") return;
        setRepositoriesError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => { if (!controller.signal.aborted) setRepositoriesLoading(false); });
    return () => controller.abort();
  }, [cwd, fetch, workspaceStorage]);

  // The Git overview picks a repository inside this project.
  useEffect(() => {
    const onSelect = (event: Event) => {
      const { workspaceCwd, repositoryPath } = (event as CustomEvent<SelectGitRepositoryDetail>).detail;
      if (workspaceCwd !== cwd || !repositories.some((repository) => repository.path === repositoryPath)) return;
      setSelectedRepositoryPath(repositoryPath);
      setSelected(null);
      setDiff(null);
      setActionError(null);
    };
    window.addEventListener(SELECT_GIT_REPOSITORY_EVENT, onSelect);
    return () => window.removeEventListener(SELECT_GIT_REPOSITORY_EVENT, onSelect);
  }, [cwd, repositories]);

  useEffect(() => {
    if (!cwd || !selectedRepositoryPath) return;
    try { workspaceStorage.setItem(selectedRepositoryStorageKey(cwd), selectedRepositoryPath); } catch { /* storage can be unavailable */ }
  }, [cwd, selectedRepositoryPath, workspaceStorage]);

  useEffect(() => {
    setAmend(false);
    setDraftRepository(repositoryCwd);
    const key = commitDraftStorageKey(repositoryCwd);
    let draft = "";
    if (key) {
      try { draft = workspaceStorage.getItem(key) ?? ""; } catch { /* storage can be unavailable */ }
    }
    setCommitMessage(draft);
  }, [repositoryCwd, workspaceStorage]);

  useEffect(() => {
    // Skip the render where the repository changed but the previous repository's message is still in state.
    const key = draftRepository === repositoryCwd ? commitDraftStorageKey(repositoryCwd) : null;
    if (!key) return;
    try {
      if (commitMessage) workspaceStorage.setItem(key, commitMessage);
      else workspaceStorage.removeItem(key);
      setCommitDraftSaved(true);
    } catch { setCommitDraftSaved(false); }
  }, [commitMessage, draftRepository, repositoryCwd, workspaceStorage]);

  useEffect(() => {
    setAmendTarget(null);
    if (!amend || !repositoryCwd) return;
    const controller = new AbortController();
    void fetch(`/api/git/log?${new URLSearchParams({ cwd: repositoryCwd, limit: "1", headPushed: "1" })}`, { signal: controller.signal })
      .then(async (response) => {
        const data = await response.json() as GitLogResponse & { error?: string };
        if (!response.ok) return;
        const head = data.commits?.[0];
        if (head) setAmendTarget({ shortHash: head.shortHash, subject: head.subject, pushed: data.headPushed === true });
      })
      .catch(() => { /* the label simply stays without the commit summary */ });
    return () => controller.abort();
  }, [amend, fetch, repositoryCwd, status]);

  const loadStatus = useCallback(async () => {
    if (!repositoryCwd) {
      setStatus(null);
      setSelected(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/git/status?${new URLSearchParams({ cwd: repositoryCwd })}`);
      const next = await res.json() as GitStatusResponse & { error?: string };
      if (!res.ok) throw new Error(next.error ?? `Failed to load Git status (${res.status})`);
      setStatus(next);
      setSelected((current) => keepSelection(current, next));
    } catch (cause) {
      setStatus(null);
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [fetch, repositoryCwd]);

  useEffect(() => { void loadStatus(); }, [loadStatus, refreshKey, nonce]);

  useEffect(() => {
    if (!repositoryCwd || !selected) {
      loadedDiffKey.current = null;
      setDiff(null);
      setDiffError(null);
      return;
    }
    const controller = new AbortController();
    // Reloading the file already shown keeps its diff on screen until the new one arrives.
    const key = `${repositoryCwd}\0${selected.file.filePath}\0${selected.scope}`;
    if (loadedDiffKey.current !== key) {
      loadedDiffKey.current = key;
      setLoadingDiff(true);
      setDiff(null);
      setDiffError(null);
    }
    const params = new URLSearchParams({ cwd: repositoryCwd, path: selected.file.filePath, scope: selected.scope });
    void loadGitFileDiff(`/api/git/diff?${params}`, controller.signal)
      .then((next) => {
        setDiff(next);
        setDiffError(null);
      })
      .catch((cause: unknown) => {
        if (cause instanceof DOMException && cause.name === "AbortError") return;
        setDiff(null);
        setDiffError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => { if (!controller.signal.aborted) setLoadingDiff(false); });
    return () => controller.abort();
  }, [repositoryCwd, selected, refreshKey, nonce, diffNonce, loadGitFileDiff]);

  const grouped = useMemo(() => new Map(GROUPS.map((group) => [
    group.key,
    status?.files.filter((file) => belongsToGroup(file, group.key)) ?? [],
  ])), [status]);

  const refresh = useCallback(() => setNonce((value) => value + 1), []);

  const runWrite = useCallback(async (url: string, payload: Record<string, unknown>) => {
    if (!repositoryCwd) return false;
    setBusy(true);
    setActionError(null);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: repositoryCwd, ...payload }),
      });
      const next = await res.json() as GitStatusResponse & { error?: string };
      if (!res.ok) throw new Error(next.error ?? `Action failed (${res.status})`);
      setStatus(next);
      setSelected((current) => keepSelection(current, next));
      onRepoChanged?.();
      return true;
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally {
      setBusy(false);
      setDiffNonce((value) => value + 1);
    }
  }, [repositoryCwd, fetch, onRepoChanged]);

  const stage = useCallback((paths: string[]) => { if (paths.length) void runWrite("/api/git/stage", { paths }); }, [runWrite]);
  const unstage = useCallback((paths: string[]) => { if (paths.length) void runWrite("/api/git/unstage", { paths }); }, [runWrite]);
  const applyLines = useCallback((action: GitLineAction, lineIds: number[]) => {
    if (!selected || !diff?.fingerprint) return;
    void runWrite("/api/git/lines", { path: selected.file.filePath, scope: selected.scope, action, fingerprint: diff.fingerprint, lineIds });
  }, [diff, runWrite, selected]);
  const discard = useCallback(async (files: GitFileStatus[]) => {
    if (!files.length) return;
    if (await confirmAction(discardConfirmMessage(files)) && !busyRef.current) {
      void runWrite("/api/git/discard", { paths: files.map((file) => file.filePath) });
    }
  }, [runWrite]);
  const commit = useCallback(async () => {
    const message = commitMessage.trim();
    if (!message) return;
    if (await runWrite("/api/git/commit", { message, amend })) {
      setCommitMessage("");
      setAmend(false);
      setGenerationNotice(null);
    }
  }, [amend, commitMessage, runWrite]);
  const generateCommitMessage = useCallback(async () => {
    if (!repositoryCwd || generatingCommitMessage) return;
    setGeneratingCommitMessage(true);
    setActionError(null);
    setGenerationNotice(null);
    try {
      const res = await fetch("/api/git/commit-message", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: repositoryCwd }),
      });
      const next = await res.json() as { error?: string; message?: string; provider?: string; modelId?: string; truncated?: boolean };
      if (!res.ok || !next.message) throw new Error(next.error ?? `Could not generate a commit message (${res.status})`);
      setCommitMessage(next.message);
      setGenerationNotice(`Generated with ${next.provider}/${next.modelId}${next.truncated ? " from a truncated diff" : ""}. Review or edit it before committing.`);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setGeneratingCommitMessage(false);
    }
  }, [repositoryCwd, generatingCommitMessage, fetch]);
  const syncRemote = useCallback(async (action: "fetch" | "pull" | "push" | "publish") => {
    if (action !== "fetch" && action !== "publish" && !status?.upstream) return;
    const target = status?.upstream ?? "the default remote";
    if (action === "pull" && !await confirmAction(
      `Pull ${target} into ${status?.branch ?? "the current branch"}?\n\n` +
      "Only fast-forward updates are allowed. The operation will stop rather than create a merge commit or rebase.",
    )) return;
    if (action === "push" && !await confirmAction(
      `Push ${status?.branch ?? "the current branch"} to ${target}?`,
    )) return;
    if (action === "publish" && !await confirmAction(
      `Publish ${status?.branch ?? "the current branch"} to the default remote and set its upstream?\n\n` +
      "This creates or updates the remote branch, but never force-pushes.",
    )) return;
    if (busyRef.current) return;
    if (await runWrite("/api/git/sync", { action })) refresh();
  }, [refresh, runWrite, status]);
  if (!cwd) {
    return <EmptyState title="No workspace selected" detail="Select a project to review its Git changes." />;
  }

  const repoRoot = status?.repositoryRoot ?? repositoryCwd ?? cwd;
  const showAheadBehind = status?.upstream != null;
  const canPublish = Boolean(status?.branch && !status.upstream && (status.remotes?.length ?? 0) > 0);

  return (
    <div style={{ height: "100%", minWidth: 0, display: "flex", flexDirection: "column" }}>
      <header style={{ padding: "14px 16px 0", borderBottom: "1px solid var(--border)", flexShrink: 0 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <div style={{ fontWeight: 650, fontSize: 14 }}>Git Review</div>
          <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
            <button type="button" onClick={() => void syncRemote("fetch")} disabled={busy} title="Fetch remote updates and prune deleted remote branches" style={{ ...syncButtonStyle, opacity: busy ? 0.5 : 1 }}>Fetch</button>
            <button
              type="button"
              onClick={() => void syncRemote("pull")}
              disabled={busy || !showAheadBehind}
              title={!showAheadBehind ? "Current branch has no upstream" : "Pull using fast-forward only"}
              style={{ ...syncButtonStyle, opacity: busy || !showAheadBehind ? 0.5 : 1 }}
            >↓ Pull</button>
            <button
              type="button"
              onClick={() => void syncRemote(canPublish ? "publish" : "push")}
              disabled={busy || (!showAheadBehind && !canPublish)}
              title={canPublish
                ? `Publish ${status?.branch} to the default remote and set its upstream`
                : (!showAheadBehind ? "Current branch has no upstream or configured remote" : "Push current branch to its upstream")}
              style={{ ...syncButtonStyle, opacity: busy || (!showAheadBehind && !canPublish) ? 0.5 : 1 }}
            >{canPublish ? "↑ Publish" : "↑ Push"}</button>
            <button type="button" onClick={refresh} disabled={loading || busy} title={loading ? "Refreshing…" : "Refresh local Git status"} aria-label="Refresh" style={{ ...iconButtonStyle, opacity: loading || busy ? 0.5 : 1 }}>↻</button>
          </div>
        </div>
        <div title={repoRoot} style={{ marginTop: 4, color: "var(--text-dim)", fontFamily: "var(--font-mono)", fontSize: 11, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {repoRoot}
        </div>
        {repositories.length > 1 && (
          <label style={{ marginTop: 9, display: "flex", alignItems: "center", gap: 8, color: "var(--text-muted)", fontSize: 11 }}>
            <span style={{ flexShrink: 0 }}>Repository</span>
            <select
              aria-label="Git repository"
              value={repositoryCwd ?? ""}
              onChange={(event) => {
                setSelectedRepositoryPath(event.target.value);
                setSelected(null);
                setDiff(null);
                setActionError(null);
              }}
              style={{ minWidth: 0, flex: 1, height: 27, padding: "0 7px", border: "1px solid var(--border)", borderRadius: 5, outline: 0, background: "var(--bg)", color: "var(--text)", font: "11px/1 var(--font-mono)" }}
            >
              {repositories.map((repository) => <option key={repository.path} value={repository.path}>{repository.label}</option>)}
            </select>
          </label>
        )}
        <div style={{ marginTop: 10, display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
          <Badge label={status?.branch ?? "Detached HEAD"} />
          {showAheadBehind && <Badge label={`↔ ${status?.upstream}`} title="Tracked remote branch" />}
          {showAheadBehind && <Badge label={`↑ ${status?.ahead ?? 0}`} title={`${status?.ahead ?? 0} ahead of ${status?.upstream}`} />}
          {showAheadBehind && <Badge label={`↓ ${status?.behind ?? 0}`} title={`${status?.behind ?? 0} behind ${status?.upstream}`} />}
          {GROUPS.map((group) => <Badge key={group.key} label={`${group.label} ${grouped.get(group.key)?.length ?? 0}`} />)}
          {actionError && <span role="alert" style={{ color: STATUS_COLORS.deleted, fontSize: 11, overflowWrap: "anywhere" }}>{actionError}</span>}
        </div>
        {status?.isGitRepository && repoRoot && <GitJourney key={JSON.stringify([repoRoot,status.branch])} cwd={repoRoot} status={status}/>}
        <div style={{ marginTop: 10, display: "flex", gap: 4 }}>
          {TABS.map((entry) => {
            const active = tab === entry.key;
            return (
              <button
                key={entry.key}
                type="button"
                onClick={() => setTab(entry.key)}
                title={{ changes: "Review and stage working-tree changes", branch: "Create, switch, or delete branches", history: "Browse commit history and diffs" }[entry.key]}
                aria-pressed={active}
                style={{
                  border: "none",
                  background: "transparent",
                  color: active ? "var(--text)" : "var(--text-muted)",
                  fontSize: 12,
                  fontWeight: active ? 650 : 500,
                  padding: "6px 10px",
                  cursor: "pointer",
                  borderBottom: active ? "2px solid var(--accent)" : "2px solid transparent",
                }}
              >
                {entry.label}
              </button>
            );
          })}
        </div>
      </header>

      {repositoriesError ? (
        <EmptyState title="Unable to discover Git repositories" detail={repositoriesError} />
      ) : repositoriesLoading ? (
        <EmptyState title="Finding Git repositories…" />
      ) : repositories.length === 0 ? (
        <EmptyState title="No Git repositories found" detail={cwd} />
      ) : error ? (
        <EmptyState title="Unable to load Git status" detail={error} action={refresh} />
      ) : status && !status.isGitRepository ? (
        <EmptyState title="This folder is not a Git repository" detail={repositoryCwd ?? cwd} />
      ) : tab === "history" ? (
        <HistoryView cwd={repositoryCwd!} refreshToken={refreshKey + nonce} onChanged={refresh} />
      ) : tab === "branch" ? (
        <BranchView cwd={repositoryCwd!} refreshToken={refreshKey + nonce} onChanged={refresh} hasUncommittedChanges={(status?.files.length ?? 0) > 0} />
      ) : !status ? (
        <EmptyState title="Loading Git changes…" />
      ) : (
        <div style={{ minHeight: 0, flex: 1, display: "flex", flexDirection: "column" }}>
          <div style={{ minHeight: 0, flex: 1, display: "flex", flexDirection: isMobile ? "column" : "row" }}>
            {(!isMobile || !selected) && (
              <aside style={{ width: isMobile ? "100%" : changesSplit.size, flexShrink: isMobile ? undefined : 0, flex: isMobile ? 1 : undefined, minHeight: isMobile ? 0 : undefined, overflow: "auto", borderRight: isMobile ? "none" : "1px solid var(--border)", borderBottom: isMobile ? "1px solid var(--border)" : "none", padding: "8px 6px" }}>
                {GROUPS.map((group) => {
                  const files = grouped.get(group.key) ?? [];
                  if (files.length === 0) return null;
                  const paths = files.map((file) => file.filePath);
                  const staged = group.key === "staged";
                  return (
                    <section key={group.key} style={{ marginBottom: 12 }}>
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "5px 8px" }}>
                        <span style={{ color: "var(--text-muted)", fontSize: 11, fontWeight: 700, textTransform: "uppercase", letterSpacing: ".04em" }}>
                          {group.label} <span style={{ color: "var(--text-dim)" }}>{files.length}</span>
                        </span>
                        <span style={{ display: "flex", gap: 2 }}>
                          {staged ? (
                            <button type="button" onClick={() => unstage(paths)} disabled={busy} title="Unstage every file in this group" style={writeButtonStyle}>−</button>
                          ) : (
                            <>
                              <button type="button" onClick={() => stage(paths)} disabled={busy} title="Stage every file in this group for the next commit" style={writeButtonStyle}>+</button>
                              <button type="button" onClick={() => discard(files)} disabled={busy} title="Discard every file in this group (saved as a Git stash)" style={writeButtonStyle}>⨯</button>
                            </>
                          )}
                        </span>
                      </div>
                      {files.map((file) => {
                        const isSelected = selected?.file.filePath === file.filePath && selected.scope === group.scope;
                        return (
                          <div key={`${group.key}:${file.filePath}`} style={{ display: "flex", alignItems: "center", borderRadius: 4, background: isSelected ? "var(--bg-selected)" : "transparent", minWidth: 0 }}>
                            <button type="button" onClick={() => setSelected({ file, scope: group.scope })} title={`View diff: ${file.filePath}`} style={{ ...fileButtonStyle, background: "transparent", flex: 1 }}>
                              <span style={{ width: 14, flexShrink: 0, fontFamily: "var(--font-mono)", fontWeight: 700, color: STATUS_COLORS[file.status] }}>{statusLetter(file, group.scope)}</span>
                              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{getRelativeFilePath(file.filePath, repoRoot)}</span>
                            </button>
                            <span style={{ display: "flex", gap: 2, flexShrink: 0, paddingRight: 4 }}>
                              {staged ? (
                                <button type="button" onClick={() => unstage([file.filePath])} disabled={busy} title="Remove this file from the next commit" style={writeButtonStyle}>−</button>
                              ) : (
                                <>
                                  <button type="button" onClick={() => stage([file.filePath])} disabled={busy} title="Add this file to the next commit" style={writeButtonStyle}>+</button>
                                  <button type="button" onClick={() => discard([file])} disabled={busy} title="Discard this file's changes (saved as a Git stash)" style={writeButtonStyle}>⨯</button>
                                </>
                              )}
                            </span>
                          </div>
                        );
                      })}
                    </section>
                  );
                })}
                {status.files.length === 0 && <div style={{ padding: 14, color: "var(--text-dim)", fontSize: 12 }}>Working tree clean</div>}
              </aside>
            )}
            {!isMobile && <div className="resize-handle" onMouseDown={changesSplit.onDragStart} role="separator" aria-orientation="vertical" title="Drag to resize" />}
            {(!isMobile || selected) && (
              <main style={{ minWidth: 0, flex: 1, overflow: "auto" }}>
                {isMobile && selected && (
                  <button
                    type="button"
                    onClick={() => setSelected(null)}
                    style={{ display: "flex", alignItems: "center", gap: 6, margin: 8, padding: "6px 10px", border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg-hover)", color: "var(--text)", cursor: "pointer", fontSize: 12 }}
                  >
                    <ArrowLeft size={14} />Back to changes
                  </button>
                )}
                {!selected ? (
                  <EmptyState title={status.files.length ? "Select a changed file" : "No uncommitted changes"} detail={status.files.length ? "Choose a file from the change list to inspect its diff." : "Changes made by you or the agent will appear here."} />
                ) : loadingDiff ? (
                  <EmptyState title="Loading diff…" />
                ) : diff?.supported && diff.patch ? (
                  <div>
                    <div style={{ padding: "10px 14px", borderBottom: "1px solid var(--border)", fontFamily: "var(--font-mono)", fontSize: 12, color: "var(--text-muted)" }}>
                      {getFileName(selected.file.filePath)}
                    </div>
                    {diff.fingerprint ? (
                      <GitLineDiffView key={diff.fingerprint} patch={diff.patch} scope={selected.scope} fileLabel={getFileName(selected.file.filePath)} busy={busy} onApply={applyLines} />
                    ) : (
                      <DiffView patch={diff.patch} />
                    )}
                  </div>
                ) : diffError ? (
                  <EmptyState title="Could not load diff" detail={diffError} action={() => {
                    // Force the effect to treat this as a fresh load (shows
                    // "Loading diff…" and clears the stale error) instead of
                    // silently retrying in the background.
                    loadedDiffKey.current = null;
                    setDiffNonce((n) => n + 1);
                  }} />
                ) : (
                  <EmptyState title="Diff unavailable" detail="This file may be binary, too large, or unchanged in this review group." />
                )}
              </main>
            )}
          </div>
          <div style={{ flexShrink: 0, borderTop: "1px solid var(--border)", padding: "8px 10px", display: "flex", flexDirection: "column", gap: 6 }}>
            <PrecommitChecks
              cwd={repositoryCwd!}
              repoRoot={repoRoot}
              stagedCount={grouped.get("staged")?.length ?? 0}
              statusVersion={status}
              onOpenFile={(relativePath) => {
                const file = grouped.get("staged")?.find((candidate) => getRelativeFilePath(candidate.filePath, repoRoot) === relativePath);
                if (file) setSelected({ file, scope: "staged" });
              }}
            />
            <textarea
              value={commitMessage}
              data-unsaved={(!commitDraftSaved && commitMessage !== "") || undefined}
              onChange={(event) => setCommitMessage(event.target.value)}
              onKeyDown={(event) => { if ((event.metaKey || event.ctrlKey) && event.key === "Enter") void commit(); }}
              placeholder="Commit message (⌘/Ctrl+Enter)"
              rows={2}
              style={{ width: "100%", resize: "vertical", boxSizing: "border-box", padding: "6px 8px", background: "var(--bg-panel)", border: "1px solid var(--border)", borderRadius: 4, color: "var(--text)", fontFamily: "var(--font-mono)", fontSize: 12 }}
            />
            {generationNotice && <div style={{ color: "var(--text-dim)", fontSize: 11 }}>{generationNotice}</div>}
            <label style={{ display: "flex", alignItems: "center", gap: 5, color: "var(--text-dim)", fontSize: 11 }}>
              <input type="checkbox" checked={amend} onChange={(event) => setAmend(event.target.checked)} aria-label="Amend previous commit" />
              Amend previous commit
              {amend && amendTarget && (
                <span data-testid="amend-target" title={`${amendTarget.shortHash} ${amendTarget.subject}`} style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  : <code style={{ fontFamily: "var(--font-mono)" }}>{amendTarget.shortHash}</code> {amendTarget.subject}
                </span>
              )}
            </label>
            {amend && amendTarget?.pushed && (
              <div data-testid="amend-pushed-warning" role="status" style={{ color: "var(--status-approval)", fontSize: 11 }}>
                This commit is already pushed. Amending rewrites history and will need a force push.
              </div>
            )}
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <span style={{ color: "var(--text-dim)", fontSize: 11 }}>{grouped.get("staged")?.length ?? 0} staged</span>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <button
                  type="button"
                  onClick={() => void generateCommitMessage()}
                  disabled={busy || generatingCommitMessage || (grouped.get("staged")?.length ?? 0) === 0}
                  title="Use the configured default Pi model to draft a commit message from staged changes. You can edit it before committing."
                  aria-busy={generatingCommitMessage}
                  style={{ border: "1px solid var(--border)", borderRadius: 4, padding: "5px 9px", fontSize: 12, fontWeight: 600, cursor: "pointer", background: "var(--bg-panel)", color: "var(--text-muted)", opacity: busy || generatingCommitMessage || (grouped.get("staged")?.length ?? 0) === 0 ? 0.5 : 1 }}
                >
                  {generatingCommitMessage ? "Generating…" : "✨ Generate"}
                </button>
                <button
                  type="button"
                  onClick={() => void commit()}
                  title={amend ? "Amend the previous commit with this message" : "Create a commit from all staged changes"}
                  disabled={busy || generatingCommitMessage || !commitMessage.trim() || (!amend && (grouped.get("staged")?.length ?? 0) === 0)}
                  style={{ border: "1px solid var(--border)", borderRadius: 4, padding: "5px 14px", fontSize: 12, fontWeight: 600, cursor: "pointer", background: "var(--bg-panel)", color: "var(--accent)", opacity: busy || generatingCommitMessage || !commitMessage.trim() || (!amend && (grouped.get("staged")?.length ?? 0) === 0) ? 0.5 : 1 }}
                >
                  {amend ? "Amend" : "Commit"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function BranchView({ cwd, refreshToken, onChanged, hasUncommittedChanges }: { cwd: string; refreshToken: number; onChanged: () => void; hasUncommittedChanges: boolean }) {
  const scope = useWorkspaceScope();
  const { fetch } = scope;

  const [data, setData] = useState<GitBranchesResponse | null>(null);
  const [, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Read after a confirmation dialog: another write may have started meanwhile.
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [showRemotes, setShowRemotes] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/git/branches?${new URLSearchParams({ cwd })}`);
      const next = await res.json() as GitBranchesResponse & { error?: string };
      if (!res.ok) throw new Error(next.error ?? `Failed to load branches (${res.status})`);
      setData(next);
    } catch (cause) {
      setData(null);
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [cwd, fetch]);

  useEffect(() => { void load(); }, [load, refreshToken]);

  const mutate = useCallback(async (payload: Record<string, unknown>) => {
    // Not only with the next render: a second Enter can come before it.
    busyRef.current = true;
    setBusy(true);
    setActionError(null);
    try {
      const res = await fetch("/api/git/branches", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd, ...payload }),
      });
      const next = await res.json() as GitBranchesResponse & { error?: string };
      if (!res.ok) throw new Error(next.error ?? `Action failed (${res.status})`);
      setData(next);
      onChanged();
      return true;
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally {
      // The question about a forced delete may come before the next render.
      busyRef.current = false;
      setBusy(false);
    }
  }, [cwd, fetch, onChanged]);

  const submitCreate = useCallback(async () => {
    const name = newName.trim();
    if (!name || busyRef.current) return;
    if (await mutate({ action: "create", name })) {
      setNewName("");
      setCreating(false);
    }
  }, [newName, mutate]);

  const checkout = useCallback(async (name: string) => {
    const warning = hasUncommittedChanges
      ? "You have uncommitted changes.\n\nSwitching branches will carry them into the target branch, or fail if they conflict. Consider committing, stashing, or discarding them first.\n\n"
      : "Your working tree is clean.\n\n";
    if (!await confirmAction(`${warning}Switch to "${name}"?`) || busyRef.current) return;
    void mutate({ action: "checkout", name });
  }, [hasUncommittedChanges, mutate]);

  if (error) return <EmptyState title="Unable to load branches" detail={error} action={load} />;
  if (!data) return <EmptyState title="Loading branches…" />;
  if (!data.isGitRepository) return <EmptyState title="Not a Git repository" />;

  return (
    <div style={{ minHeight: 0, flex: 1, overflow: "auto", padding: "8px 6px" }}>
      {actionError && (
        <div style={{ margin: "0 6px 8px", padding: "6px 8px", border: "1px solid var(--border)", borderRadius: 4, color: STATUS_COLORS.deleted, fontSize: 11, overflowWrap: "anywhere" }}>{actionError}</div>
      )}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "0 8px 6px" }}>
        <div style={{ color: "var(--text-muted)", fontSize: 11, fontWeight: 700, textTransform: "uppercase", letterSpacing: ".04em" }}>
          Local <span style={{ color: "var(--text-dim)" }}>{data.local.length}</span>
        </div>
        <button type="button" onClick={() => { setCreating((value) => !value); setActionError(null); }} disabled={busy} title="Create a new local branch" style={{ ...iconButtonStyle, width: "auto", padding: "2px 8px", fontSize: 12 }}>+ New</button>
      </div>
      {creating && (
        <div style={{ display: "flex", gap: 6, padding: "0 8px 8px" }}>
          <input
            autoFocus
            value={newName}
            onChange={(event) => setNewName(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Enter") void submitCreate(); if (event.key === "Escape") setCreating(false); }}
            placeholder="new-branch-name"
            style={{ flex: 1, minWidth: 0, padding: "5px 8px", background: "var(--bg-panel)", border: "1px solid var(--border)", borderRadius: 4, color: "var(--text)", fontFamily: "var(--font-mono)", fontSize: 12 }}
          />
          <button type="button" onClick={() => void submitCreate()} disabled={busy || !newName.trim()} title="Create the branch with this name" style={{ ...iconButtonStyle, width: "auto", padding: "2px 10px", fontSize: 12, color: "var(--accent)" }}>Create</button>
        </div>
      )}
      {data.local.map((branch) => (
        <BranchRow
          key={branch.name}
          branch={branch}
          busy={busy}
          onCheckout={() => checkout(branch.name)}
          onDelete={async () => {
            if (await confirmAction(`Delete branch "${branch.name}"?`) && !busyRef.current) {
              const deleted = await mutate({ action: "delete", name: branch.name });
              if (!deleted && await confirmAction(`"${branch.name}" is not fully merged. Force delete?`) && !busyRef.current) {
                void mutate({ action: "delete", name: branch.name, force: true });
              }
            }
          }}
        />
      ))}

      {data.remotes.length > 0 && (
        <div style={{ marginTop: 10 }}>
          <button type="button" onClick={() => setShowRemotes((value) => !value)} title={showRemotes ? "Hide remote branches" : "Show remote branches"} style={{ width: "100%", display: "flex", alignItems: "center", gap: 6, border: "none", background: "transparent", cursor: "pointer", padding: "5px 8px", color: "var(--text-muted)", fontSize: 11, fontWeight: 700, textTransform: "uppercase", letterSpacing: ".04em" }}>
            <span style={{ fontSize: 10 }}>{showRemotes ? "▾" : "▸"}</span>
            Remote <span style={{ color: "var(--text-dim)" }}>{data.remotes.length}</span>
          </button>
          {showRemotes && data.remotes.map((branch) => (
            <BranchRow
              key={branch.name}
              branch={branch}
              busy={busy}
              onCheckout={() => checkout(branch.name.replace(/^[^/]+\//, ""))}
            />
          ))}
        </div>
      )}
      <StashView cwd={cwd} refreshToken={refreshToken} onChanged={onChanged} hasUncommittedChanges={hasUncommittedChanges} />
    </div>
  );
}
function StashView({ cwd, refreshToken, onChanged, hasUncommittedChanges }: { cwd: string; refreshToken: number; onChanged: () => void; hasUncommittedChanges: boolean }) {
  const scope = useWorkspaceScope();
  const { fetch } = scope;

  const [stashes, setStashes] = useState<GitStashEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  // Read after a confirmation dialog: another write may have started meanwhile.
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`/api/git/stash?${new URLSearchParams({ cwd })}`);
      const next = await res.json() as { stashes?: GitStashEntry[]; error?: string };
      if (!res.ok) throw new Error(next.error ?? `Failed to load stashes (${res.status})`);
      setStashes(next.stashes ?? []);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [cwd, fetch]);
  useEffect(() => { void load(); }, [load, refreshToken]);
  const mutate = useCallback(async (action: "save" | "apply" | "pop" | "drop", index?: number, message?: string) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/git/stash", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd, action, index, message }),
      });
      const next = await res.json() as { error?: string };
      if (!res.ok) throw new Error(next.error ?? `Stash action failed (${res.status})`);
      await load();
      onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      // A conflict can leave partial worktree changes even though Git returns an error.
      onChanged();
    } finally {
      setBusy(false);
    }
  }, [cwd, fetch, load, onChanged]);
  const save = useCallback(async () => {
    const message = await promptAction("Optional stash message (leave blank for Git's default):");
    if (message === null || busyRef.current) return;
    void mutate("save", undefined, message);
  }, [mutate]);
  return (
    <section style={{ marginTop: 14, borderTop: "1px solid var(--border)", padding: "10px 8px 0" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <div style={{ color: "var(--text-muted)", fontSize: 11, fontWeight: 700, textTransform: "uppercase", letterSpacing: ".04em" }}>
          Stashes <span style={{ color: "var(--text-dim)" }}>{stashes.length}</span>
        </div>
        <button type="button" onClick={save} disabled={busy || !hasUncommittedChanges} title={hasUncommittedChanges ? "Save tracked, staged, and untracked changes, then clean the worktree" : "No local changes to stash"} style={{ ...iconButtonStyle, width: "auto", padding: "2px 8px", fontSize: 12, opacity: busy || !hasUncommittedChanges ? 0.5 : 1 }}>Stash changes</button>
      </div>
      {error && <div role="alert" style={{ marginTop: 6, color: STATUS_COLORS.deleted, fontSize: 11, overflowWrap: "anywhere" }}>{error}</div>}
      {loading ? <div style={{ padding: "8px 0", color: "var(--text-dim)", fontSize: 11 }}>Loading stashes…</div> : stashes.length === 0 ? (
        <div style={{ padding: "8px 0", color: "var(--text-dim)", fontSize: 11 }}>No saved stashes</div>
      ) : stashes.map((stash) => (
        <div key={stash.ref} style={{ display: "flex", alignItems: "center", gap: 5, padding: "6px 0", borderBottom: "1px solid var(--border)", minWidth: 0 }}>
          <div title={stash.message} style={{ minWidth: 0, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text-muted)", fontFamily: "var(--font-mono)", fontSize: 11 }}>{stash.ref}: {stash.message}</div>
          <button type="button" disabled={busy} onClick={async () => { if (await confirmAction(`Apply ${stash.ref}? The stash will be kept.`) && !busyRef.current) void mutate("apply", stash.index); }} title="Apply this stash to the worktree but keep the saved stash" style={stashButtonStyle}>Apply</button>
          <button type="button" disabled={busy} onClick={async () => { if (await confirmAction(`Pop ${stash.ref}? This applies it and then removes the saved stash.`) && !busyRef.current) void mutate("pop", stash.index); }} title="Apply this stash and remove it if Git succeeds" style={stashButtonStyle}>Pop</button>
          <button type="button" disabled={busy} onClick={async () => { if (await confirmAction(`Drop ${stash.ref}? This permanently deletes the saved stash.`) && !busyRef.current) void mutate("drop", stash.index); }} title="Permanently delete this saved stash" style={{ ...stashButtonStyle, color: STATUS_COLORS.deleted }}>Drop</button>
        </div>
      ))}
    </section>
  );
}

function BranchRow({ branch, busy, onCheckout, onDelete }: {
  branch: GitBranch;
  busy: boolean;
  onCheckout: () => void;
  onDelete?: () => void;
}) {
  const tracking = [
    branch.ahead ? `↑${branch.ahead}` : null,
    branch.behind ? `↓${branch.behind}` : null,
  ].filter(Boolean).join(" ");
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 6, borderRadius: 4, padding: "4px 8px", background: branch.current ? "var(--bg-selected)" : "transparent", minWidth: 0 }}>
      <span style={{ width: 10, flexShrink: 0, color: "var(--accent)", fontWeight: 700 }}>{branch.current ? "✔" : ""}</span>
      <button
        type="button"
        onClick={onCheckout}
        disabled={busy || branch.current}
        title={branch.current ? `Current branch: ${branch.name}` : `Switch to ${branch.name}${branch.upstream ? ` (tracks ${branch.upstream})` : ""}`}
        style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 1, border: "none", background: "transparent", cursor: busy || branch.current ? "default" : "pointer", padding: 0, textAlign: "left", color: "var(--text)" }}
      >
        <span style={{ maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 12, fontFamily: "var(--font-mono)" }}>{branch.name}</span>
        {branch.subject && <span style={{ maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 10.5, color: "var(--text-dim)" }}>{branch.subject}</span>}
      </button>
      {tracking && <span style={{ flexShrink: 0, fontFamily: "var(--font-mono)", fontSize: 10.5, color: "var(--text-muted)" }}>{tracking}</span>}
      {onDelete && !branch.current && (
        <button type="button" onClick={onDelete} disabled={busy} title={`Delete local branch ${branch.name} (confirmation required)`} style={{ ...iconButtonStyle, width: 20, height: 20, fontSize: 13, flexShrink: 0 }}>⨯</button>
      )}
    </div>
  );
}

// --- Commit graph (railroad) rendering ---------------------------------------
// Lightweight lane-assignment + SVG renderer, in place of a heavy dependency
// like @gitgraph/react, so it follows the theme and the existing list.
const LANE_COLORS = ["#4ea1ff", "#4ade80", "#d6a84b", "#c678dd", "#f472b6", "#2dd4bf", "#f87171", "#a3e635"];
const laneColor = (col: number) => LANE_COLORS[((col % LANE_COLORS.length) + LANE_COLORS.length) % LANE_COLORS.length];
const GRAPH_COL_W = 14;
const GRAPH_ROW_H = 46;

interface GraphSeg { c1: number; t1: number; c2: number; t2: number; color: string }
interface GraphRow { nodeCol: number; nodeColor: string; isMerge: boolean; segs: GraphSeg[] }

function computeCommitGraph(commits: GitCommitSummary[]): { rows: GraphRow[]; width: number } {
  const lanes: (string | null)[] = []; // per column: hash the lane is heading toward
  const colors: string[] = [];
  const rows: GraphRow[] = [];
  let width = 1;
  const takeFreeCol = () => {
    const i = lanes.indexOf(null);
    if (i !== -1) return i;
    lanes.push(null);
    colors.push("");
    return lanes.length - 1;
  };
  for (const commit of commits) {
    const incoming = lanes.slice();
    const incomingColors = colors.slice();
    const matching: number[] = [];
    incoming.forEach((h, i) => { if (h === commit.hash) matching.push(i); });

    let nodeCol: number;
    if (matching.length > 0) {
      nodeCol = matching[0];
    } else {
      nodeCol = takeFreeCol();
      colors[nodeCol] = laneColor(nodeCol);
    }
    const nodeColor = colors[nodeCol] || laneColor(nodeCol);
    colors[nodeCol] = nodeColor;

    const segs: GraphSeg[] = [];
    // Lanes routing to other commits pass straight through this row.
    incoming.forEach((h, c) => {
      if (h !== null && h !== commit.hash) {
        segs.push({ c1: c, t1: 0, c2: c, t2: 1, color: incomingColors[c] || laneColor(c) });
      }
    });
    // Every lane pointing at this commit merges into the node.
    for (const c of matching) {
      segs.push({ c1: c, t1: 0, c2: nodeCol, t2: 0.5, color: incomingColors[c] || nodeColor });
      lanes[c] = null;
    }
    // Route parents downward: first parent keeps the lane, extras branch out.
    const parents = commit.parents;
    if (parents.length === 0) {
      lanes[nodeCol] = null;
    } else {
      lanes[nodeCol] = parents[0];
      colors[nodeCol] = nodeColor;
      segs.push({ c1: nodeCol, t1: 0.5, c2: nodeCol, t2: 1, color: nodeColor });
      for (let p = 1; p < parents.length; p++) {
        const c = takeFreeCol();
        lanes[c] = parents[p];
        colors[c] = laneColor(c);
        segs.push({ c1: nodeCol, t1: 0.5, c2: c, t2: 1, color: colors[c] });
      }
    }
    let rowMax = nodeCol + 1;
    for (const s of segs) rowMax = Math.max(rowMax, s.c1 + 1, s.c2 + 1);
    width = Math.max(width, rowMax);
    rows.push({ nodeCol, nodeColor, isMerge: parents.length > 1, segs });
  }
  return { rows, width };
}

function segPath(s: GraphSeg): string {
  const x1 = s.c1 * GRAPH_COL_W + GRAPH_COL_W / 2;
  const x2 = s.c2 * GRAPH_COL_W + GRAPH_COL_W / 2;
  const y1 = s.t1 * GRAPH_ROW_H;
  const y2 = s.t2 * GRAPH_ROW_H;
  if (x1 === x2) return `M${x1} ${y1}V${y2}`;
  const my = (y1 + y2) / 2;
  return `M${x1} ${y1}C${x1} ${my},${x2} ${my},${x2} ${y2}`;
}

function HistoryView({ cwd, refreshToken, onChanged }: { cwd: string; refreshToken: number; onChanged: () => void }) {
  const scope = useWorkspaceScope();
  const { fetch } = scope;

  const split = useSplit("pi-git-history-split", 300, 180, 620);
  const isMobile = useIsMobile();
  const [log, setLog] = useState<GitLogResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [selectedHash, setSelectedHash] = useState<string | null>(null);
  const logRef = useRef<GitLogResponse | null>(null);
  const generationRef = useRef(0);
  const loadingMoreRef = useRef(false);
  logRef.current = log;

  const load = useCallback(async (append = false) => {
    if (append && loadingMoreRef.current) return;
    const generation = append ? generationRef.current : ++generationRef.current;
    const baseLog = append ? logRef.current : null;
    if (append) {
      loadingMoreRef.current = true;
      setLoadingMore(true);
      setLoadMoreError(null);
    } else {
      loadingMoreRef.current = false;
      setLoadingMore(false);
      setLoading(true);
      setError(null);
      setLoadMoreError(null);
    }
    try {
      const skip = append ? baseLog?.commits.length ?? 0 : 0;
      const res = await fetch(`/api/git/log?${new URLSearchParams({ cwd, limit: "80", skip: String(skip) })}`);
      const next = await res.json() as GitLogResponse & { error?: string };
      if (!res.ok) throw new Error(next.error ?? `Failed to load history (${res.status})`);
      if (generation !== generationRef.current) return;
      if (append) {
        setLog((current) => {
          if (!current) return current;
          const seen = new Set(current.commits.map((commit) => commit.hash));
          const merged = { ...next, commits: [...current.commits, ...next.commits.filter((commit) => !seen.has(commit.hash))] };
          logRef.current = merged;
          return merged;
        });
      } else {
        logRef.current = next;
        setLog(next);
        setSelectedHash((prev) => {
          if (prev && next.commits.some((commit) => commit.hash === prev)) return prev;
          return isMobile ? null : next.commits[0]?.hash ?? null;
        });
      }
    } catch (cause) {
      if (generation !== generationRef.current) return;
      const message = cause instanceof Error ? cause.message : String(cause);
      if (append) setLoadMoreError(message);
      else { setLog(null); logRef.current = null; setError(message); }
    } finally {
      if (generation === generationRef.current) {
        if (append) { loadingMoreRef.current = false; setLoadingMore(false); }
        else setLoading(false);
      }
    }
  }, [cwd, fetch, isMobile]);

  const initialLoadRef = useRef(load);
  initialLoadRef.current = load;
  useEffect(() => { void initialLoadRef.current(false); }, [cwd, refreshToken]);

  const graph = useMemo(() => computeCommitGraph(log?.commits ?? []), [log]);

  if (error) return <EmptyState title="Unable to load history" detail={error} action={() => void load(false)} />;
  if (!log) return <EmptyState title="Loading history…" />;
  if (log.commits.length === 0) return <EmptyState title="No commits yet" detail="This repository has no history." />;

  return (
    <div style={{ minHeight: 0, flex: 1, display: "flex", flexDirection: isMobile ? "column" : "row" }}>
      {(!isMobile || !selectedHash) && (
        <aside style={{ width: isMobile ? "100%" : split.size, flexShrink: isMobile ? undefined : 0, flex: isMobile ? 1 : undefined, minHeight: isMobile ? 0 : undefined, overflow: "auto", borderRight: isMobile ? "none" : "1px solid var(--border)", borderBottom: isMobile ? "1px solid var(--border)" : "none", padding: "6px 4px" }}>
          {log.commits.map((commit, index) => {
            const isSelected = commit.hash === selectedHash;
            const row = graph.rows[index];
            if (!row) return null;
            const nodeX = row.nodeCol * GRAPH_COL_W + GRAPH_COL_W / 2;
            const refs = commit.refs.filter((r) => r && r !== "HEAD");
            return (
              <button
                key={commit.hash}
                type="button"
                onClick={() => setSelectedHash(commit.hash)}
                title={`View commit: ${commit.subject}`}
                style={{
                  width: "100%",
                  height: GRAPH_ROW_H,
                  display: "flex",
                  gap: 6,
                  alignItems: "stretch",
                  border: "none",
                  borderRadius: 4,
                  padding: "0 8px 0 2px",
                  cursor: "pointer",
                  textAlign: "left",
                  color: "var(--text)",
                  background: isSelected ? "var(--bg-selected)" : "transparent",
                  minWidth: 0,
                }}
              >
                <svg width={graph.width * GRAPH_COL_W} height={GRAPH_ROW_H} style={{ flexShrink: 0, display: "block" }} aria-hidden="true">
                  {row.segs.map((s, i) => (
                    <path key={i} d={segPath(s)} stroke={s.color} strokeWidth={1.6} fill="none" opacity={0.9} />
                  ))}
                  {isSelected && <circle cx={nodeX} cy={GRAPH_ROW_H / 2} r={6} fill="none" stroke="var(--accent)" strokeWidth={1.5} />}
                  <circle cx={nodeX} cy={GRAPH_ROW_H / 2} r={row.isMerge ? 4 : 3.4} fill={row.nodeColor} stroke="var(--bg-panel)" strokeWidth={1.6} />
                </svg>
                <span style={{ minWidth: 0, flex: 1, alignSelf: "center" }}>
                  <span style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                    {refs.slice(0, 2).map((r) => (
                      <span key={r} style={{ flexShrink: 0, fontSize: 9.5, lineHeight: "14px", padding: "0 5px", borderRadius: 8, background: "var(--bg-hover)", color: "var(--text-muted)", fontFamily: "var(--font-mono)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 96 }}>{r.replace(/^tag: /, "⌘ ")}</span>
                    ))}
                    <span style={{ minWidth: 0, flex: 1, fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{commit.subject}</span>
                  </span>
                  <span style={{ display: "block", marginTop: 2, color: "var(--text-dim)", fontFamily: "var(--font-mono)", fontSize: 10.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {commit.shortHash} · {commit.author} · {formatRelative(commit.date)}
                  </span>
                </span>
              </button>
            );
          })}
          {log.hasMore && <button type="button" onClick={() => void load(true)} disabled={loadingMore || loading} style={{ width: "calc(100% - 12px)", height: 30, margin: "6px 6px 2px", border: "1px solid var(--border)", borderRadius: 5, background: "var(--bg-panel)", color: loadMoreError ? "#f87171" : "var(--text-muted)", cursor: loadingMore ? "default" : "pointer", fontSize: 11 }}>{loadingMore ? "Loading more…" : loadMoreError ? "Retry loading more" : `Load more · ${log.commits.length} shown`}</button>}
          {loadMoreError && <div role="alert" style={{ padding: "2px 8px 7px", color: "#f87171", fontSize: 10, lineHeight: 1.35 }}>{loadMoreError}</div>}
        </aside>
      )}
      {!isMobile && <div className="resize-handle" onMouseDown={split.onDragStart} role="separator" aria-orientation="vertical" title="Drag to resize" />}
      {(!isMobile || selectedHash) && (
        <main style={{ minWidth: 0, flex: 1, overflow: "hidden", display: "flex", flexDirection: "column" }}>
          {isMobile && selectedHash && (
            <button
              type="button"
              onClick={() => setSelectedHash(null)}
              style={{ display: "flex", alignItems: "center", gap: 6, margin: 8, padding: "6px 10px", border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg-hover)", color: "var(--text)", cursor: "pointer", fontSize: 12, flexShrink: 0 }}
            >
              <ArrowLeft size={14} />Back to history
            </button>
          )}
          {selectedHash
            ? <CommitDetailView cwd={cwd} hash={selectedHash} onChanged={onChanged} />
            : <EmptyState title="Select a commit" detail="Choose a commit to inspect its changes." />}
        </main>
      )}
    </div>
  );
}

function CommitDetailView({ cwd, hash, onChanged }: { cwd: string; hash: string; onChanged: () => void }) {
  const scope = useWorkspaceScope();
  const { fetch } = scope;

  const split = useSplit("pi-git-commit-files-h", 160, 60, 460, "y");
  const [detail, setDetail] = useState<GitCommitDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [reverting, setReverting] = useState(false);
  const revertingRef = useRef(reverting);
  revertingRef.current = reverting;
  const [revertError, setRevertError] = useState<string | null>(null);

  useEffect(() => {
    setRevertError(null);
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setDetail(null);
    setSelectedFile(null);
    void fetch(`/api/git/commit?${new URLSearchParams({ cwd, hash })}`, { signal: controller.signal })
      .then(async (res) => {
        const next = await res.json() as GitCommitDetail & { error?: string };
        if (!res.ok) throw new Error(next.error ?? `Failed to load commit (${res.status})`);
        setDetail(next);
        setSelectedFile(next.files[0]?.path ?? null);
      })
      .catch((cause: unknown) => {
        if (cause instanceof DOMException && cause.name === "AbortError") return;
        setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [cwd, fetch, hash]);

  const revert = useCallback(async () => {
    if (!await confirmAction(`Revert "${detail?.subject ?? hash}"? This creates a new commit that undoes it.`) || revertingRef.current) return;
    setReverting(true);
    setRevertError(null);
    try {
      const response = await fetch("/api/git/revert", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd, hash }),
      });
      const next = await response.json() as { error?: string };
      if (!response.ok) throw new Error(next.error ?? `Could not revert this commit (${response.status})`);
      onChanged();
    } catch (cause) {
      setRevertError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setReverting(false);
    }
  }, [cwd, detail?.subject, fetch, hash, onChanged]);

  if (error) return <EmptyState title="Unable to load commit" detail={error} />;
  if (!detail || loading) return <EmptyState title="Loading commit…" />;

  return (
    <div style={{ minHeight: 0, flex: 1, display: "flex", flexDirection: "column" }}>
      <div style={{ padding: "12px 14px", borderBottom: "1px solid var(--border)", flexShrink: 0 }}>
        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
          <div style={{ fontWeight: 650, fontSize: 13 }}>{detail.subject}</div>
          <button
            type="button"
            onClick={() => void revert()}
            disabled={reverting}
            title="Create a new commit that undoes this one"
            style={{ flexShrink: 0, border: "1px solid var(--border)", borderRadius: 4, padding: "4px 10px", fontSize: 11.5, fontWeight: 600, cursor: "pointer", background: "var(--bg-panel)", color: "var(--text-muted)", opacity: reverting ? 0.5 : 1 }}
          >
            {reverting ? "Reverting…" : "Revert commit"}
          </button>
        </div>
        {revertError && <div role="alert" style={{ marginTop: 6, color: "#f87171", fontSize: 11, overflowWrap: "anywhere" }}>{revertError}</div>}
        <div style={{ marginTop: 4, color: "var(--text-dim)", fontFamily: "var(--font-mono)", fontSize: 11 }}>
          {detail.shortHash} · {detail.author} · {formatDate(detail.date)}
        </div>
        {detail.refs.length > 0 && (
          <div style={{ marginTop: 6, display: "flex", flexWrap: "wrap", gap: 4 }}>
            {detail.refs.map((ref) => <Badge key={ref} label={ref} />)}
          </div>
        )}
        {detail.body && (
          <pre style={{ margin: "8px 0 0", whiteSpace: "pre-wrap", overflowWrap: "anywhere", color: "var(--text-muted)", fontFamily: "var(--font-mono)", fontSize: 11.5 }}>{detail.body}</pre>
        )}
        <div style={{ marginTop: 8, fontSize: 11.5, color: "var(--text-muted)" }}>
          Files {detail.files.length}
          <span style={{ marginLeft: 8, color: STATUS_COLORS.added }}>+{detail.additions}</span>
          <span style={{ marginLeft: 6, color: STATUS_COLORS.deleted }}>-{detail.deletions}</span>
        </div>
      </div>
      <div style={{ height: split.size, overflow: "auto", borderBottom: "1px solid var(--border)", padding: "6px 4px", flexShrink: 0 }}>
        {detail.files.map((file) => (
          <CommitFileRow
            key={file.path}
            file={file}
            selected={file.path === selectedFile}
            onSelect={() => setSelectedFile(file.path)}
          />
        ))}
      </div>
      <div className="resize-handle resize-handle--h" onMouseDown={split.onDragStart} role="separator" aria-orientation="horizontal" title="Drag to resize" />
      <div style={{ minHeight: 0, flex: 1, overflow: "auto" }}>
        {selectedFile
          ? <CommitFileDiff cwd={cwd} hash={hash} path={selectedFile} />
          : <EmptyState title="No file changes" />}
      </div>
    </div>
  );
}

function CommitFileRow({ file, selected, onSelect }: { file: GitCommitFile; selected: boolean; onSelect: () => void }) {
  return (
    <button
      type="button"
      onClick={onSelect}
      title={`View commit diff: ${file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}`}
      style={{ ...fileButtonStyle, background: selected ? "var(--bg-selected)" : "transparent" }}
    >
      <span style={{ width: 14, flexShrink: 0, fontFamily: "var(--font-mono)", fontWeight: 700, color: STATUS_COLORS[file.status] }}>{KIND_LETTER[file.status]}</span>
      <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{getFileName(file.path)}</span>
      <span style={{ flexShrink: 0, fontFamily: "var(--font-mono)", fontSize: 10.5 }}>
        {file.additions != null && <span style={{ color: STATUS_COLORS.added }}>+{file.additions}</span>}
        {file.deletions != null && <span style={{ marginLeft: 4, color: STATUS_COLORS.deleted }}>-{file.deletions}</span>}
      </span>
    </button>
  );
}

function CommitFileDiff({ cwd, hash, path }: { cwd: string; hash: string; path: string }) {
  const scope = useWorkspaceScope();
  const { loadGitFileDiff } = gitReviewPanelFor(scope);

  const [diff, setDiff] = useState<GitFileDiffResponse | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setDiff(null);
    setDiffError(null);
    void loadGitFileDiff(`/api/git/commit?${new URLSearchParams({ cwd, hash, path })}`, controller.signal)
      .then((next) => {
        setDiff(next);
      })
      .catch((cause: unknown) => {
        if (cause instanceof DOMException && cause.name === "AbortError") return;
        setDiffError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [cwd, hash, path, nonce, loadGitFileDiff]);

  if (loading) return <EmptyState title="Loading diff…" />;
  if (diff?.supported && diff.patch) return <DiffView patch={diff.patch} />;
  if (diffError) return <EmptyState title="Could not load diff" detail={diffError} action={() => setNonce((n) => n + 1)} />;
  return <EmptyState title="Diff unavailable" detail="This file may be binary or too large to display." />;
}

function EmptyState({ title, detail, action }: { title: string; detail?: string; action?: () => void }) {
  return <div style={{ height: "100%", minHeight: 140, padding: 24, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 7, color: "var(--text-dim)", textAlign: "center" }}>
    <div style={{ color: "var(--text-muted)", fontSize: 13 }}>{title}</div>
    {detail && <div style={{ maxWidth: 360, fontFamily: "var(--font-mono)", fontSize: 11, overflowWrap: "anywhere" }}>{detail}</div>}
    {action && <button type="button" onClick={action} title="Try loading again" style={{ ...iconButtonStyle, width: "auto", padding: "4px 8px", marginTop: 4 }}>Retry</button>}
  </div>;
}

function Badge({ label, title }: { label: string; title?: string }) {
  return <span title={title} style={{ padding: "2px 6px", border: "1px solid var(--border)", borderRadius: 4, color: "var(--text-muted)", fontFamily: "var(--font-mono)", fontSize: 11 }}>{label}</span>;
}

const iconButtonStyle: React.CSSProperties = { width: 24, height: 24, padding: 0, border: "none", borderRadius: 4, background: "transparent", color: "var(--text-muted)", cursor: "pointer", fontSize: 16 };
const syncButtonStyle: React.CSSProperties = { height: 24, padding: "0 6px", border: "none", borderRadius: 4, background: "transparent", color: "var(--text-muted)", cursor: "pointer", fontSize: 11, fontWeight: 600, whiteSpace: "nowrap" };
const fileButtonStyle: React.CSSProperties = { width: "100%", display: "flex", alignItems: "center", gap: 6, border: "none", borderRadius: 4, padding: "5px 8px", cursor: "pointer", color: "var(--text)", textAlign: "left", fontSize: 12, minWidth: 0 };
const writeButtonStyle: React.CSSProperties = { width: 20, height: 20, padding: 0, border: "none", borderRadius: 4, background: "transparent", color: "var(--text-muted)", cursor: "pointer", fontSize: 14, lineHeight: 1, flexShrink: 0 };
const stashButtonStyle: React.CSSProperties = { border: "1px solid var(--border)", borderRadius: 4, padding: "2px 5px", background: "transparent", color: "var(--text-muted)", cursor: "pointer", fontSize: 10.5, flexShrink: 0 };

const gitReviewPanelFor = workspaceService(scope => {
  const { fetch } = scope;
  /** Fetches one file's diff. An error response (e.g. an HTML page from a
   * proxy or an auth redirect) may not be JSON at all; fall back to the status
   * text instead of surfacing a raw parse error like "Unexpected token '<'". */
  async function loadGitFileDiff(url: string, signal: AbortSignal): Promise<GitFileDiffResponse> {
    const res = await fetch(url, { signal });
    const next = await res.json().catch(() => ({})) as GitFileDiffResponse & { error?: string };
    if (!res.ok) throw new Error(next.error ?? `Failed to load diff (${res.status})`);
    return next;
  }

  return { loadGitFileDiff };
});
