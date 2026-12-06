/* eslint-disable @typescript-eslint/no-require-imports */
// The user's task controls that reach beyond task.json (phase 3): stopping a cancelled task's running
// sub-agent jobs, reverting a task's merged commits as a whole (its running jobs stopped first), and
// abandoning an ended task's open revision draft. Called from the web PATCH route only.
import { HttpError } from "@/lib/http-error";
import { realpathSync } from "node:fs";
import { getRpcSession } from "@/lib/rpc-manager";
import { withLock } from "@/lib/dev-tasks-pipeline-tools";

type Spec = { id: string; status: string; baseSha?: string; worktree?: { baseSha?: string }; merge?: { commitSha: string; mergedAt: string; note?: string }; jobs?: { jobId: string; status: string }[] };
type Task = {
  id: string; schemaVersion: number; status: string; size?: string; legacy?: boolean; version: string; targetBranch?: string; targetPath?: string;
  mainSession?: { id?: string }; specs: Spec[]; revert?: { commits: { specId: string; revertSha?: string; empty?: true }[] } | null;
  paused?: { reason: string; draftId?: string } | null;
};
type Reverted = { sha: string; revertSha: string; already?: boolean };
type Stopped = { sha: string; files: string[]; message: string };
type Gitops = {
  specCommits(input: { cwd: string; sha: string; baseSha?: string; trailer: string }): string[];
  revertCommits(input: { targetPath: string; expectedBranch: string; shas: string[] }): { reverted: Reverted[]; stopped?: Stopped };
};
type Store = {
  show(cwd: unknown, id: unknown): Task;
  recordRevert(cwd: unknown, id: unknown, version: unknown, result: unknown): Task;
  loadDraft(cwd: unknown, id: unknown): { state: string; version: string };
  abandonDraft(cwd: unknown, id: unknown, version: unknown): unknown;
};
const gitops = () => require("@/server/dev-tasks/gitops.cjs") as Gitops;
const store = () => require("@/server/development-tasks.cjs") as Store;

// ---- Cancel: stop the task's running jobs ----

type JobRuntime = { get(id: string): { status: string } | undefined; cancel(id: string): Promise<unknown> };
type LiveChat = { isAlive(): boolean; subagents?: JobRuntime };
export type CancelJobs = { cancelled: string[]; left: string[] };
const CANCEL_WAIT_MS = 10_000;
/** Job IDs the task's records still show running. */
export function runningJobs(task: Pick<Task, "specs">): string[] {
  return task.specs.flatMap((spec) => (spec.jobs ?? []).filter((job) => job.status === "running").map((job) => job.jobId));
}
/**
 * Stops the cancelled task's running jobs through its main chat's live runtime (they settle as
 * cancelled and their job_ended events reach the task). Never starts a runtime: without a live main
 * chat, or for jobs it no longer knows, the jobs are `left` for the interruption check on read.
 * Each stop waits at most ten seconds for the job to end; a job still ending is reported cancelled.
 */
export async function cancelTaskJobs(task: Task, lookup: (id: string) => LiveChat | undefined = getRpcSession as never, waitMs = CANCEL_WAIT_MS): Promise<CancelJobs> {
  const ids = runningJobs(task);
  const sessionId = task.mainSession?.id;
  // A wrapper being torn down may throw from any of these: its jobs are then left, never a failed request.
  let runtime: JobRuntime | undefined;
  try { const chat = sessionId ? lookup(sessionId) : undefined; runtime = chat?.isAlive() ? chat.subagents : undefined; } catch { runtime = undefined; }
  const result: CancelJobs = { cancelled: [], left: [] };
  await Promise.all(ids.map(async (id) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!runtime || runtime.get(id)?.status !== "running") { result.left.push(id); return; }
      await Promise.race([runtime.cancel(id), new Promise((resolve) => { timer = setTimeout(resolve, waitMs); })]);
      result.cancelled.push(id);
    } catch { result.left.push(id); }
    finally { if (timer) clearTimeout(timer); }
  }));
  const order = (list: string[]) => ids.filter((id) => list.includes(id));
  return { cancelled: order(result.cancelled), left: order(result.left) };
}

// ---- Open revision draft ----

/** The revision draft a task's revision pause points at (read before a control clears the pause). */
export function revisionDraftOf(task: Pick<Task, "paused">): string | null {
  return task.paused?.reason === "revision" && task.paused.draftId ? task.paused.draftId : null;
}
/**
 * Abandons the task's still-open revision draft after a cancel or a whole-task revert, through the
 * user's abandon path (the draft store's lock; a task still open gets its revision pause restored).
 * Best effort: a draft already closed or gone is left; a failure leaves the draft for the user.
 */
