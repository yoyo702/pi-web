/* eslint-disable @typescript-eslint/no-require-imports */
import { NextResponse } from "next/server";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { badRequest, errorResponse, HttpError } from "@/lib/http-error";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { parseJsonWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import { getRpcSession } from "@/lib/rpc-manager";
import { interruptedPiSubagents } from "@/lib/pi-subagent-store";
import { classifyTargetFailure, targetFailureMessage } from "@/lib/dev-tasks-target";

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
  setDraftState(cwd: Project, id: unknown, version: unknown, state: unknown): Loose;
  setDraftRoles(cwd: Project, id: unknown, version: unknown, roles: unknown): Loose;
  abandonDraft(cwd: Project, id: unknown, version: unknown): Loose;
  confirmDraft(cwd: Project, id: unknown, version: unknown, input: Loose): Loose;
  setSpecDoor(cwd: Project, id: unknown, version: unknown, specId: unknown, door: unknown, by: string): Loose;
  completeTask(cwd: Project, id: unknown, version: unknown): Loose;
  approveSpec(cwd: Project, id: unknown, version: unknown, specId: unknown): Loose;
  rejectSpec(cwd: Project, id: unknown, version: unknown, specId: unknown, reason: unknown): Loose;
  setChecks(cwd: Project, id: unknown, version: unknown, checks: unknown): Loose;
  readSpecArtifact(cwd: Project, id: unknown, specId: unknown, kind: "log" | "diff" | "review", name: unknown): Loose;
  listSpecArtifacts(cwd: Project, id: unknown, specId: unknown): Loose;
  markInterrupted(cwd: Project, id: unknown, activeJobIds: string[]): Loose;
};
export const dynamic = "force-dynamic";

async function cwdOf(value: unknown): Promise<Project> {
  if (typeof value !== "string" || !isAbsolute(value)) throw badRequest("Select a project directory");
  const cwd = await realpath(value);
  if (!isExistingFilePathAllowed(cwd, await getAllowedFileRoots())) throw new HttpError(403, "Open or select this project first");
  if (!(await stat(cwd)).isDirectory()) throw badRequest("Project directory must be a folder");
  // Records live in the main repository, so a worktree needs that repository opened too.
  // Resolved once here (cached for a few seconds) and handed to the store.
  const project = store.locateBase(cwd);
  if (!isExistingFilePathAllowed(project.base, await getAllowedFileRoots())) throw new HttpError(403, `请先打开主仓库 ${project.base}`);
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
  if (!branch || branch === "HEAD") throw new HttpError(409, "当前处于分离的 HEAD，没有分支可以锁定为合并目标：请先切换到目标分支再确认");
  return { targetBranch: branch, targetPath: project.actual, targetRelative: prefix.replace(/\/+$/, "") };
}
/** After the user completes a pipeline task: its hidden refs (refs/dev-tasks/<id>/*) are no longer needed. */
function deleteHiddenRefs(task: Loose): Loose {
  if (typeof task.targetPath !== "string" || typeof task.id !== "string") return {};
  try { return { deletedRefs: gitops.deleteHiddenRefs(task.targetPath, task.id) }; }
  catch (error) { return { cleanup: `任务已完成，但没能删除隐藏引用 refs/dev-tasks/${task.id}/：${error instanceof Error ? error.message : String(error)}` }; }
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
type ListedTask = { id: string; schemaVersion: number; status: string; legacy?: boolean; targetBranch?: string; mainSession?: { id: string }; specs?: ListedSpec[] };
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
    if (!task.specs?.some((spec) => spec.jobs?.some((job) => job.status === "running"))) return task;
    // A failed reconciliation (e.g. a concurrent write) leaves the record as read; the next read retries.
    try { return store.markInterrupted(cwd, task.id, knownJobs(task.mainSession.id)); } catch { return task; }
  });
  return { ...listed, tasks };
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
    if (draftId) return NextResponse.json({ draft: store.loadDraft(cwd, draftId), ...store.loadPlan(cwd, draftId) }, { headers });
    if (params.get("config")) return NextResponse.json(store.readConfig(cwd), { headers });
    const specId = params.get("specId");
    if (id && specId !== null) {
      // Pipeline artifacts, read only on request: a bare check log name, a diff package number, or a
      // review's issues (round number or "tests").
      if (params.get("artifacts")) return NextResponse.json(store.listSpecArtifacts(cwd, id, specId), { headers });
      const kind = ARTIFACTS.find((name) => params.has(name));
      if (!kind) throw badRequest("Choose a check log, a diff package or a review");
      return NextResponse.json(store.readSpecArtifact(cwd, id, specId, kind, params.get(kind)), { headers });
    }
    return NextResponse.json(document ? { file: store.readDocument(cwd, id, document) } : withInterruptions(cwd, store.list(cwd)), { headers });
  } catch (error) { return failure(error); }
}
async function mutate(request: Request) {
  try {
    if (!isSameOrigin(request)) throw new HttpError(403, "Cross-origin mutation rejected");
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) throw new HttpError(415, "Expected application/json");
    const body = await parseJsonWithinLimit(request, 256 * 1024);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("Expected task settings");
    const input = body as Record<string, unknown>;
    const cwd = await cwdOf(input.cwd);
    if (input.action === "confirm") {
      const target = await targetOf(cwd);
      return NextResponse.json({ task: store.confirmDraft(cwd, input.draftId, input.version, { doors: input.doors, approvedTestCases: input.approvedTestCases, rulings: input.rulings, ...target }) });
    }
    if (input.action === "complete") {
      const task = store.completeTask(cwd, input.id, input.version);
      return NextResponse.json({ task, ...deleteHiddenRefs(task) });
    }
    // The user's pipeline decisions: approve a one-way spec, or reject it with a reason.
    if (input.action === "spec-approve") return NextResponse.json({ task: store.approveSpec(cwd, input.id, input.version, input.specId) });
    if (input.action === "spec-reject") {
      if (typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > 500) throw badRequest("驳回需要填写原因（最多 500 字）");
      return NextResponse.json({ task: store.rejectSpec(cwd, input.id, input.version, input.specId, input.reason) });
    }
    if (input.action === "checks") return NextResponse.json({ task: store.setChecks(cwd, input.id, input.version, input.checks) });
    if (input.action === "spec-door") return NextResponse.json({ task: store.setSpecDoor(cwd, input.id, input.version, input.specId, input.door, "user") });
    if (input.action === "draft-roles") return NextResponse.json({ draft: store.setDraftRoles(cwd, input.draftId, input.version, input.roles) });
    if (input.action === "draft-state") {
      if (input.state !== "reviewing" && input.state !== "planning") throw badRequest("Only reviewing or planning can be requested here");
      // Only the user's "send back" from awaiting_confirmation; forward moves belong to the agents.
      if ((store.loadDraft(cwd, input.draftId) as { state?: string }).state !== "awaiting_confirmation") throw badRequest("Only a draft awaiting confirmation can be sent back");
      return NextResponse.json({ draft: store.setDraftState(cwd, input.draftId, input.version, input.state) });
    }
    if (input.action === "config") return NextResponse.json({ config: store.writeConfig(cwd, input.roles, input.version) });
    if (input.action === "abandon") { store.abandonDraft(cwd, input.draftId, input.version); return NextResponse.json({ ok: true }); }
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
