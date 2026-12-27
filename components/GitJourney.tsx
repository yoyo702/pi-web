import { useState } from "react";
import { gitNext } from "@/lib/git-journey";
import type { GitStatusResponse } from "@/lib/git-types";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { confirmAction } from "@/lib/confirm-action";
import { copyText } from "@/lib/clipboard";
import { useWorkspaceActions } from "@/components/workspace/WorkspaceActions";

export function GitJourney({ status, cwd }: { status: GitStatusResponse; cwd: string }) {
  const { fetch } = useWorkspaceScope();
  const actions = useWorkspaceActions();
  const [review, setReview] = useState<{
    state: string;
    url: string;
    ci?: string;
    merge?: string;
    sha?: string;
    remoteSha?: string;
    target?: string;
    origin?: string;
    number?: number;
  }>();
  const [draft, setDraft] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const conflicts = status.files.filter((f) => f.status === "conflict");
  const canMerge =
    review?.number && ["open", "opened"].includes(review.state.toLowerCase()) && review.remoteSha === review.sha;
  async function load(action: "draft" | "check" | "create" | "merge") {
    const write = action === "create" || action === "merge";
    if (
      write &&
      !(await confirmAction(
        (action === "create" ? "Create a review" : "Merge review #" + review?.number) +
          " on " +
          review?.origin +
          "?\n" +
          status.branch +
          " → " +
          review?.target +
          "\n" +
          review?.sha +
          (action === "create" ? "\n\n" + draft : ""),
      ))
    )
      return;
    setBusy(true);
    setNote("");
    if (action === "check") setReview(undefined);
    try {
      const res = await fetch("/api/git/branch-review", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cwd,
          branch: status.branch,
          action,
          ...(write && {
            confirm: true,
            sha: review?.sha,
            origin: review?.origin,
            target: review?.target,
            number: review?.number,
            draft,
          }),
        }),
        signal: AbortSignal.timeout(60000),
      });
      const data = await res.json();
      if (!res.ok) throw Error(data.error || "Review unavailable");
      if (action === "draft") {
        setDraft(data.draft);
        setNote("Compared with " + data.base);
      } else setReview(data);
    } catch (err) {
      if (write) setReview(undefined);
      setNote(err instanceof Error ? err.message : "Review unavailable");
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="workbench-tools">
      <summary>Next · {gitNext(status)}</summary>
      {actions.showWorktrees && <button onClick={actions.showWorktrees}>Manage worktrees…</button>}
      {conflicts.map((f) => (
        <button key={f.filePath} onClick={() => actions.openFile(f.filePath)}>
          Resolve · {f.filePath}
        </button>
      ))}
      {!!conflicts.length && <p>Edit conflict markers, save, inspect the diff and stage each resolved file.</p>}
      {status.branch && (
        <>
          <button disabled={busy} onClick={() => load("check")}>
            Check PR / MR and CI
          </button>
          <button
            disabled={busy || !!draft}
            title="Send up to 40 local commit messages to your default model"
            onClick={() => load("draft")}
          >
            Draft PR with AI
          </button>
          {review && (
            <p>
              <a href={review.url} target="_blank" rel="noreferrer">
                Origin · {review.state} ↗
              </a>{" "}
              {review.merge} {review.ci && " · CI " + review.ci}
            </p>
          )}
          {review?.sha &&
            review.target &&
            review.origin &&
            (canMerge ? (
              <button disabled={busy} onClick={() => load("merge")}>
                Merge #{review.number} into {review.target}…
              </button>
            ) : (
              !review.number &&
              review.target !== status.branch && (
                <>
                  <textarea
                    placeholder="Title on first line, description below"
                    aria-label="New review"
                    rows={4}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                  />
                  <button disabled={busy || !draft.trim()} onClick={() => load("create")}>
                    Create review against {review.target}…
                  </button>
                </>
              )
            ))}
          {review?.state.toLowerCase() === "merged" && (
            <p>
              Verify the merge commit, switch to the base branch, pull and check for local changes before removing the
              worktree in the sidebar. The branch is kept.
            </p>
          )}
          {draft && (!review?.target || review.number || review.target === status.branch) && (
            <>
              <textarea aria-label="PR draft" value={draft} onChange={(e) => setDraft(e.target.value)} rows={6} />
              <button
                onClick={() =>
                  copyText(draft).then(
                    () => setNote("Copied"),
                    () => setNote("Copy failed"),
                  )
                }
              >
                Copy PR draft
              </button>
            </>
          )}
          <small role="status">{busy ? "Loading…" : note}</small>
        </>
      )}
    </details>
  );
}