export function abandonRevisionDraft(cwd: unknown, draftId: string | null): boolean {
  if (!draftId) return false;
  try {
    const draft = store().loadDraft(cwd, draftId);
    if (draft.state === "confirmed" || draft.state === "abandoned") return false;
    store().abandonDraft(cwd, draftId, draft.version);
    return true;
  } catch (error) {
    console.warn(`[dev-tasks] could not abandon revision draft ${draftId}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

// ---- Whole-task revert ----

export type RevertOutcome = { task: Task; reverted: { specId: string; sha: string; revertSha: string }[]; stopped?: Stopped & { specId: string }; jobs?: CancelJobs };
declare global { var __devTasksReverting: Set<string> | undefined }
type Plan = { specId: string; sha: string; commits: string[] };
const STALE = "任务已被其他会话修改，请刷新后重试";
// Merges that landed no commit of their own (dev-tasks-pipeline-tools.ts merge notes): the recorded
// commitSha is the target HEAD before the merge.
const emptyMerge = (spec: Spec) => spec.merge?.note === "子 Spec 没有需要合并的改动" || /no new commits to squash/.test(spec.merge?.note ?? "");
/**
 * The task (v2, at `version`) and the merged specs still to revert, newest merge first; throws why not.
 * `stopped`: jobs the revert itself cancelled (their records may not show the end yet); null skips the
 * running-job check (before the revert stops them).
 */
function revertable(task: Task, version: unknown, stopped: Set<string> | null = new Set()): { target: string; branch: string; specs: Spec[] } {
  if (task.schemaVersion !== 2 || task.legacy) throw new HttpError(400, "只有流水线任务可以整体撤回");
  if (task.version !== version) throw new HttpError(409, STALE);
  if (task.status === "reverted") throw new HttpError(409, "任务已整体撤回");
  if (!task.targetPath || !task.targetBranch) throw new HttpError(409, "任务没有锁定的合并目标，无法撤回");
  const busy = task.specs.filter((spec) => spec.status === "merging" || spec.status === "preparing");
  if (busy.length) throw new HttpError(409, `子 Spec ${busy.map((spec) => spec.id).join("、")} 正在准备或合并，结束后再撤回`);
  // Small tasks work (and commit) in the target itself: no revert while one of their jobs runs.
  if (stopped && task.size === "small" && runningJobs(task).some((id) => !stopped.has(id))) throw new HttpError(409, "小任务的子 Agent 正在目标工作区运行，结束或取消后再撤回");
  const done = new Set((task.revert?.commits ?? []).filter((item) => item.revertSha || item.empty).map((item) => item.specId));
  // Every spec with a merge record: merged ones, and merged ones a confirmed revision later dropped.
  const specs = task.specs.filter((spec) => spec.merge && !done.has(spec.id))
    .sort((a, b) => b.merge!.mergedAt.localeCompare(a.merge!.mergedAt));
  if (!specs.length) throw new HttpError(409, "没有需要撤回的合并提交");
  return { target: task.targetPath, branch: task.targetBranch, specs };
}
const real = (path: string) => { try { return realpathSync(path); } catch { return path; } };
/**
 * Reverts every merged spec of the task not yet reverted, including merged specs a revision later
 * dropped (one-way door: the caller requires the
 * user's explicit confirmation): newest merge first, each spec's own commits on the target branch
 * with `git revert --no-edit`; stops at a conflict (aborted, target left clean). Records the result
 * (`recordRevert`): every merged spec reverted → status reverted, else a partial revert.
 * Requires the task's target branch checked out and clean; never pushes.
 */
export async function revertTask(cwd: unknown, id: unknown, version: unknown,
  lookup: (id: string) => LiveChat | undefined = getRpcSession as never, waitMs = CANCEL_WAIT_MS): Promise<RevertOutcome> {
  const first = store().show(cwd, id);
  const { target: firstTarget } = revertable(first, version, null);
  const draftId = revisionDraftOf(first);
  const key = `${real(firstTarget)}\0${first.id}`;
  const running = globalThis.__devTasksReverting ??= new Set();
  if (running.has(key)) throw new HttpError(409, "这个任务正在撤回，请稍候");
  running.add(key);
  try {
    // Running sub-agents first (they may still commit, or keep costing): stopped like a cancel; one
    // that cannot be stopped refuses the revert before any repository change.
    let jobs: CancelJobs = { cancelled: [], left: [] };
    if (runningJobs(first).length) {
      try { jobs = await cancelTaskJobs(first, lookup, waitMs); }
      catch { jobs = { cancelled: [], left: runningJobs(first) }; }
      if (jobs.left.length) throw new HttpError(409, `子 Agent ${jobs.left.join("、")} 仍在运行且无法停止（主聊天未运行或停止失败），请在主聊天停止它们或刷新后重试撤回`);
    }
    // Stopped jobs settle into the record (a new version): the user's confirmed version was checked above.
    const checked = jobs.cancelled.length ? null : version;
    // The same queue as pipeline merges into this target (dev-tasks-pipeline-tools.ts): a merge awaiting
    // its post-merge checks is never interleaved with reverts. The task is re-read and re-checked inside.
    const outcome = await withLock(`merge:${real(firstTarget)}`, async () => doRevert(cwd, id, checked, new Set(jobs.cancelled)));
    if (abandonRevisionDraft(cwd, draftId)) { try { outcome.task = store().show(cwd, id); } catch { /* the revert is recorded */ } }
    return jobs.cancelled.length ? { ...outcome, jobs } : outcome;
  } finally { running.delete(key); }
}
function doRevert(cwd: unknown, id: unknown, version: unknown, stopped: Set<string>): RevertOutcome {
  const task = store().show(cwd, id);
  const { target, branch, specs } = revertable(task, version ?? task.version, stopped);
  const ops = gitops();
  const plan: Plan[] = specs.map((spec) => ({ specId: spec.id, sha: spec.merge!.commitSha,
    commits: ops.specCommits({ cwd: target, sha: spec.merge!.commitSha, baseSha: spec.worktree?.baseSha ?? spec.baseSha, trailer: `Dev-Task: ${task.id}/${spec.id}` }) }));
  // No own commit is only fine for a merge the pipeline recorded as empty; anything else (an amended
  // message, a commit gone from the repository) is refused before any revert.
  const unknown = plan.filter((item) => !item.commits.length && !emptyMerge(specs.find((spec) => spec.id === item.specId)!));
  if (unknown.length) throw new HttpError(409, `子 Spec ${unknown.map((item) => `${item.specId}（${item.sha.slice(0, 10)}）`).join("、")} 的合并提交找不到或不带该子 Spec 的 Dev-Task 标记，不能自动撤回：请手动处理`);
  const shas = plan.flatMap((item) => item.commits);
  let result: { reverted: Reverted[]; stopped?: Stopped } = { reverted: [] };
  let failure: unknown;
  if (shas.length) {
    try { result = ops.revertCommits({ targetPath: target, expectedBranch: branch, shas }); }
    catch (error) {
      // The target was left in a revert it could not abort: record what was reverted, then report it.
      const partial = (error as { reverted?: Reverted[] }).reverted;
      if (!partial?.length) throw error;
      result = { reverted: partial };
      failure = error;
    }
  }
  const reverts = new Map(result.reverted.map((item) => [item.sha, item.revertSha]));
  const commits = plan.map((item) => item.commits.length === 0 ? { specId: item.specId, sha: item.sha, empty: true as const }
    : item.commits.every((sha) => reverts.has(sha)) ? { specId: item.specId, sha: item.sha, revertSha: reverts.get(item.commits.at(-1)!)! }
    : { specId: item.specId, sha: item.sha });
  const recorded = record(cwd, id, commits);
  if (failure) throw failure;
  const outcome: RevertOutcome = { task: recorded, reverted: commits.flatMap((item) => item.revertSha ? [{ specId: item.specId, sha: item.sha, revertSha: item.revertSha }] : []) };
  if (result.stopped) outcome.stopped = { ...result.stopped, specId: plan.find((item) => item.commits.includes(result.stopped!.sha))?.specId ?? "" };
  return outcome;
}
/** Records against the latest version: the git work is done, a concurrent write must not lose it. */
function record(cwd: unknown, id: unknown, commits: unknown[]): Task {
  for (let attempt = 0; ; attempt++) {
    const latest = store().show(cwd, id);
    try { return store().recordRevert(cwd, id, latest.version, { commits }); }
    catch (error) {
      if ((error as { status?: number }).status !== 409 || attempt >= 2 || store().show(cwd, id).version === latest.version) throw error;
    }
  }
}
