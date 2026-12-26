/* eslint-disable @typescript-eslint/no-require-imports */
import { implementationTarget } from "@/lib/dev-tasks-implementation";
import { NextResponse } from "next/server";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { promisify } from "node:util";
import { badRequest, errorResponse, HttpError } from "@/lib/http-error";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { parseJsonWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import { getRpcSession } from "@/lib/rpc-manager";
import { interruptedPiSubagents } from "@/lib/pi-subagent-store";
import { classifyTargetFailure, targetFailureMessage } from "@/lib/dev-tasks-target";
import { notifyTaskChange } from "@/lib/dev-tasks-notify";
import { devTaskWakeStatuses, enqueueWake, noteWakeUserAction, resetJobFailures, retryWakes } from "@/lib/dev-tasks-wake";
import { abandonRevisionDraft, cancelTaskJobs, revertTask, revisionDraftOf, runningJobs } from "@/lib/dev-tasks-control";
import { withLock } from "@/lib/dev-tasks-pipeline-tools";

const { isSameOrigin } = require("@/server/auth.cjs") as { isSameOrigin(request: Request): boolean };
const gitops = require("@/server/dev-tasks/gitops.cjs") as { deleteHiddenRefs(cwd: string, taskId: string): string[] };
type Loose = Record<string, unknown>;
/** A project resolved once per request by `locateBase`; every store call accepts it in place of a path. */
type Project = { located: true; actual: string; base: string; git: boolean };
const store = require("@/server/development-tasks.cjs") as {
  locateBase(cwd: string): Project;
  list(cwd: Project): Loose;
  update(cwd: Project, id: unknown, version: unknown, patch: unknown): Loose;
  readDocument(cwd: Project, id: unknown, name: unknown): Loose;
  writeDocument(cwd: Project, id: unknown, name: unknown, content: unknown, version: unknown): Loose;
  linkSession(cwd: Project, id: unknown, session: unknown): Loose;
  prepare(cwd: Project, id: unknown): Loose;
  setup(cwd: Project): Loose;
  readConfig(cwd: Project): Loose;
  writeConfig(cwd: Project, roles: unknown, version: unknown): Loose;
  loadDraft(cwd: Project, id: unknown): Loose;
  loadPlan(cwd: Project, id: unknown): Loose;
  readAlignment(cwd: Project, id: unknown): string | null;
  setDraftState(cwd: Project, id: unknown, version: unknown, state: unknown): Loose;
  setDraftRoles(cwd: Project, id: unknown, version: unknown, roles: unknown): Loose;
  setDraftTitle(cwd: Project, id: unknown, version: unknown, title: unknown): Loose;
  abandonDraft(cwd: Project, id: unknown, version: unknown): Loose;
  confirmDraft(cwd: Project, id: unknown, version: unknown, input: Loose): Loose;
  setSpecDoor(cwd: Project, id: unknown, version: unknown, specId: unknown, door: unknown, by: string): Loose;
  archiveTask(cwd: Project, id: unknown, version: unknown, archived: unknown): Loose;
  setTaskAutonomy(cwd: Project, id: unknown, version: unknown, autonomy: unknown): Loose;
  setDraftAutonomy(cwd: Project, id: unknown, version: unknown, autonomy: unknown): Loose;
  deleteTask(cwd: Project, id: unknown, version: unknown): Loose;
  completeTask(cwd: Project, id: unknown, version: unknown, gate?: { targetHead: string | null | (() => string | null) }): Loose;
  acceptFinalReview(cwd: Project, id: unknown, version: unknown, input: { reason: unknown; targetHead: string | null }): Loose;
  approveSpec(cwd: Project, id: unknown, version: unknown, specId: unknown): Loose;
  rejectSpec(cwd: Project, id: unknown, version: unknown, specId: unknown, reason: unknown): Loose;
  retryReview(cwd: Project, id: unknown, version: unknown, specId: unknown): Loose;
  setChecks(cwd: Project, id: unknown, version: unknown, checks: unknown): Loose;
  readSpecArtifact(cwd: Project, id: unknown, specId: unknown, kind: "log" | "diff" | "review", name: unknown): Loose;
  listSpecArtifacts(cwd: Project, id: unknown, specId: unknown): Loose;
  readFinalReviewIssues(cwd: Project, id: unknown, round: unknown): Loose;
  markInterrupted(cwd: Project, id: unknown, activeJobIds: string[]): Loose;
  show(cwd: Project, id: unknown): Loose;
  pauseTask(cwd: Project, id: unknown, version: unknown): Loose;
  resumeTask(cwd: Project, id: unknown, version: unknown): Loose;
  setBudget(cwd: Project, id: unknown, version: unknown, budget: unknown): Loose;
  setAutoAdvance(cwd: Project, id: unknown, version: unknown, enabled: unknown): Loose;
  setTaskRoles(cwd: Project, id: unknown, version: unknown, roles: unknown): Loose;
  cancelTask(cwd: Project, id: unknown, version: unknown, reason: unknown): Loose;
  startRevision(cwd: Project, id: unknown, version: unknown): Loose;
  confirmRevision(cwd: Project, id: unknown, version: unknown, input: Loose, options: { cancelledJobs?: string[]; dryRun?: boolean }): { task: Loose; revision: Revision };
};
type Revision = { kept: string[]; changed: string[]; added: string[]; dropped: string[]; droppedMerged: string[]; stopJobs: string[] };
export const dynamic = "force-dynamic";

async function cwdOf(value: unknown): Promise<Project> {
  if (typeof value !== "string" || !isAbsolute(value)) throw badRequest("Select a project directory");
  const cwd = await realpath(value);
  if (!isExistingFilePathAllowed(cwd, await getAllowedFileRoots())) throw new HttpError(403, "Open or select this project first");
  if (!(await stat(cwd)).isDirectory()) throw badRequest("Project directory must be a folder");
  // Records live in the main repository, so a worktree needs that repository opened too.
  // Resolved once here (cached for a few seconds) and handed to the store.
  const project = store.locateBase(cwd);
  if (!isExistingFilePathAllowed(project.base, await getAllowedFileRoots())) throw new HttpError(403, `Open the main repository first ${project.base}`);
  return project;
}
const run = promisify(execFile);
const gitIn = (cwd: string, args: string[]) =>
  run("git", ["--no-optional-locks", "-C", cwd, ...args], { timeout: 10_000, maxBuffer: 64 * 1024, env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" } });
/**
 * The branch the confirmed task will merge into: the main chat cwd's current branch, locked at
 * confirmation together with that cwd's real path and its place inside the repository. Only a
 * folder outside Git or a repository without commits confirms without a target (the pipeline steps
 * that need Git refuse later); any other Git failure is a 503, never a silent "no target". A detached
 * HEAD inside a repository is refused: the user should pick the branch.
 */
async function targetOf(project: Project): Promise<{ targetBranch?: string; targetPath?: string; targetRelative?: string }> {
  let branch: string, prefix: string;
  try {
    branch = (await gitIn(project.actual, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
    prefix = (await gitIn(project.actual, ["rev-parse", "--show-prefix"])).stdout.trim();
  } catch (error) {
    if (classifyTargetFailure(error) === "none") return {};
    throw new HttpError(503, targetFailureMessage(error));
  }
  if (!branch || branch === "HEAD") throw new HttpError(409, "Detached HEAD. Switch to the target branch before confirming.");
  return { targetBranch: branch, targetPath: project.actual, targetRelative: prefix.replace(/\/+$/, "") };
}
/**
 * The target branch's current HEAD for the completion gate (tasks with a final review must still be
 * at the reviewed commit); null when unreadable, which the gate refuses. Other tasks need none.
 */
async function finalReviewHead(task: Loose): Promise<string | null> {
  if (!task.finalReview || typeof task.targetPath !== "string" || typeof task.targetBranch !== "string") return null;
  try { return (await gitIn(task.targetPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${task.targetBranch}^{commit}`])).stdout.trim() || null; }
  catch { return null; }
}
/** The target branch's HEAD read synchronously (inside the core's task lock); null when unreadable. */
function targetHeadNow(task: Loose): string | null {
  if (typeof task.targetPath !== "string" || typeof task.targetBranch !== "string") return null;
  try { return execFileSync("git", ["--no-optional-locks", "-C", task.targetPath, "rev-parse", "--verify", "--quiet", `refs/heads/${task.targetBranch}^{commit}`], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" } }).trim() || null; }
  catch { return null; }
}
/**
 * The user's completion. Tasks with a final review: the target HEAD is read inside the core's task
 * lock, and the step runs in the target's merge queue, so a pipeline merge cannot land between the
 * check and the record.
 */
async function completeTask(cwd: Project, input: Loose): Promise<Loose> {
  const task = store.show(cwd, input.id);
  if (!task.finalReview || typeof task.targetPath !== "string") return store.completeTask(cwd, input.id, input.version);
  let key = task.targetPath;
  try { key = realpathSync(task.targetPath); } catch { /* the path as recorded */ }
  return withLock(`merge:${key}`, async () => store.completeTask(cwd, input.id, input.version, { targetHead: () => targetHeadNow(task) }));
}
/**
 * The user's escape from a blocked final review (same-origin PATCH only; never the CLI or the Pi
 * extension): `{id, version, reason (1–500), confirm: true}`, bound to the target's current HEAD.
 */
async function acceptFinalReview(cwd: Project, input: Loose): Promise<Loose> {
  if (input.confirm !== true) throw badRequest("Accepting final review requires confirmation (confirm: true)");
  if (typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > 500) throw badRequest("Provide an acceptance reason of up to 500 characters.");
  const before = store.show(cwd, input.id);
  const task = store.acceptFinalReview(cwd, input.id, input.version, { reason: input.reason, targetHead: await finalReviewHead(before) });
  notifyTaskChange(before as never, task as never, { cwd: cwd.actual });
  return { task };
}
/** After the user completes a pipeline task: its hidden refs (refs/dev-tasks/<id>/*) are no longer needed. */
function deleteHiddenRefs(task: Loose): Loose {
  if (typeof task.targetPath !== "string" || typeof task.id !== "string") return {};
  try { return { deletedRefs: gitops.deleteHiddenRefs(task.targetPath, task.id) }; }
  catch (error) { return { cleanup: `Task completed but hidden refs could not be removed refs/dev-tasks/${task.id}/ · ${error instanceof Error ? error.message : String(error)}` }; }
}
function failure(error: unknown) {
  if (error instanceof RequestBodyTooLargeError) return errorResponse(new HttpError(413, error.message));
  if (error instanceof SyntaxError) return errorResponse(badRequest("Expected valid JSON"));
  const status = error && typeof error === "object" && "status" in error ? Number(error.status) : 0;
  if ([400, 403, 404, 409].includes(status) && error instanceof Error) return errorResponse(new HttpError(status, error.message));
  if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return errorResponse(new HttpError(404, "Project or task file no longer exists"));
  return errorResponse(error);
}
type ListedSpec = { jobs?: { jobId: string; status: string }[] };
type ListedTask = { id: string; schemaVersion: number; status: string; legacy?: boolean; targetBranch?: string; mainSession?: { id: string }; specs?: ListedSpec[]; finalReview?: { job?: { status: string } | null } };
const SETTLED = ["completed", "failed", "cancelled", "timed_out"];
/**
 * Job IDs the task's main-chat runtime still knows: a live runtime's running or ended jobs (ended ones
 * wait for the main chat to settle them); without a live runtime, only jobs its store saw end. Never
 * starts a runtime: a released chat has no wrapper and only its private store is read.
 */
function knownJobs(sessionId: string): string[] {
  const rpc = getRpcSession(sessionId);
  if (rpc?.isAlive() && rpc.subagents) return rpc.subagents.list().filter((job) => job.status === "running" || SETTLED.includes(job.status)).map((job) => job.id);
  return interruptedPiSubagents(sessionId).filter((job) => SETTLED.includes(job.status)).map((job) => job.id);
}
/** Pipeline tasks whose running jobs are gone are marked interrupted on read (the core's markInterrupted). */
function withInterruptions(cwd: Project, listed: Loose): Loose {
  if (!Array.isArray(listed.tasks)) return listed;
  const tasks = (listed.tasks as ListedTask[]).map((task) => {
    if (task.schemaVersion !== 2 || task.legacy || !task.targetBranch || task.status === "completed" || !task.mainSession?.id) return task;
    if (!task.specs?.some((spec) => spec.jobs?.some((job) => job.status === "running")) && task.finalReview?.job?.status !== "running") return task;
    // A failed reconciliation (e.g. a concurrent write) leaves the record as read; the next read retries.
    try { const settled = store.markInterrupted(cwd, task.id, knownJobs(task.mainSession.id)); notifyTaskChange(task as never, settled as never, { cwd: cwd.actual }); return settled; } catch { return task; }
  });
  return { ...listed, tasks };
}
/** Read-only `wakeStatus` per task (why auto-advance waits on the user); never starts a runtime. */
function withWakeStatus(listed: Loose): Loose {
  if (!Array.isArray(listed.tasks)) return listed;
  const statuses = devTaskWakeStatuses(listed.tasks as never);
  if (!statuses.size) return listed;
  return { ...listed, tasks: (listed.tasks as ListedTask[]).map((task) => statuses.has(task.id) ? { ...task, wakeStatus: statuses.get(task.id) } : task) };
}
/** After the user acts on a task card: wake the task's main Pi chat (auto-advance; delivery rules in dev-tasks-wake.ts). */
function wake(cwd: Project, task: Loose, reason: string) {
  const sessionId = (task.mainSession as { id?: string } | undefined)?.id;
  const engine = (task.mainSession as { engine?: string } | undefined)?.engine;
  if (task.schemaVersion !== 2 || typeof task.id !== "string" || engine !== "pi" || typeof sessionId !== "string") return;
  // A user action restarts the count of consecutive failed sub-agents that still wake the chat.
  resetJobFailures(task.id);
  enqueueWake({ cwd: cwd.actual, taskId: task.id, sessionId, reason, userAction: true });
}
/**
 * The user's task controls (pause/resume, budget, auto-advance, cancel, whole-task revert): same-origin
 * PATCH only, version-checked by the core. Returns null for other actions.
 */
async function control(cwd: Project, input: Loose): Promise<Loose | null> {
  const { id, version } = input;
  switch (input.action) {
    case "pause": return { task: store.pauseTask(cwd, id, version) };
    // "继续推进": the person nudges a task that stopped moving. Same as the automatic wake (and a user action,
    // so it releases a Stop hold); the core's rules still decide whether the chat may proceed.
    case "wake": {
      const task = store.show(cwd, id);
      if (task.schemaVersion !== 2 || ["completed", "cancelled", "reverted"].includes(String(task.status))) throw badRequest("This task has ended or uses an old format. No main chat to wake.");
      wake(cwd, task, "用户点了继续推进");
      retryWakes(String(task.id));
      return { task };
    }
    case "resume": {
      const before = store.show(cwd, id);
      const task = store.resumeTask(cwd, id, version);
      // "Continue" on the card is a user action: wake the chat (releases a Stop hold) and retry kept wakes.
      if (before.paused) { wake(cwd, task, "用户继续了任务"); retryWakes(String(task.id)); }
      return { task };
    }
    case "budget": {
      const before = store.show(cwd, id);
      const task = store.setBudget(cwd, id, version, input.budget);
      if ((before.paused as { reason?: string } | null)?.reason === "budget" && !task.paused) { wake(cwd, task, "用户加了预算，任务继续"); retryWakes(String(task.id)); }
      return { task };
    }
    // Which model a role uses on an existing task; only work dispatched afterwards is affected.
    case "task-roles": return { task: store.setTaskRoles(cwd, id, version, input.roles) };
    case "auto-advance": {
      const before = store.show(cwd, id);
      const task = store.setAutoAdvance(cwd, id, version, input.value);
      // Wakes kept while auto-advance was off are delivered now (and a Stop hold on the chat is released).
      if (before.autoAdvance === false && task.autoAdvance === true) {
        resetJobFailures(String(task.id));
        // A card action: also releases a Stop hold on the main chat when no wake is kept yet.
        const sessionId = (task.mainSession as { id?: string } | undefined)?.id;
        if (typeof sessionId === "string") noteWakeUserAction(sessionId, "prompt");
        retryWakes(String(task.id));
      }
      return { task };
    }
    case "cancel": {
      // Recorded first: refused while a spec prepares or merges, before any job is stopped.
      const draftId = revisionDraftOf(store.show(cwd, id) as never);
      const task = store.cancelTask(cwd, id, version, input.reason);
      // An open revision draft of the cancelled task is abandoned (the user's abandon path).
      abandonRevisionDraft(cwd, draftId);
      // Recorded already: a failing runtime leaves the jobs to the interruption check, never a 500.
      let jobs;
      try { jobs = await cancelTaskJobs(task as never); }
      catch { jobs = { cancelled: [], left: runningJobs(task as never) }; }
      // Stopped jobs settle (job_ended) into the record: return its latest state.
      let latest = task;
      try { latest = store.show(cwd, id); } catch { /* the cancellation itself is recorded */ }
      return { task: latest, jobs };
    }
    case "revert":
      // A one-way door: the user confirms twice in the UI, and the request must say so explicitly.
      if (input.confirm !== true) throw badRequest("Reverting is irreversible. The request requires confirm: true");
      return await revertTask(cwd, id, version) as unknown as Loose;
    case "revise": {
      // "改需求": a revision draft for the task's main chat; the task stays paused until it is confirmed or abandoned.
      const draft = store.startRevision(cwd, id, version);
      return { draft, task: store.show(cwd, id) };
    }
    default: return null;
  }
}
type RunningSpec = { jobs?: { jobId: string; status: string }[] };
/**
 * The user's confirmation of a revision draft (the confirm action on a draft with `revisionOf`):
 * validated first without writing (dry run), then the running jobs of changed or removed specs are
 * stopped through the live main chat (never starting one), then the revision is applied. Jobs that
 * could not be stopped are recorded interrupted. Wakes the main chat and notifies.
 */
async function confirmRevision(cwd: Project, input: Loose, taskId: string): Promise<Loose> {
  const choices = { doors: input.doors, approvedTestCases: input.approvedTestCases, rulings: input.rulings };
  const before = store.show(cwd, taskId);
  const { revision: planned } = store.confirmRevision(cwd, input.draftId, input.version, choices, { dryRun: true });
  let jobs: { cancelled: string[]; left: string[] } = { cancelled: [], left: [] };
  if (planned.stopJobs.length) {
    const stopping = { ...before, specs: (before.specs as RunningSpec[]).map((spec) => ({ ...spec, jobs: (spec.jobs ?? []).filter((job) => planned.stopJobs.includes(job.jobId)) })) };
    try { jobs = await cancelTaskJobs(stopping as never); }
    catch { jobs = { cancelled: [], left: planned.stopJobs }; }
  }
  const { task, revision } = store.confirmRevision(cwd, input.draftId, input.version, choices, { cancelledJobs: jobs.cancelled });
  notifyTaskChange(before as never, task as never, { cwd: cwd.actual });
  // A pause set before the revision (the user's, or a used-up budget) is restored: no wake then.
  if (!task.paused) {
    const changes = [...revision.changed, ...revision.added];
    wake(cwd, task, `用户确认了需求修订${changes.length ? `，重新开始/新增子 Spec：${changes.join("、")}` : ""}${revision.dropped.length ? `；删除：${revision.dropped.join("、")}` : ""}`);
    retryWakes(taskId);
  }
  return { task, revision, jobs };
}
const ARTIFACTS = ["log", "diff", "review"] as const;
export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const cwd = await cwdOf(params.get("cwd"));
    const id = params.get("id");
    const document = params.get("document");
    const headers = { "Cache-Control": "no-store" };
    const draftId = params.get("draftId");
    if (draftId) {
      const draft = store.loadDraft(cwd, draftId) as { revisionOf?: string };
      // A revision keeps its task's own target; a new draft shows how confirming would carry the task out.
      return NextResponse.json({ draft, ...store.loadPlan(cwd, draftId), alignment: store.readAlignment(cwd, draftId), ...(draft.revisionOf ? {} : { target: implementationTarget(cwd.actual) }) }, { headers });
    }
    if (params.get("config")) return NextResponse.json(store.readConfig(cwd), { headers });
    // A final review round's issues (final-review/round-<n>.json), read only on request.
    if (id && params.has("finalReview")) return NextResponse.json(store.readFinalReviewIssues(cwd, id, params.get("finalReview")), { headers });
    const specId = params.get("specId");
    if (id && specId !== null) {
      // Pipeline artifacts, read only on request: a bare check log name, a diff package number, or a
      // review's issues (round number or "tests").
      if (params.get("artifacts")) return NextResponse.json(store.listSpecArtifacts(cwd, id, specId), { headers });
      const kind = ARTIFACTS.find((name) => params.has(name));
      if (!kind) throw badRequest("Choose a check log, a diff package or a review");
      return NextResponse.json(store.readSpecArtifact(cwd, id, specId, kind, params.get(kind)), { headers });
    }
    return NextResponse.json(document ? { file: store.readDocument(cwd, id, document) } : withWakeStatus(withInterruptions(cwd, store.list(cwd))), { headers });
  } catch (error) { return failure(error); }
}
async function mutate(request: Request) {
  try {
    if (!isSameOrigin(request)) throw new HttpError(403, "Cross-origin mutation rejected");
    // These actions are the user's (confirm, hands-off, archive, rulings…); the agents have tools of their own. A
    // browser always sends Origin or Sec-Fetch-Site, so a bare script request is refused. This is a guard rail, not a
    // boundary: an agent on the same machine can still forge the header.
    if (!request.headers.get("origin") && !request.headers.get("sec-fetch-site")) throw new HttpError(403, "A browser request is required");
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) throw new HttpError(415, "Expected application/json");
    const body = await parseJsonWithinLimit(request, 256 * 1024);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("Expected task settings");
    const input = body as Record<string, unknown>;
    const cwd = await cwdOf(input.cwd);
    const controlled = await control(cwd, input);
    if (controlled) return NextResponse.json(controlled);
    if (input.action === "confirm") {
      // A revision draft updates its existing task (keeping that task's target).
      const revisionOf = (store.loadDraft(cwd, input.draftId) as { revisionOf?: string }).revisionOf;
      if (revisionOf) return NextResponse.json(await confirmRevision(cwd, input, revisionOf));
      const target = await targetOf(cwd);
      const task = store.confirmDraft(cwd, input.draftId, input.version, { doors: input.doors, approvedTestCases: input.approvedTestCases, rulings: input.rulings, workspace: input.workspace, ...target });
      wake(cwd, task, "用户确认了方案，任务已创建");
      return NextResponse.json({ task });
    }
    // Clean-up of finished tasks: hide/restore in the list, or delete the records (and the hidden Git refs of its merges).
    if (input.action === "archive-task") return NextResponse.json({ task: store.archiveTask(cwd, input.id, input.version, input.archived) });
    if (input.action === "delete-task") {
      const task = store.deleteTask(cwd, input.id, input.version);
      return NextResponse.json({ deleted: input.id, ...deleteHiddenRefs(task) });
    }
    if (input.action === "accept-final-review") return NextResponse.json(await acceptFinalReview(cwd, input));
    if (input.action === "complete") {
      const task = await completeTask(cwd, input);
      return NextResponse.json({ task, ...deleteHiddenRefs(task) });
    }
    // The user's pipeline decisions: approve a one-way spec, or reject it with a reason.
    if (input.action === "spec-approve") {
      const task = store.approveSpec(cwd, input.id, input.version, input.specId);
      wake(cwd, task, `用户通过了子 Spec ${String(input.specId)}`);
      return NextResponse.json({ task });
    }
    if (input.action === "spec-reject") {
      if (typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > 500) throw badRequest("Provide a rejection reason of up to 500 characters.");
      const task = store.rejectSpec(cwd, input.id, input.version, input.specId, input.reason);
      wake(cwd, task, `用户驳回了子 Spec ${String(input.specId)}：${input.reason.trim().slice(0, 300)}`);
      return NextResponse.json({ task });
    }
    // After three review outputs without a verdict: run the review again on the same tests/code (not a rejection).
    if (input.action === "spec-retry-review") {
      const task = store.retryReview(cwd, input.id, input.version, input.specId);
      wake(cwd, task, `用户让子 Spec ${String(input.specId)} 的审查重新进行`);
      return NextResponse.json({ task });
    }
    if (input.action === "checks") {
      const task = store.setChecks(cwd, input.id, input.version, input.checks);
      wake(cwd, task, "用户填写了检查命令");
      return NextResponse.json({ task });
    }
    if (input.action === "spec-door") return NextResponse.json({ task: store.setSpecDoor(cwd, input.id, input.version, input.specId, input.door, "user") });
    if (input.action === "draft-roles") return NextResponse.json({ draft: store.setDraftRoles(cwd, input.draftId, input.version, input.roles) });
    // The hands-off switch (the person's alone): chosen on a draft once the alignment is clear, or later on a task.
    if (input.action === "draft-autonomy") return NextResponse.json({ draft: store.setDraftAutonomy(cwd, input.draftId, input.version, input.autonomy) });
    if (input.action === "task-autonomy") {
      let task = store.setTaskAutonomy(cwd, input.id, input.version, input.autonomy);
      if (input.autonomy === "hands-off") {
        // One-way specs already waiting for the person are approved now, as the switch pre-authorizes.
        for (const spec of (task.specs as Array<{ id: string; status: string }>).filter((item) => item.status === "awaiting_approval")) task = store.approveSpec(cwd, task.id, task.version, spec.id);
        wake(cwd, task, "用户设为无人介入：单向门与任务完成由你按预授权自动完成");
      }
      return NextResponse.json({ task });
    }
    if (input.action === "draft-title") return NextResponse.json({ draft: store.setDraftTitle(cwd, input.draftId, input.version, input.title) });
    if (input.action === "draft-state") {
      if (input.state !== "reviewing" && input.state !== "planning") throw badRequest("Only reviewing or planning can be requested here");
      // Only the user's "send back" from awaiting_confirmation; forward moves belong to the agents.
      if ((store.loadDraft(cwd, input.draftId) as { state?: string }).state !== "awaiting_confirmation") throw badRequest("Only a draft awaiting confirmation can be sent back");
      return NextResponse.json({ draft: store.setDraftState(cwd, input.draftId, input.version, input.state) });
    }
    if (input.action === "config") return NextResponse.json({ config: store.writeConfig(cwd, input.roles, input.version) });
    if (input.action === "abandon") {
      const revisionOf = (store.loadDraft(cwd, input.draftId) as { revisionOf?: string }).revisionOf;
      const before = revisionOf ? store.show(cwd, revisionOf) : null;
      store.abandonDraft(cwd, input.draftId, input.version);
      // An abandoned revision ends the task's revision pause: a card action that continues the task.
      if (revisionOf) {
        const task = store.show(cwd, revisionOf);
        notifyTaskChange(before as never, task as never, { cwd: cwd.actual });
        if ((before?.paused as { reason?: string } | null)?.reason === "revision" && !task.paused) { wake(cwd, task, "用户放弃了需求修订，任务按原需求继续"); retryWakes(revisionOf); }
      }
      return NextResponse.json({ ok: true });
    }
    if (input.action === "setup") return NextResponse.json({ workflow: store.setup(cwd) });
    if (input.action === "prepare") return NextResponse.json({ task: store.prepare(cwd, input.id) });
    if (input.action === "link") return NextResponse.json({ task: store.linkSession(cwd, input.id, input.session) });
    if (input.document !== undefined) return NextResponse.json({ file: store.writeDocument(cwd, input.id, input.document, input.content, input.version) });
    return NextResponse.json({ task: store.update(cwd, input.id, input.version, input.patch) });
  } catch (error) { return failure(error); }
}
export function POST() {
  return NextResponse.json({ error: "Creating tasks through POST is no longer supported; confirm a draft instead" }, { status: 405, headers: { Allow: "GET, PATCH" } });
}
export const PATCH = mutate;
