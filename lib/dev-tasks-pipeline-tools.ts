import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { PiSubagentRuntime } from "./pi-subagent-runtime";
import type { DevTaskUsageRole } from "./dev-tasks-types";
import { flushDevTaskUsage, recordTaskUsage } from "./dev-tasks-usage";
import { notifyTaskChange } from "./dev-tasks-notify";
import { enqueueWake, MAX_FAILED_JOB_WAKES, noteJobEnd } from "./dev-tasks-wake";

// Spec pipeline tools (phase 2): each tool runs one server-gated step for a confirmed spec —
// worktree preparation, test-first, test review, implementation, green check, code review with fix
// rounds, and squash merge. Every gate is decided by the core state machine (server/dev-tasks/pipeline.cjs).

type RoleModel = { provider: string; model: string; thinkingLevel: ThinkingLevel };
type Job = { role: string; phase: string; jobId: string; status: string; startedAt: string; endedAt?: string; headSha?: string };
type Issue = { id: string; severity: string; text: string; file?: string; line?: number };
type Counts = { critical: number; important: number; minor: number };
// Since the final review wave, issues live in their own file and the record keeps counts; older records keep them inline.
type IssueRecord = { issues?: Issue[]; counts?: Counts; issuesFile?: string; issuesTruncated?: number };
type Review = IssueRecord & { round: number; jobId: string; reviewedSha?: string; specAxis: string; standardsAxis: string; at: string };
type CheckEntry = { kind: string; file: string; exit: number | null; at: string; restored?: string[]; modified?: string[] };
type Spec = {
  id: string; title: string; status: string; door: string; dependsOn: string[]; testCases: { file: string }[];
  worktree: { path: string; branch: string; baseSha: string } | null; baseSha?: string; jobs: Job[];
  testGate: { redSha: string; redLog: string; redAt: string; reviewPassed: boolean } | null; reviews: Review[]; fixRounds: number;
  green?: { sha: string; log: string; at: string } | null;
  testReview?: IssueRecord & { passed: boolean; at: string };
  blockedReason?: string; blockedFrom?: string; interruptedFrom?: string; merge: unknown; checksLog: CheckEntry[];
};
type Checks = { install?: string; baseline: string[]; test: string; postMerge: string[]; timeoutSeconds?: number; linkDependencies?: boolean };
type Decision = { at: string; kind: string; specId?: string; detail: string; by: string; sha?: string };
type Task = {
  schemaVersion: number; id: string; version: string; title: string; status: string; stage: string; size: "small" | "full";
  mainSession: { id: string }; roles: Record<string, RoleModel | null>; specs: Spec[]; decisions: Decision[];
  targetBranch?: string; targetPath?: string; targetRelative?: string; checks?: Checks;
  paused?: { reason: string; draftId?: string } | null;
  budget?: { maxCalls: number | null; maxCost: number | null };
  usage?: { calls: number };
};
export type PipelineCore = {
  show(cwd: string, id: string): unknown;
  resolveRoot(cwd: string, options?: { create?: boolean }): { directory: string };
  locateBase(cwd: string): { base: string };
  excludeArtifacts(cwd: string, relative?: string): void;
  transition(cwd: string, id: string, version: string, specId: string, event: string, data?: unknown): unknown;
  markInterrupted(cwd: string, id: string, activeJobIds: string[], activeOperations?: string[]): unknown;
  recordCheck(cwd: string, id: string, specId: string, entry: { kind: string; file: string; exit: number | null; restored?: string[]; modified?: string[] }): unknown;
  checkTransition(task: unknown, specId: string, event: string, data?: unknown): void;
  list(cwd: string): { tasks: unknown[] };
  canMerge(task: unknown, specId: string, target: { targetClean: boolean; currentBranch: string; headSha: string }): string[];
  readSpecArtifact(cwd: string, id: string, specId: string, kind: "review", name: string): unknown;
  addUsage(cwd: string, id: string, usage: { calls: number; cost: number; role: DevTaskUsageRole }): unknown;
};
type GitOps = {
  createSpecWorktree(input: { repoRoot: string; targetBranch: string; taskId: string; specId: string }): { path: string; branch: string; baseSha: string };
  linkDependencies(input: { repoRoot: string; worktree: string; relative?: string; enabled?: boolean }): "linked" | "skipped" | "next" | "disabled";
  diffPackage(input: { cwd: string; baseSha: string; head: string; outFile: string }): unknown;
  isClean(cwd: string): boolean;
  currentBranch(cwd: string): string;
  squashMerge(input: { targetPath: string; specBranch: string; expectedBranch: string; message: string; hiddenRef: string; expectedSha?: string }): { commitSha?: string; conflict?: boolean; files?: string[]; empty?: boolean };
  removeSpecWorktree(input: { repoRoot: string; path: string; branch: string; force?: boolean }): void;
  squashInPlace(input: { cwd: string; baseSha: string; trailer: string; message: string }): { commitSha?: string; kept?: boolean; reason?: string };
  trackedChanges(cwd: string): Map<string, string>;
  dirtyPaths(cwd: string, limit?: number): string[];
  restoreTracked(cwd: string, files: string[]): string[];
  mergeBase(cwd: string, branch: string): string;
};
type CheckResult = { exit: number | null; timedOut: boolean; logFile: string };
type Runner = { runCheck(input: { cwd: string; command: string; kind: string; taskId: string; specId: string; logDir: string; timeoutSeconds: number }): Promise<CheckResult> };

export interface PipelineDeps {
  runtime: PiSubagentRuntime;
  sessionId(): string;
  core(): PipelineCore;
  call<T>(fn: () => T): T;
  response(value: unknown): { content: { type: "text"; text: string }[]; details: unknown };
  mainModel(ctx: ExtensionContext): RoleModel | null;
}

/* eslint-disable @typescript-eslint/no-require-imports */
let gitLoaded: GitOps | undefined, runLoaded: Runner | undefined;
const gitops = (): GitOps => gitLoaded ??= require("@/server/dev-tasks/gitops.cjs") as GitOps;
const runner = (): Runner => runLoaded ??= require("@/server/dev-tasks/run.cjs") as Runner;
/* eslint-enable @typescript-eslint/no-require-imports */

declare global { var __devTasksPipelineOps: Set<string> | undefined; var __devTasksPipelineLocks: Map<string, Promise<void>> | undefined; }
// Prepare/red-check/green-check/merge operations in flight in this process, keyed `<taskId>/<specId>`.
const operations = () => globalThis.__devTasksPipelineOps ??= new Set();
/**
 * Process-wide queue per key (on globalThis, so HMR copies and duplicate module instances share it):
 * merges into one target, and worktree creation in one repository, run one at a time.
 */
export async function withLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  const locks = globalThis.__devTasksPipelineLocks ??= new Map();
  const previous = locks.get(key) ?? Promise.resolve();
  let release: () => void = () => {};
  const current = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => current);
  locks.set(key, tail);
  try { await previous; return await work(); }
  finally { release(); if (locks.get(key) === tail) locks.delete(key); }
}
const real = (path: string) => { try { return realpathSync(path); } catch { return path; } };
/** True when `dir` is `root` or a folder below it (real paths). */
const inside = (dir: string, root: string) => { const rel = relative(real(root), real(dir)); return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel)); };
/** Spec branch: `dev-tasks/<id prefix ≤24>-<uuid8>/<specId>`, always keeping the task id's unique suffix. */
export function specBranch(taskId: string, specId: string): string {
  const match = /^(.*)-([a-z0-9]{8})$/.exec(taskId);
  const suffix = match ? match[2] : createHash("sha256").update(taskId).digest("hex").slice(0, 8);
  const prefix = (match ? match[1] : taskId).slice(0, 24).replace(/-+$/, "") || "task";
  return `dev-tasks/${prefix}-${suffix}/${specId}`;
}
const branchKey = (taskId: string) => specBranch(taskId, "x").split("/")[1];

const ID = { type: "string", minLength: 1, maxLength: 90 } as const;
const VERSION = { type: "string", minLength: 1, maxLength: 64 } as const;
const IMPLEMENTER = "实施者", REVIEWER = "代码审查者";
const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];
const THINKING: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];
const ENDED = ["completed", "failed", "cancelled", "timed_out"];
const WORK_PHASES = ["implement", "fix", "merge_target"];
const MAX_TEXT = 16000;
const INSTALL_NEEDED = "需要安装依赖：请在检查命令中填写 install（例如 npm ci）";

const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 }).trim();
/** True when the git command exits 0 (`diff --quiet`: no differences). */
const gitQuiet = (cwd: string, args: string[]) => { try { git(cwd, args); return true; } catch { return false; } };
const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
const clip = (value: string, max: number) => value.length > max ? `${value.slice(0, max - 1)}…` : value;
const short = (sha: string) => sha.slice(0, 12);
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
/** One thinking step up for fix rounds 4–5 (off→…→xhigh; xhigh and max stay). */
export function raiseThinking(level: ThinkingLevel): ThinkingLevel {
  const index = THINKING.indexOf(level);
  return index >= 0 && index < THINKING.length - 1 ? THINKING[index + 1] : level;
}
/** The runtime's highest per-job turn limit. */
const MAX_JOB_TURNS = 200;
/**
 * The turn limit of a new pipeline job within the task's call budget: the remaining calls shared
 * between the running jobs and the new one (each job counts one call per turn), at least 1 while
 * calls remain, at most 200; 0 when the call budget is used up. No call limit: 200.
 */
export function budgetTurns(task: Pick<Task, "budget" | "usage"> & { specs: { jobs?: { status: string }[] }[] }): number {
  const max = task.budget?.maxCalls;
  if (max === null || max === undefined) return MAX_JOB_TURNS;
  const remaining = max - (task.usage?.calls ?? 0);
  if (remaining <= 0) return 0;
  const running = task.specs.reduce((count, spec) => count + (spec.jobs ?? []).filter((job) => job.status === "running").length, 0);
  return Math.min(MAX_JOB_TURNS, Math.max(1, Math.floor(remaining / (running + 1))));
}
/** `<type>: <title>` — feat unless the title already starts with a conventional type word. */
export function commitSubject(title: string): string {
  if (/^(feat|fix|docs|test|refactor|chore)(\([^)]*\))?!?:\s*\S/i.test(title)) return title;
  const word = /^(fix|docs|test|refactor|chore)\b/i.exec(title);
  return `${word ? word[1].toLowerCase() : "feat"}: ${title}`;
}

const lastJob = (spec: Spec, phase: string) => spec.jobs.filter((job) => job.phase === phase).at(-1);
const lastWork = (spec: Spec) => spec.jobs.filter((job) => job.phase === "fix" || job.phase === "merge_target").at(-1);
const lastAnyWork = (spec: Spec) => spec.jobs.filter((job) => WORK_PHASES.includes(job.phase)).at(-1);
const runningJob = (spec: Spec) => spec.jobs.find((job) => job.status === "running");
// The status a red/green check runs in; a spec blocked by an untrustworthy check repeats it from there.
const phaseOf = (spec: Spec) => spec.status === "blocked" && spec.blockedFrom ? spec.blockedFrom : spec.status;
const issueCount = (record: IssueRecord) => record.counts ? record.counts.critical + record.counts.important + record.counts.minor : record.issues?.length ?? 0;
/** The user's latest rejection of a spec (the reason a fix after `rejected` must address). */
export function rejection(task: Pick<Task, "decisions">, spec: Pick<Spec, "id" | "reviews">): string | null {
  const after = spec.reviews.at(-1)?.at ?? "";
  return task.decisions.filter((item) => item.kind === "reject" && item.specId === spec.id && item.at >= after).at(-1)?.detail ?? null;
}

/** After finished implementation work: the green check, a failed one's retry, or the code review. */
function afterWork(spec: Spec, work: Job, retry: string): string {
  if (spec.green && spec.green.at > (work.endedAt ?? work.startedAt)) return "dev_task_spec_review kind=code";
  const green = spec.checksLog.filter((item) => item.kind === "green").at(-1);
  if (green && green.at > (work.endedAt ?? work.startedAt)) return `绿灯验证失败（测试没有通过）：${retry}，note 说明失败的测试（日志 ${green.file}），之后重新 dev_task_spec_green_check`;
  return "dev_task_spec_green_check";
}

/** The next tool call for a spec in its current state (short hint text for the main agent). */
export function nextStep(task: Task, spec: Spec): string {
  const job = runningJob(spec);
  if (job) return `等待子 Agent：tianforge_subagent_result {id: "${job.jobId}", waitSeconds: 30}，结束后 dev_task_spec_job_ended {jobId: "${job.jobId}"}`;
  // The user is revising the requirements: the revision draft goes through plan and review first.
  if (task.paused?.reason === "revision") return `需求修订中（草稿 ${task.paused.draftId ?? "未知"}）：按修订草稿走方案与评审（dev_task_status {draftId}），用户确认或放弃修订前不要推进子 Spec`;
  const tests = lastJob(spec, "tests"), latestReview = spec.reviews.at(-1);
  switch (spec.status) {
    case "pending": {
      const waiting = spec.dependsOn.filter((id) => task.specs.find((item) => item.id === id)?.status !== "merged");
      return waiting.length ? `等待依赖合并：${waiting.join("、")}` : "dev_task_spec_prepare";
    }
    case "preparing": return "准备进行中，等待 dev_task_spec_prepare 返回";
    case "ready": return "dev_task_spec_dispatch phase=tests";
    case "writing_tests": {
      if (!tests || tests.status !== "completed") return "dev_task_spec_dispatch phase=tests";
      const after = tests.endedAt ?? tests.startedAt;
      if (spec.jobs.some((item) => item.phase === "test_review" && item.startedAt > after)) return "测试审查未通过：dev_task_spec_dispatch phase=tests（审查问题会自动带给实施者）";
      const red = spec.checksLog.filter((item) => item.kind === "test").at(-1);
      if (red && red.at > after && red.exit === 0) return "测试没有先失败（红灯验证失败）：dev_task_spec_dispatch phase=tests，note 说明测试必须在实现前失败";
      return "dev_task_spec_red_check";
    }
    case "test_review": {
      const review = lastJob(spec, "test_review");
      return review?.status === "completed" && spec.testGate && review.startedAt > spec.testGate.redAt
        ? "读取审查结果后 dev_task_spec_review_record kind=tests" : "dev_task_spec_review kind=tests";
    }
    case "implementing": {
      const work = lastJob(spec, "implement");
      return work?.status === "completed" ? afterWork(spec, work, "dev_task_spec_dispatch phase=implement") : "dev_task_spec_dispatch phase=implement";
    }
    case "reviewing": return lastJob(spec, "code_review")?.status === "completed" ? "读取审查结果后 dev_task_spec_review_record kind=code" : "dev_task_spec_review kind=code";
    case "fixing": {
      const work = lastWork(spec);
      const retry = work?.phase === "merge_target" ? "dev_task_spec_dispatch phase=merge_target" : "dev_task_spec_dispatch phase=fix";
      if (work?.status === "completed" && (!latestReview || work.startedAt > latestReview.at)) return afterWork(spec, work, retry);
      if (work?.phase === "merge_target") return "dev_task_spec_dispatch phase=merge_target（合入目标分支解决冲突）";
      return `dev_task_spec_dispatch phase=fix（第 ${spec.fixRounds}/5 轮修复）`;
    }
    case "ready_to_merge": return "dev_task_spec_merge";
    case "awaiting_approval": return "停下：单向门需要用户在任务标签中通过（approve），之后 dev_task_spec_merge";
    case "merging": return "合并进行中，等待 dev_task_spec_merge 返回";
    case "dropped": return "已被需求修订删除，不再推进";
    case "merged": return task.specs.every((item) => item.status === "merged" || item.status === "dropped")
      ? "所有子 Spec 已合并：写 summary.md，请用户在任务标签中确认完成" : "已合并；继续其他子 Spec（依赖它的子 Spec 现在可以准备）";
    case "conflict": return `停下交给用户：${spec.blockedReason ?? "合并冲突"}。用户同意后可 dev_task_spec_dispatch phase=merge_target，然后 dev_task_spec_green_check、dev_task_spec_review kind=code`;
    case "blocked": return spec.blockedFrom
      ? `停下交给用户：${spec.blockedReason ?? "检查不可信"}。用户确认这些文件后重新 ${spec.blockedFrom === "writing_tests" ? "dev_task_spec_red_check" : "dev_task_spec_green_check"}`
      : spec.testGate
      ? `停下交给用户：${spec.blockedReason ?? "已阻塞"}。用户同意后 dev_task_spec_dispatch phase=fix`
      : `停下交给用户：${spec.blockedReason ?? "已阻塞"}。问题解决后重新 dev_task_spec_prepare`;
    case "review_failed": return "停下交给用户：5 轮修复后代码审查仍未通过，需要用户决定";
    case "rejected": return "用户驳回：dev_task_spec_dispatch phase=fix（驳回理由会自动带给实施者），然后 dev_task_spec_green_check、dev_task_spec_review kind=code";
    case "interrupted": return ({
      preparing: "中断于准备：重新 dev_task_spec_prepare", writing_tests: "中断于写测试：重新 dev_task_spec_dispatch phase=tests",
      test_review: "中断于测试审查：重新 dev_task_spec_review kind=tests", implementing: "中断于实施：重新 dev_task_spec_dispatch phase=implement",
      reviewing: "中断于代码审查：重新 dev_task_spec_review kind=code",
      fixing: "中断于修复：重新 dev_task_spec_dispatch phase=fix", merge_target: "中断于合入目标分支：重新 dev_task_spec_dispatch phase=merge_target",
      merging: "中断于合并：确认目标工作区干净后重新 dev_task_spec_merge",
    } as Record<string, string>)[spec.interruptedFrom ?? ""] ?? "已中断：读取状态后重新执行中断的步骤";
    default: return "没有流水线步骤（第一期任务用 dev_task_spec_update）";
  }
}

function summary(task: Task) {
  return { id: task.id, version: task.version, title: task.title, status: task.status, stage: task.stage, size: task.size, targetBranch: task.targetBranch,
    specs: task.specs.map((spec) => ({ id: spec.id, title: spec.title, status: spec.status, door: spec.door, dependsOn: spec.dependsOn, fixRounds: spec.fixRounds,
      ...(spec.blockedReason ? { blockedReason: spec.blockedReason } : {}), ...(spec.interruptedFrom ? { interruptedFrom: spec.interruptedFrom } : {}),
      worktree: spec.worktree?.path ?? null, jobs: spec.jobs.map(({ jobId, phase, status }) => ({ jobId, phase, status })),
      testGate: spec.testGate ? { redSha: spec.testGate.redSha, reviewPassed: spec.testGate.reviewPassed } : null,
      green: spec.green ? { sha: spec.green.sha } : null,
      latestReview: spec.reviews.at(-1) ? { round: spec.reviews.at(-1)!.round, specAxis: spec.reviews.at(-1)!.specAxis, standardsAxis: spec.reviews.at(-1)!.standardsAxis,
        reviewedSha: spec.reviews.at(-1)!.reviewedSha ?? null, issues: issueCount(spec.reviews.at(-1)!) } : null,
      merge: spec.merge })) };
}

export function createPipeline(deps: PipelineDeps) {
  const { runtime, core, call } = deps;
  const load = (cwd: string, id: string) => call(() => core().show(cwd, id)) as Task;
  const isPipeline = (task: Task) => task.schemaVersion === 2 && Boolean(task.targetBranch);
  const records = (cwd: string, task: Task) => join(core().resolveRoot(cwd).directory, task.id);
  const specFolder = (cwd: string, task: Task, spec: Spec) => join(records(cwd, task), "specs", spec.id);
  // The target folder inside its repository ("" at the top). Recorded at confirmation; older tasks compute it.
  const relatives = new Map<string, string>();
  const relativeOf = (task: Task) => {
    if (typeof task.targetRelative === "string") return task.targetRelative;
    let value = relatives.get(task.targetPath!);
    if (value === undefined) {
      try { value = relative(real(git(task.targetPath!, ["rev-parse", "--show-toplevel"])), real(task.targetPath!)); } catch { value = ""; }
      relatives.set(task.targetPath!, value);
    }
    return value;
  };
  // Where the agents and checks run: the target folder inside the spec worktree (small tasks: the target itself).
  const workdir = (task: Task, spec: Spec) => spec.worktree ? join(spec.worktree.path, relativeOf(task)) : task.targetPath!;
  // Where the implementer may write: the whole spec worktree (small tasks: the target folder).
  const writeRootOf = (task: Task, spec: Spec) => spec.worktree?.path ?? task.targetPath!;
  const baseOf = (spec: Spec) => spec.worktree?.baseSha ?? spec.baseSha;
  const specOf = (task: Task, specId: string) => {
    const spec = task.specs.find((item) => item.id === specId);
    if (!spec) throw new Error(`Spec not found: ${specId}`);
    return spec;
  };
  // The report the implementer writes inside its own directory (dev-tasks/ is Git-excluded there).
  const reportIn = (dir: string, task: Task, spec: Spec) => join(dir, "dev-tasks", task.id, "specs", spec.id, "report.md");
  function collectReport(cwd: string, task: Task, spec: Spec) {
    const source = reportIn(workdir(task, spec), task, spec), target = join(specFolder(cwd, task, spec), "report.md");
    try { if (source !== target && existsSync(source)) { mkdirSync(dirname(target), { recursive: true }); copyFileSync(source, target); } } catch { /* the report is advisory */ }
  }
  /** A review's issues: inline on older records, otherwise read from its issues file. */
  function issuesOf(cwd: string, task: Task, spec: Spec, record: IssueRecord, name: string): Issue[] {
    if (record.issues) return record.issues;
    if (!record.issuesFile) return [];
    try { return (call(() => core().readSpecArtifact(cwd, task.id, spec.id, "review", name)) as { issues: Issue[] }).issues; }
    catch { return []; }
  }

  /**
   * Settles ended jobs and marks lost ones interrupted (only from the task's main chat, whose
   * runtime owns the jobs). Called before every spec tool and by dev_task_status.
   */
  function sync(cwd: string, taskId: string): Task {
    let task = load(cwd, taskId);
    if (!isPipeline(task) || task.mainSession.id !== deps.sessionId() || task.status === "completed") return task;
    for (const spec of task.specs) for (const job of spec.jobs) {
      if (job.status !== "running") continue;
      const record = runtime.get(job.jobId);
      if (!record || !ENDED.includes(record.status)) continue;
      const prior = task;
      task = call(() => core().transition(cwd, taskId, task.version, spec.id, "job_ended", { jobId: job.jobId, status: record.status })) as Task;
      notifyTaskChange(prior, task, { cwd });
      collectReport(cwd, task, spec);
    }
    const active = runtime.list().filter((job) => job.status === "running").map((job) => job.id);
    const prefix = `${taskId}/`;
    const busy = [...operations()].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
    const settled = call(() => core().markInterrupted(cwd, taskId, active, busy)) as Task;
    notifyTaskChange(task, settled, { cwd });
    return settled;
  }
  function pipelineTask(cwd: string, taskId: string): Task {
    const task = sync(cwd, taskId);
    if (task.schemaVersion !== 2 || !task.targetBranch || !task.targetPath) throw new Error("这个任务没有锁定 Git 目标分支，不走实施流水线；用 dev_task_spec_update 更新进度");
    if (task.mainSession.id !== deps.sessionId()) throw new Error("请在这个任务的主聊天中推进流水线：子 Agent 由主聊天的运行时管理");
    return task;
  }
  const step = (cwd: string, task: Task, spec: Spec, event: string, data?: unknown) => {
    const latest = load(cwd, task.id);
    const next = call(() => core().transition(cwd, task.id, latest.version, spec.id, event, data)) as Task;
    notifyTaskChange(latest, next, { cwd });
    return next;
  };
  const result = (task: Task, specId: string, extra: Record<string, unknown> = {}) =>
    deps.response({ ...extra, task: summary(task), specId, next: nextStep(task, specOf(task, specId)) });
  async function exclusive<T>(task: Task, spec: Spec, work: () => Promise<T>): Promise<T> {
    const key = `${task.id}/${spec.id}`;
    if (operations().has(key)) throw new Error(`子 Spec ${spec.id} 正在执行另一个准备、检查或合并步骤`);
    operations().add(key);
    try { return await work(); } finally { operations().delete(key); }
  }
  const onTarget = (task: Task) => {
    const branch = gitops().currentBranch(task.targetPath!);
    if (branch !== task.targetBranch) throw new Error(`目标工作区当前分支是 ${branch}，不是任务锁定的 ${task.targetBranch}`);
  };
  /** A red/green check in the user's checkout saw tracked files change: block the spec (409-style result), nothing restored. */
  function blockedByCheck(cwd: string, task: Task, spec: Spec, reason: string) {
    const next = step(cwd, task, spec, "check_blocked", { reason: clip(reason, 2000) });
    return result(next, spec.id, { blocked: true, error: `409：${reason}` });
  }
  // Check artifacts (fixed dist dir, linked node_modules, dev-tasks/) never show up in Git status.
  const excludeArtifacts = (task: Task) => call(() => core().excludeArtifacts(task.targetPath!, relativeOf(task)));
  /** Small tasks work in the user's checkout: it must hold no uncommitted work of the user's (409 otherwise). */
  function requireCleanTarget(task: Task) {
    excludeArtifacts(task);
    if (gitops().isClean(task.targetPath!)) return;
    const dirty = gitops().dirtyPaths(task.targetPath!, 20);
    throw new Error(`409：目标工作区有未提交的改动${dirty.length ? `（${dirty.join("、")}）` : "（或有进行中的合并/变基）"}，先提交或暂存后再继续，避免把你的改动带进 Agent 的提交`);
  }
  /**
   * Runs one check command and records it. In a spec worktree (agent-owned) tracked files the check
   * changed (that were unchanged before) are restored afterwards. In the user's checkout (the target
   * path or below: small-task checks, post-merge checks) nothing is ever restored: a concurrent edit
   * of the user's cannot be told apart, so changed files are only recorded and the run is
   * `untrusted` — the caller must block the spec instead of using its result as a gate.
   */
  async function check(cwd: string, task: Task, spec: Spec, kind: string, command: string, dir: string) {
    // Spec worktrees live beside the repository (<repo>-worktrees/…), never inside the target path.
    const restore = !inside(dir, task.targetPath!);
    excludeArtifacts(task);
    const timeoutSeconds = Math.min(3600, Math.max(60, task.checks?.timeoutSeconds ?? 900));
    const before = gitops().trackedChanges(dir);
    const run = await runner().runCheck({ cwd: dir, command, kind, taskId: task.id, specId: spec.id, logDir: join(specFolder(cwd, task, spec), "checks"), timeoutSeconds });
    let changed: string[] = [];
    try { changed = [...gitops().trackedChanges(dir).keys()].filter((file) => !before.has(file)); } catch { /* reported by the next Git step */ }
    const restored = restore && changed.length ? gitops().restoreTracked(dir, changed) : [];
    const modified = changed.filter((file) => !restored.includes(file));
    call(() => core().recordCheck(cwd, task.id, spec.id, { kind, file: relative(records(cwd, task), run.logFile), exit: run.exit, restored, modified }));
    const ok = run.exit === 0 && !run.timedOut;
    const notes = [restored.length ? `已恢复检查改动的已跟踪文件：${restored.slice(0, 20).join("、")}` : "",
      modified.length ? `检查改动了已跟踪文件（没有恢复）：${modified.slice(0, 20).join("、")}` : ""].filter(Boolean).map((note) => `；${note}`).join("");
    const untrusted = !restore && modified.length > 0;
    const reason = untrusted ? `检查运行期间这些已跟踪文件被改动：${modified.slice(0, 20).join("、")}，请确认后重新运行（${kind} 检查日志：${run.logFile}）` : "";
    return { ...run, ok, restored, modified, untrusted, reason, describe: `${kind} 检查${run.timedOut ? "超时" : `退出码 ${run.exit ?? "无"}`}：${command}；日志：${run.logFile}${notes}` };
  }
  function roleModel(task: Task, role: "implementer" | "codeReviewer", ctx: ExtensionContext): RoleModel {
    const configured = task.roles?.[role] ?? null;
    if (configured && !ctx.modelRegistry.find(configured.provider, configured.model)) throw new Error(`Model for role ${role} not found: ${configured.provider}/${configured.model}`);
    const selected = configured ?? deps.mainModel(ctx);
    if (!selected) throw new Error(`Select a model before running the ${role} role`);
    return selected;
  }
  async function spawnFor(cwd: string, task: Task, spec: Spec, ctx: ExtensionContext, signal: AbortSignal | undefined,
    input: { role: "implementer" | "codeReviewer"; phase: string; text: string; thinkingLevel?: ThinkingLevel; tools?: string[]; dir: string; writeRoot?: string; dispatch?: Record<string, unknown> }) {
    const selected = roleModel(task, input.role, ctx);
    // The caller flushed the usage batch before its precheck; the latest record bounds this job.
    const maxTurns = budgetTurns(load(cwd, task.id));
    if (!maxTurns) throw new Error("409：预算已用完（模型调用次数），不能派发新的子 Agent；请用户加预算后再继续");
    const job = await runtime.spawn({ agent: input.role === "implementer" ? IMPLEMENTER : REVIEWER, task: clip(input.text, MAX_TEXT), tools: input.tools,
      provider: selected.provider, model: selected.model, thinkingLevel: input.thinkingLevel ?? selected.thinkingLevel,
      maxTurns, timeoutSeconds: 3600, cwd: input.dir, ...(input.writeRoot ? { writeRoot: input.writeRoot } : {}),
      // The job → task/role mapping is bound here, at spawn, so no assistant message can arrive unattributed.
      onUsage: (_job, usage) => recordTaskUsage(core(), { cwd, taskId: task.id, role: input.role }, { cost: { total: usage.cost } }),
      onEnd: (ended) => { flushDevTaskUsage(); jobEndedByServer(cwd, task.id, spec.id, ended.id, ended.status, input.role, input.phase); } }, ctx, signal);
    try { return { job, task: step(cwd, task, spec, "dispatched", { role: input.role, phase: input.phase, jobId: job.id, ...input.dispatch }) }; }
    catch (error) { await runtime.cancel(job.id).catch(() => undefined); throw error; }
  }

  /**
   * A pipeline job ended (completed, failed, cancelled — also on runtime disposal — or timed out):
   * the server records job_ended itself and wakes the main chat (auto-advance). A job the main agent
   * or sync() already settled is left as it is; the wake is still queued once for this end.
   */
  function jobEndedByServer(cwd: string, taskId: string, specId: string, jobId: string, status: string, role: string, phase: string) {
    let task: Task | undefined;
    try { task = load(cwd, taskId); } catch { return; }
    // The runtime ended under the job (shutdown, session deletion): not a job end the core should
    // record — markInterrupted settles the spec as interrupted on the next read or status call.
    const interrupted = status === "interrupted";
    for (let attempt = 0; !interrupted && attempt < 3; attempt++) {
      try {
        if (attempt) task = load(cwd, taskId);
        if (!specOf(task, specId).jobs.some((job) => job.jobId === jobId && job.status === "running")) break;
        const prior = task;
        task = core().transition(cwd, taskId, task.version, specId, "job_ended", { jobId, status }) as Task;
        notifyTaskChange(prior, task, { cwd });
        collectReport(cwd, task, specOf(task, specId));
        break;
      } catch (error) {
        // Only a concurrent write (409) is retried; anything else is settled later by sync().
        if ((error as { status?: unknown } | null)?.status !== 409) break;
      }
    }
    if (!task.mainSession?.id) return;
    const failures = noteJobEnd(taskId, status);
    if (failures > MAX_FAILED_JOB_WAKES) {
      console.warn(`[dev-tasks wakes] task ${taskId}: ${failures} failed sub-agents in a row, not waking its chat until the user acts or a job completes`);
      return;
    }
    const spec = task.specs.find((item) => item.id === specId);
    const label = role === "implementer" ? "实施" : "审查";
    const what = `子 Spec ${specId}${spec ? `「${clip(spec.title, 80)}」` : ""}的${label}子 Agent（${phase}，${jobId}）`;
    enqueueWake({ cwd, taskId, sessionId: task.mainSession.id,
      reason: interrupted ? `${what}因运行时结束（服务器重启或会话关闭）而中断` : `${what}已结束：${status}${failures === MAX_FAILED_JOB_WAKES
        ? `（已连续失败 ${failures} 次：连续失败过多，之后的失败不再自动推进，请向用户说明情况）` : ""}` });
  }

  async function prepare(cwd: string, taskId: string, specId: string) {
    const task = pipelineTask(cwd, taskId), spec = specOf(task, specId);
    const waiting = spec.dependsOn.filter((id) => task.specs.find((item) => item.id === id)?.status !== "merged");
    if (waiting.length) throw new Error(`409：依赖的子 Spec 尚未合并（${waiting.join("、")}），先合并它们再准备 ${spec.id}`);
    if (task.size === "small") {
      call(() => core().checkTransition(task, spec.id, "prepare_started"));
      // The user's own uncommitted work must never end up in agent commits.
      requireCleanTarget(task);
    }
    return exclusive(task, spec, async () => {
      if (task.size === "small") {
        let current = step(cwd, task, spec, "prepare_started");
        try {
          onTarget(task);
          for (const command of task.checks!.baseline) {
            const run = await check(cwd, task, spec, "baseline", command, task.targetPath!);
            if (run.untrusted) throw new Error(`409：${run.reason}`);
            if (!run.ok) throw new Error(run.describe);
          }
          current = step(cwd, current, spec, "prepared", { baseSha: git(task.targetPath!, ["rev-parse", "HEAD"]) });
        } catch (error) { current = step(cwd, current, spec, "prepare_failed", { reason: clip(`准备失败：${message(error)}`, 2000) }); }
        return result(current, specId);
      }
      const repoRoot = core().locateBase(task.targetPath!).base;
      // Keeps dev-tasks/ (and the check artifacts) in the shared info/exclude, so nothing written inside the worktree shows up in Git.
      core().resolveRoot(task.targetPath!, { create: true });
      excludeArtifacts(task);
      call(() => core().checkTransition(task, spec.id, "prepare_started"));
      let worktree: { path: string; branch: string; baseSha: string } | undefined;
      // `git worktree add` (and leftover cleanup) runs one at a time per repository.
      let current = await withLock(`prepare:${real(repoRoot)}`, async () => {
        // A leftover that may hold work refuses (409) before the spec changes state.
        removeLeftover(cwd, task, specBranch(task.id, spec.id), repoRoot);
        const started = step(cwd, task, spec, "prepare_started");
        try { worktree = gitops().createSpecWorktree({ repoRoot, targetBranch: task.targetBranch!, taskId: branchKey(task.id), specId: spec.id }); }
        catch (error) { return step(cwd, started, spec, "prepare_failed", { reason: clip(`准备失败：${message(error)}`, 2000) }); }
        return started;
      });
      if (!worktree) return result(current, specId);
      try {
        const dir = join(worktree.path, relativeOf(task)), install = task.checks!.install;
        const linked = gitops().linkDependencies({ repoRoot, worktree: worktree.path, relative: relativeOf(task), enabled: task.checks!.linkDependencies !== false });
        // Next.js projects (and checks.linkDependencies false) never get the symlink: they install instead.
        if ((linked === "next" || linked === "disabled") && !install && existsSync(join(dir, "package.json")) && !existsSync(join(dir, "node_modules"))) throw new Error(INSTALL_NEEDED);
        const commands = [...(linked !== "linked" && install ? [["install", install]] : []), ...task.checks!.baseline.map((command) => ["baseline", command])];
        for (const [kind, command] of commands) {
          const run = await check(cwd, task, spec, kind, command, dir);
          if (!run.ok) throw new Error(run.describe);
        }
        current = step(cwd, current, spec, "prepared", { worktree });
      } catch (error) {
        const created = worktree;
        await withLock(`prepare:${real(repoRoot)}`, async () => {
          try { gitops().removeSpecWorktree({ repoRoot, path: created.path, branch: created.branch, force: true }); } catch { /* the next prepare reports the leftover */ }
        });
        current = step(cwd, current, spec, "prepare_failed", { reason: clip(`准备失败：${message(error)}`, 2000) });
      }
      return result(current, specId);
    });
  }
  /**
   * Removes the spec branch's worktree left by an interrupted preparation. Only when no task record
   * references it, it is clean and its branch has no commits beyond the target; otherwise 409.
   */
  function removeLeftover(cwd: string, task: Task, branch: string, repoRoot: string) {
    let listing = "";
    try { listing = git(repoRoot, ["worktree", "list", "--porcelain"]); } catch { /* no worktree list: only the branch is checked */ }
    const entry = listing.split("\n\n").find((block) => block.split("\n").includes(`branch refs/heads/${branch}`));
    let path = entry?.split("\n").find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
    // A registered worktree whose directory is gone: prune the registration, then check the branch alone.
    if (path && !existsSync(path)) { git(repoRoot, ["worktree", "prune"]); path = undefined; }
    let branchExists = true;
    try { git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]); } catch { branchExists = false; }
    if (!path && !branchExists) return;
    const where = path ?? branch;
    const owner = (call(() => core().list(cwd)).tasks as Task[]).find((record) => record.specs?.some((item) => item.worktree
      && (item.worktree.branch === branch || (path !== undefined && real(item.worktree.path) === real(path)))));
    if (owner) throw new Error(`409：遗留的 ${where} 被任务 ${owner.id} 的记录引用，不会删除`);
    if (path && !gitops().isClean(path)) throw new Error(`409：遗留的 worktree ${path} 有未提交的修改，不会删除；请先处理`);
    if (branchExists) {
      const ahead = git(repoRoot, ["rev-list", "--count", `refs/heads/${task.targetBranch}..refs/heads/${branch}`]);
      if (ahead !== "0") throw new Error(`409：遗留的分支 ${branch} 有 ${ahead} 个目标分支之外的提交，不会删除；请先处理`);
    }
    if (path) gitops().removeSpecWorktree({ repoRoot, path, branch, force: true });
    else git(repoRoot, ["branch", "-D", branch]);
  }

  async function dispatch(cwd: string, ctx: ExtensionContext, signal: AbortSignal | undefined, input: { taskId: string; specId: string; phase: "tests" | "implement" | "fix" | "merge_target"; note?: string }) {
    // Usage still in the in-memory batch counts before the budget check (a used-up budget pauses the task).
    flushDevTaskUsage();
    const task = pipelineTask(cwd, input.taskId), spec = specOf(task, input.specId);
    // The core decides whether this phase may start now; check before spawning anything.
    precheck(task, spec, "implementer", input.phase);
    if (task.size === "small") { onTarget(task); requireCleanTarget(task); }
    const dir = workdir(task, spec);
    const base = roleModel(task, "implementer", ctx).thinkingLevel;
    const thinkingLevel = input.phase === "fix" && spec.fixRounds >= 4 ? raiseThinking(base) : base;
    const text = implementerText(cwd, task, spec, input.phase, dir, input.note);
    const { job, task: next } = await spawnFor(cwd, task, spec, ctx, signal, { role: "implementer", phase: input.phase, text, thinkingLevel, dir, writeRoot: writeRootOf(task, spec) });
    return result(next, spec.id, { job });
  }
  const precheck = (task: Task, spec: Spec, role: string, phase: string, extra: Record<string, unknown> = {}) =>
    call(() => core().checkTransition(task, spec.id, "dispatched", { role, phase, jobId: "preflight-check", ...extra }));
  const testFiles = (spec: Spec) => [...new Set(spec.testCases.map((item) => item.file))];
  const testCommand = (task: Task, spec: Spec) => task.checks!.test.replace(/\{files\}/g, testFiles(spec).map(quote).join(" "));
  function implementerText(cwd: string, task: Task, spec: Spec, phase: string, dir: string, note?: string) {
    const folder = specFolder(cwd, task, spec), trailer = `Dev-Task: ${task.id}/${spec.id}`;
    const files = testFiles(spec);
    const rejected = phase === "fix" ? rejection(task, spec) : null;
    const testIssues = spec.testReview && !spec.testReview.passed ? issuesOf(cwd, task, spec, spec.testReview, "tests") : [];
    const work: Record<string, string> = {
      tests: `本阶段只写测试：按 spec.md 的测试用例在这些文件中写测试：${files.join("、")}。不要写任何实现代码。测试现在应当失败（实现还不存在）。把测试单独提交（一个或多个只含测试的提交）。`
        + (spec.testReview && !spec.testReview.passed ? `\n上一轮测试审查没有通过，问题：\n${formatIssues(testIssues)}\n按这些问题改写测试。` : ""),
      implement: `本阶段实现：让已提交的测试通过（测试命令：${testCommand(task, spec)}）。不要削弱或删除测试。实现完成后提交。`,
      fix: rejected
        ? `本阶段处理用户的驳回。用户驳回理由：\n${rejected}\n按驳回理由修改实现（必要时同时处理下面最新一轮审查问题），修改后提交。\n最新一轮审查问题：\n${formatIssues(latestIssues(cwd, task, spec))}`
        : `本阶段修复代码审查问题（第 ${spec.fixRounds}/5 轮）。最新一轮审查问题：\n${formatIssues(latestIssues(cwd, task, spec))}\n逐条修复或在报告中说明理由，修复后提交。`,
      merge_target: `本阶段解决合并冲突：在工作目录内运行 \`git merge ${task.targetBranch}\`，解决冲突，确认测试通过后提交合并（提交信息同样带尾注）。`,
    };
    const writeRoot = writeRootOf(task, spec);
    return [
      `你是开发任务 ${JSON.stringify(task.title)} 中子 Spec ${spec.id}（${spec.title}）的实施 Agent。`,
      `工作目录：${dir}。${writeRoot !== dir ? `只在 ${writeRoot} 内修改文件` : "只在这个目录内修改文件"}；bash 命令只在这个目录内运行，绝不修改目录外的任何文件。不要启动子 Agent，不要自审。`,
      `先读子 Spec：${join(folder, "spec.md")}（只读）。`,
      work[phase],
      `每个提交都必须带尾注行，提交信息最后一行恰好是：\n${trailer}\n例如：git commit -m "<简短说明>" -m "${trailer}"。不要推送，不要提交 dev-tasks/。`,
      `结束前把报告写到 ${reportIn(dir, task, spec)}：做了什么、运行了哪些命令及结果、遗留问题。最后的回复简要说明结果。`,
      ...(note ? [`主 Agent 补充说明：\n${note}`] : []),
    ].join("\n\n");
  }
  const latestIssues = (cwd: string, task: Task, spec: Spec) => {
    const latest = spec.reviews.at(-1);
    return latest ? issuesOf(cwd, task, spec, latest, String(latest.round)) : [];
  };
  const formatIssues = (issues: Issue[]) => issues
    .map((issue) => `- [${issue.severity}] ${issue.id}${issue.file ? ` ${issue.file}${issue.line ? `:${issue.line}` : ""}` : ""}：${clip(issue.text, 300)}`).join("\n") || "（没有记录具体问题，见报告）";

  async function jobEnded(cwd: string, signal: AbortSignal | undefined, input: { taskId: string; specId: string; jobId: string }) {
    let task = pipelineTask(cwd, input.taskId);
    let job = specOf(task, input.specId).jobs.find((item) => item.jobId === input.jobId);
    if (!job) throw new Error(`子 Spec ${input.specId} 没有记录 ${input.jobId}`);
    if (job.status === "running" && runtime.get(input.jobId)?.status === "running") {
      await runtime.result(input.jobId, 30, signal);
      task = pipelineTask(cwd, input.taskId);
      job = specOf(task, input.specId).jobs.find((item) => item.jobId === input.jobId)!;
    }
    if (job.status === "running") throw new Error(`子 Agent ${input.jobId} 仍在运行：用 tianforge_subagent_result {id: "${input.jobId}", waitSeconds: 30} 等它结束后再调用`);
    return result(task, input.specId, { job: { jobId: job.jobId, phase: job.phase, status: job.status } });
  }

  /** The committed HEAD of a spec's work directory, after its test files exist (shared by red and green checks). */
  function committedHead(task: Task, spec: Spec, what: string) {
    if (task.size === "small") onTarget(task);
    const dir = workdir(task, spec);
    if (!gitops().isClean(dir)) throw new Error(`工作目录 ${dir} 有未提交的修改：${what}需要先提交`);
    const missing = testFiles(spec).filter((file) => !existsSync(join(dir, file)));
    if (missing.length) throw new Error(`测试文件不存在：${missing.join("、")}`);
    return { dir, head: git(dir, ["rev-parse", "HEAD"]) };
  }

  async function redCheck(cwd: string, input: { taskId: string; specId: string }) {
    const task = pipelineTask(cwd, input.taskId), spec = specOf(task, input.specId);
    if (phaseOf(spec) !== "writing_tests") throw new Error(`子 Spec ${spec.id} 当前状态为 ${spec.status}，只有写测试阶段可以做红灯验证`);
    if (lastJob(spec, "tests")?.status !== "completed") throw new Error("还没有完成的写测试子 Agent：先 dev_task_spec_dispatch phase=tests");
    const { dir, head } = committedHead(task, spec, "测试");
    if (head === baseOf(spec)) throw new Error("还没有测试提交：实施 Agent 需要先提交测试");
    const command = testCommand(task, spec);
    return exclusive(task, spec, async () => {
      const run = await check(cwd, task, spec, "test", command, dir);
      if (run.untrusted) return blockedByCheck(cwd, task, spec, run.reason);
      if (run.exit === null || run.timedOut) return result(load(cwd, task.id), spec.id, { red: false, reason: `测试命令没有正常结束，不能作为红灯：${run.describe}` });
      if (run.exit === 0) return result(step(cwd, task, spec, "red_failed"), spec.id, { red: false, reason: `测试直接通过：测试没有先失败。${run.describe}` });
      const next = step(cwd, task, spec, "red_verified", { redSha: head, redExit: run.exit, redLog: relative(records(cwd, task), run.logFile) });
      return result(next, spec.id, { red: true, log: run.logFile });
    });
  }

  /** Green: the spec's tests pass (exit 0) on the commit the latest implement/fix/merge_target work left. */
  async function greenCheck(cwd: string, input: { taskId: string; specId: string }) {
    const task = pipelineTask(cwd, input.taskId), spec = specOf(task, input.specId);
    if (!["implementing", "fixing"].includes(phaseOf(spec))) throw new Error(`子 Spec ${spec.id} 当前状态为 ${spec.status}，只有实施或修复之后可以做绿灯验证`);
    const work = lastAnyWork(spec);
    if (runningJob(spec) || work?.status !== "completed") throw new Error("还没有完成的实施或修复子 Agent：先 dev_task_spec_dispatch phase=implement（或 fix/merge_target），等它结束");
    const { dir, head } = committedHead(task, spec, "实现");
    const command = testCommand(task, spec);
    return exclusive(task, spec, async () => {
      const run = await check(cwd, task, spec, "green", command, dir);
      if (run.untrusted) return blockedByCheck(cwd, task, spec, run.reason);
      if (!run.ok) return result(load(cwd, task.id), spec.id, { green: false, reason: `测试没有通过，不能进入代码审查：${run.describe}` });
      const now = git(dir, ["rev-parse", "HEAD"]);
      if (now !== head) return result(load(cwd, task.id), spec.id, { green: false, reason: `绿灯运行期间有新提交（${short(head)} → ${short(now)}），请重新 dev_task_spec_green_check` });
      const next = step(cwd, task, spec, "green_verified", { greenSha: head, greenLog: relative(records(cwd, task), run.logFile), exit: 0 });
      return result(next, spec.id, { green: true, log: run.logFile });
    });
  }

  async function review(cwd: string, ctx: ExtensionContext, signal: AbortSignal | undefined, input: { taskId: string; specId: string; kind: "tests" | "code" }) {
    flushDevTaskUsage();
    const task = pipelineTask(cwd, input.taskId), spec = specOf(task, input.specId);
    const dir = workdir(task, spec), base = baseOf(spec);
    if (!base) throw new Error(`子 Spec ${spec.id} 还没有准备好`);
    let head: string, diffBase: string;
    if (input.kind === "tests") {
      precheck(task, spec, "codeReviewer", "test_review");
      if (!spec.testGate) throw new Error(`子 Spec ${spec.id} 还没有红灯验证：先 dev_task_spec_red_check`);
      head = spec.testGate.redSha;
      diffBase = base;
    } else {
      if (!gitops().isClean(dir)) throw new Error(`工作目录 ${dir} 有未提交的修改：审查只看已提交的改动，先让实施 Agent 提交`);
      head = git(dir, ["rev-parse", "HEAD"]);
      // The reviewed commit must be the one the green check passed on (the core enforces it too).
      if (!spec.green) throw new Error(`子 Spec ${spec.id} 还没有绿灯验证：先 dev_task_spec_green_check`);
      if (spec.green.sha !== head) throw new Error(`子 Spec ${spec.id} 在绿灯验证之后有新提交：先重新 dev_task_spec_green_check`);
      precheck(task, spec, "codeReviewer", "code_review", { headSha: head });
      // Full tasks diff against the merge base with the target branch, so target commits brought in by merge_target stay out.
      diffBase = spec.worktree ? gitops().mergeBase(dir, task.targetBranch!) : base;
    }
    const folder = specFolder(cwd, task, spec);
    mkdirSync(folder, { recursive: true });
    const count = readdirSync(folder).filter((name) => /^review-\d+\.diff$/.test(name)).length;
    const outFile = join(folder, `review-${count + 1}.diff`);
    gitops().diffPackage({ cwd: dir, baseSha: diffBase, head, outFile });
    const standards = [...new Set([dir, writeRootOf(task, spec)])].flatMap((root) => ["AGENTS.md", "CLAUDE.md"].map((name) => join(root, name))).filter((file) => existsSync(file));
    const format = input.kind === "tests"
      ? `{"pass": true|false, "issues": [{"id": "...", "severity": "critical|important|minor", "text": "...", "file": "...", "line": 1}]}`
      : `{"specAxis": "pass"|"fail"|"unknown", "standardsAxis": "pass"|"fail", "issues": [{"id": "...", "severity": "critical|important|minor", "text": "...", "file": "...", "line": 1}]}`;
    const text = [
      `你是开发任务 ${JSON.stringify(task.title)} 中子 Spec ${spec.id}（${spec.title}）的${input.kind === "tests" ? "测试" : "代码"}审查 Agent。只读：不要修改任何文件。`,
      `改动包（提交、统计与 diff）：${outFile}`,
      `子 Spec：${join(folder, "spec.md")}`,
      standards.length ? `项目规范：${standards.join("、")}` : "项目没有 AGENTS.md/CLAUDE.md；按仓库现有代码风格判断规范。",
      `需要时在工作目录 ${dir} 中阅读相关代码。`,
      input.kind === "tests"
        ? [
          "审查测试：每个测试用例（Given/When/Then）是否被测试覆盖、测试是否真的验证验收标准、是否只写了测试没有实现。",
          `红灯运行日志：${join(records(cwd, task), spec.testGate!.redLog)}（看结尾部分）。判断测试是否因为正确的原因失败（实现还不存在或行为还不对）；如果失败来自环境问题（依赖缺失、命令写错、语法或导入错误、端口占用等），pass 必须为 false，并在 issues 中说明。`,
          "以上都满足时 pass 为 true。",
        ].join("\n")
        : "按两个轴审查：Spec 轴（是否实现了 spec.md 的目标、范围与验收，不多不少；无法判断时为 unknown）与规范轴（是否符合项目规范与代码质量）。只报告实际问题，不提风格偏好。",
      `最后的回复只输出一个 JSON 对象，格式：${format}`,
    ].join("\n\n");
    const tools = runtime.enabledTools().filter((tool) => READ_ONLY_TOOLS.includes(tool));
    const { job, task: next } = await spawnFor(cwd, task, spec, ctx, signal, { role: "codeReviewer", phase: input.kind === "tests" ? "test_review" : "code_review", text, tools, dir,
      ...(input.kind === "code" ? { dispatch: { headSha: head } } : {}) });
    return result(next, spec.id, { job, diff: outFile });
  }

  // The verdict is the reviewer child's own final output; a `result` from the main agent never decides it.
  function reviewRecord(cwd: string, input: { taskId: string; version: string; specId: string; kind: "tests" | "code"; result?: unknown }) {
    if (load(cwd, input.taskId).version !== input.version) throw new Error("任务已被其他会话修改，请先 dev_task_status 读取最新 version 再重试");
    const task = pipelineTask(cwd, input.taskId), spec = specOf(task, input.specId);
    const phase = input.kind === "tests" ? "test_review" : "code_review";
    const reviewer = spec.jobs.filter((job) => job.phase === phase && job.status === "completed").at(-1);
    if (!reviewer) throw new Error(`子 Spec ${spec.id} 没有完成的${input.kind === "tests" ? "测试" : "代码"}审查子 Agent：先 dev_task_spec_review kind=${input.kind}，等它结束`);
    const record = runtime.get(reviewer.jobId);
    // A cut-off output may have lost its real verdict; an earlier object must not stand in for it.
    if (record?.truncated) throw new Error(`409：审查子 Agent ${reviewer.jobId} 的输出被截断，结论不可信；请重新运行 dev_task_spec_review kind=${input.kind}，要求最后的回复只输出结论 JSON`);
    const output = record?.result ?? "";
    const verdict = parseVerdict(output, input.kind);
    if (!verdict) throw new Error(`409：审查子 Agent ${reviewer.jobId} 的输出里没有可解析的结论 JSON，请重新运行 dev_task_spec_review kind=${input.kind}`);
    const ignored = input.result !== undefined ? { ignoredResult: "result 参数不参与结论；已记录审查子 Agent 自己输出的结论" } : {};
    if (verdict.kind === "tests") {
      return result(step(cwd, task, spec, "test_review_recorded", { passed: verdict.pass, issues: verdict.issues }), spec.id, { verdict, reviewer: reviewer.jobId, ...ignored });
    }
    const next = step(cwd, task, spec, "code_review_recorded", { jobId: reviewer.jobId, specAxis: verdict.specAxis, standardsAxis: verdict.standardsAxis, issues: verdict.issues });
    return result(next, spec.id, { verdict, reviewer: reviewer.jobId, ...ignored });
  }

  async function merge(cwd: string, input: { taskId: string; specId: string }) {
    const initial = pipelineTask(cwd, input.taskId), initialSpec = specOf(initial, input.specId);
    // One merge per target at a time (including post-merge checks and rollback); gates use the record read inside the lock.
    return exclusive(initial, initialSpec, () => withLock(`merge:${real(initial.targetPath!)}`, async () => {
      const task = load(cwd, initial.id), spec = specOf(task, initialSpec.id);
      const target = task.targetPath!, hiddenRef = `refs/dev-tasks/${task.id}/${spec.id}`, trailer = `Dev-Task: ${task.id}/${spec.id}`;
      excludeArtifacts(task);
      // Every gate is the core's (canMerge), including a clean target on the locked branch and the
      // reviewed commit (spec branch tip; small tasks: the target HEAD); merge_started re-checks it.
      const headSha = spec.worktree ? git(target, ["rev-parse", "--verify", `refs/heads/${spec.worktree.branch}^{commit}`]) : git(target, ["rev-parse", "HEAD"]);
      const observed = { targetClean: gitops().isClean(target), currentBranch: gitops().currentBranch(target), headSha };
      const missing = core().canMerge(task, spec.id, observed);
      if (missing.length) throw new Error(`409：不能合并子 Spec ${spec.id}：${missing.join("；")}`);
      let current = step(cwd, task, spec, "merge_started", observed);
      const preHead = git(target, ["rev-parse", "HEAD"]);
      const untrackedBefore = untracked(target);
      let mergeSha: string | undefined;
      let commitFailure = false;
      // Where the squash left the checkout: a merge commit exists only when HEAD moved past preHead.
      const keepText = (why: string, commit: string, leftovers: string) => commit === preHead
        ? `${why}，没有回退：没有产生合并提交（HEAD 仍是 ${short(preHead)}，那是你自己的提交，不要撤销它）${leftovers}`
        : `${why}，没有回退：合并提交 ${short(commit)} 仍在 ${task.targetBranch} 上，请你决定撤销（git revert）还是保留${leftovers}`;
      // New untracked paths since the merge started: listed, never deleted.
      const untrackedNote = () => {
        const created = [...untracked(target)].filter((file) => !untrackedBefore.has(file));
        return created.length ? `；检查留下的新文件没有删除：${created.slice(0, 20).join("、")}` : "";
      };
      /**
       * Undoes the merge commit only when nothing else happened in the user's checkout meanwhile:
       * HEAD is still the merge commit and no tracked file differs from it; then `git reset --keep`.
       * Otherwise the commit stays and the user decides. Untracked files are never deleted.
       */
      const rollback = (): { done: boolean; text: string } => {
        const commit = mergeSha ?? preHead;
        const leftovers = untrackedNote();
        if (commitFailure) return { done: false, text: `合并未完成：没有产生合并提交（HEAD 仍是 ${short(git(target, ["rev-parse", "HEAD"]))}），子 Spec 的改动留在目标工作区的暂存区/工作区中，请你检查后提交，或用 git reset --merge 丢弃${leftovers}` };
        const keep = (why: string) => ({ done: false, text: keepText(why, commit, leftovers) });
        const head = git(target, ["rev-parse", "HEAD"]);
        if (head !== commit) return keep(`目标分支在合并后有了新提交（HEAD ${short(head)}）`);
        if (!gitQuiet(target, ["diff", "--quiet", commit, "--"]) || !gitQuiet(target, ["diff", "--cached", "--quiet", commit, "--"])) return keep("目标工作区在合并后有未提交的已跟踪改动");
        if (commit !== preHead) {
          try { git(target, ["reset", "--keep", preHead]); } catch (error) { return keep(`git reset --keep 拒绝回退（${clip(message(error), 300)}）`); }
        }
        return { done: true, text: `已回退到 ${short(preHead)}（worktree 保留）${leftovers}` };
      };
      const body = specSummary(join(specFolder(cwd, task, spec), "spec.md"));
      const commitMessage = `${commitSubject(spec.title)}\n\n${body ? `${body}\n\n` : ""}${trailer}\n`;
      try {
        let note: string | undefined;
        if (task.size === "small") {
          git(target, ["update-ref", hiddenRef, preHead]);
          const squashed = gitops().squashInPlace({ cwd: target, baseSha: baseOf(spec)!, trailer, message: commitMessage });
          mergeSha = squashed.commitSha ?? preHead;
          if (squashed.kept) note = clip(`保留原提交：${squashed.reason ?? "无法压缩"}`, 500);
        } else {
          const merged = gitops().squashMerge({ targetPath: target, specBranch: spec.worktree!.branch, expectedBranch: task.targetBranch!, message: commitMessage, hiddenRef, expectedSha: headSha });
          if (merged.conflict) {
            current = step(cwd, current, spec, "merge_conflict", { reason: clip(`合并冲突（已用 git merge --abort / reset --merge 清理目标工作区）：${(merged.files ?? []).join("、")}`, 2000) });
            return result(current, spec.id, { conflict: merged.files ?? [] });
          }
          mergeSha = merged.commitSha!;
          if (merged.empty) note = "子 Spec 没有需要合并的改动";
        }
        for (const command of task.checks!.postMerge) {
          // The user's checkout: tracked files a check changes are never restored; such a run cannot gate the merge.
          const run = await check(cwd, task, spec, "postMerge", command, target);
          if (run.untrusted) {
            const keep = untrackedNote();
            current = step(cwd, current, spec, "merge_failed", { reason: clip(`409：${keepText(run.reason ?? "检查不可信", mergeSha ?? preHead, keep)}`, 2000) });
            return result(current, spec.id, { rolledBack: false, blocked: true, modified: run.modified });
          }
          if (!run.ok) {
            const undo = rollback();
            current = step(cwd, current, spec, "merge_failed", { reason: clip(`合并后检查失败，${undo.text}：${run.describe}`, 2000) });
            return result(current, spec.id, { rolledBack: undo.done });
          }
        }
        current = step(cwd, current, spec, "merged", { commitSha: mergeSha, hiddenRef, ...(note ? { note } : {}) });
      } catch (error) {
        commitFailure = Boolean((error as { commitFailed?: boolean }).commitFailed);
        let undo: { done: boolean; text: string };
        try { undo = rollback(); } catch (rollbackError) { undo = { done: false, text: `回退检查失败（${message(rollbackError)}），没有回退` }; }
        current = step(cwd, current, spec, "merge_failed", { reason: clip(`合并失败，${undo.text}：${message(error)}`, 2000) });
        return result(current, spec.id, { rolledBack: undo.done });
      }
      const extra: Record<string, unknown> = {};
      if (spec.worktree) {
        try { gitops().removeSpecWorktree({ repoRoot: core().locateBase(target).base, path: spec.worktree.path, branch: spec.worktree.branch }); }
        catch (error) { extra.cleanup = `合并成功，但没能删除 worktree：${message(error)}`; }
      }
      return result(current, spec.id, extra);
    }));
  }

  function status(cwd: string, taskId: string) {
    const task = sync(cwd, taskId);
    return isPipeline(task) ? { task, next: Object.fromEntries(task.specs.map((spec) => [spec.id, nextStep(task, spec)])) } : { task };
  }

  return { sync, status, prepare, dispatch, jobEnded, redCheck, greenCheck, review, reviewRecord, merge };
}

// Untracked (not ignored) paths, NUL-separated so unusual names stay exact.
function untracked(cwd: string): Set<string> {
  const out = execFileSync("git", ["status", "--porcelain", "-z", "--untracked-files=all"], { cwd, encoding: "utf8", timeout: 30_000 });
  return new Set(out.split("\0").filter((entry) => entry.startsWith("?? ")).map((entry) => entry.slice(3)));
}

type Verdict = { kind: "tests"; pass: boolean; issues: Issue[] } | { kind: "code"; specAxis: string; standardsAxis: string; issues: Issue[] };
const SEVERITIES = ["critical", "important", "minor"];
// Reviewer issues as the core accepts them; entries without text are dropped.
function reviewIssues(value: unknown): Issue[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 1000).flatMap((item, index) => {
    if (!item || typeof item !== "object" || typeof item.text !== "string" || !item.text.trim()) return [];
    const id = typeof item.id === "string" && item.id.trim() ? clip(item.id.trim(), 90) : `issue-${index + 1}`;
    return [{ id, severity: SEVERITIES.includes(item.severity) ? item.severity : "important", text: clip(item.text.trim(), 1000),
      ...(typeof item.file === "string" && item.file.trim() ? { file: clip(item.file.trim(), 300) } : {}),
      ...(Number.isSafeInteger(item.line) && item.line >= 1 ? { line: item.line } : {}) }];
  });
}
// End index of the balanced JSON object starting at `start` (string-aware), or -1.
function objectEnd(text: string, start: number): number {
  let depth = 0, inString = false, escaped = false;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === "\"") inString = false;
      continue;
    }
    if (char === "\"") inString = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return index;
  }
  return -1;
}
/**
 * The last outermost JSON object in a reviewer's output that has this kind's verdict shape, or null.
 * Objects nested inside another object (an issue entry, say) never count.
 */
export function parseVerdict(text: string, kind: "tests" | "code"): Verdict | null {
  const outermost: [number, number][] = [];
  for (let index = 0; index < text.length; index++) {
    if (text[index] !== "{") continue;
    const end = objectEnd(text, index);
    // An unbalanced brace (prose) is skipped; a balanced object is consumed whole.
    if (end >= 0) { outermost.push([index, end]); index = end; }
  }
  for (const [start, end] of outermost.reverse()) {
    let value: unknown;
    try { value = JSON.parse(text.slice(start, end + 1)); } catch { continue; }
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const record = value as Record<string, unknown>;
    if (kind === "tests" && typeof record.pass === "boolean") return { kind, pass: record.pass, issues: reviewIssues(record.issues) };
    if (kind === "code" && typeof record.specAxis === "string" && ["pass", "fail", "unknown"].includes(record.specAxis)
      && typeof record.standardsAxis === "string" && ["pass", "fail"].includes(record.standardsAxis)) {
      return { kind, specAxis: record.specAxis, standardsAxis: record.standardsAxis, issues: reviewIssues(record.issues) };
    }
  }
  return null;
}

/** "在整体中的位置" and "目标" sections of spec.md, at most 1000 characters. */
function specSummary(file: string): string {
  let content = "";
  try { content = readFileSync(file, "utf8"); } catch { return ""; }
  const section = (title: string) => new RegExp(`## ${title}\\n\\n([\\s\\S]*?)(?:\\n## |$)`).exec(content)?.[1].trim() ?? "";
  return clip([section("在整体中的位置"), section("目标")].filter(Boolean).join("\n\n"), 1000);
}

export function registerPipelineTools(pi: ExtensionAPI, deps: PipelineDeps, pipeline: ReturnType<typeof createPipeline>) {
  const fields = <T,>(input: unknown) => input as T;
  const base = { taskId: ID, specId: ID };
  const guidelines = ["流水线任务（有目标分支）的子 Spec 状态只由这些工具推进；不要用 dev_task_spec_update 改状态。按每个工具返回的 next 提示继续。"];
  pi.registerTool({ name: "dev_task_spec_prepare", label: "Prepare spec", executionMode: "sequential",
    description: "Prepare a sub-spec of a pipeline task: a worktree from the target branch with dependencies (linked, or installed for Next.js projects and checks.linkDependencies false) and baseline checks. Small tasks run the baseline checks in the target workspace, which must hold no uncommitted changes (409 otherwise). Dependencies must be merged. Failures block the spec with the log path.",
    promptGuidelines: guidelines,
    parameters: { type: "object", properties: base, required: ["taskId", "specId"], additionalProperties: false },
    async execute(_id, input, _signal, _update, ctx) {
      const { taskId, specId } = fields<{ taskId: string; specId: string }>(input);
      return pipeline.prepare(ctx.cwd, taskId, specId);
    },
  });
  pi.registerTool({ name: "dev_task_spec_dispatch", label: "Dispatch implementer",
    description: "Start the implementer sub-agent for one phase of a sub-spec: tests (tests only, committed separately), implement, fix (latest review issues, or the user's rejection reason) or merge_target (merge the target branch into the worktree after a conflict). Small tasks need a clean target workspace. Returns the job; wait with tianforge_subagent_result, then call dev_task_spec_job_ended.",
    parameters: { type: "object", properties: { ...base, phase: { type: "string", enum: ["tests", "implement", "fix", "merge_target"] }, note: { type: "string", maxLength: 4000 } }, required: ["taskId", "specId", "phase"], additionalProperties: false },
    async execute(_id, input, signal, _update, ctx) {
      return pipeline.dispatch(ctx.cwd, ctx, signal, fields<{ taskId: string; specId: string; phase: "tests" | "implement" | "fix" | "merge_target"; note?: string }>(input));
    },
  });
  pi.registerTool({ name: "dev_task_spec_job_ended", label: "Record job end",
    description: "Record that a sub-spec's sub-agent ended (completed, failed, cancelled or timed out), waiting up to 30 seconds if it is still running.",
    parameters: { type: "object", properties: { ...base, jobId: { type: "string", minLength: 1, maxLength: 200 } }, required: ["taskId", "specId", "jobId"], additionalProperties: false },
    async execute(_id, input, signal, _update, ctx) {
      return pipeline.jobEnded(ctx.cwd, signal, fields<{ taskId: string; specId: string; jobId: string }>(input));
    },
  });
  pi.registerTool({ name: "dev_task_spec_red_check", label: "Verify failing tests",
    description: "Run the task's test command on the sub-spec's test files in its worktree. The tests must fail (red) before any implementation; a passing run is rejected.",
    parameters: { type: "object", properties: base, required: ["taskId", "specId"], additionalProperties: false },
    async execute(_id, input, _signal, _update, ctx) {
      return pipeline.redCheck(ctx.cwd, fields<{ taskId: string; specId: string }>(input));
    },
  });
  pi.registerTool({ name: "dev_task_spec_green_check", label: "Verify passing tests",
    description: "After an implement, fix or merge_target sub-agent ended: run the task's test command on the sub-spec's test files on the committed HEAD. Exit 0 records the green commit; a code review may only review that commit. Run it again after every fix round.",
    parameters: { type: "object", properties: base, required: ["taskId", "specId"], additionalProperties: false },
    async execute(_id, input, _signal, _update, ctx) {
      return pipeline.greenCheck(ctx.cwd, fields<{ taskId: string; specId: string }>(input));
    },
  });
  pi.registerTool({ name: "dev_task_spec_review", label: "Dispatch reviewer",
    description: "Write the sub-spec's diff package and start the read-only code reviewer: kind tests reviews the red test commit (with the red run's log), kind code reviews the green commit against its merge base with the target branch. Returns the job; record its JSON verdict with dev_task_spec_review_record.",
    parameters: { type: "object", properties: { ...base, kind: { type: "string", enum: ["tests", "code"] } }, required: ["taskId", "specId", "kind"], additionalProperties: false },
    async execute(_id, input, signal, _update, ctx) {
      return pipeline.review(ctx.cwd, ctx, signal, fields<{ taskId: string; specId: string; kind: "tests" | "code" }>(input));
    },
  });
  pi.registerTool({ name: "dev_task_spec_review_record", label: "Record review",
    description: "Record the latest completed reviewer's verdict, read from that sub-agent's own final output (its last JSON object: tests {pass, issues}, code {specAxis, standardsAxis, issues}). A missing or unparsable verdict is refused (409): run the review again. A failing code review starts a fix round (at most 5); a passing one makes the spec ready to merge (two-way) or waits for the user's approval (one-way).",
    parameters: { type: "object", properties: { ...base, version: VERSION, kind: { type: "string", enum: ["tests", "code"] },
      result: { type: "object", description: "Ignored: the verdict always comes from the reviewer sub-agent's output." } },
    required: ["taskId", "version", "specId", "kind"], additionalProperties: false },
    async execute(_id, input, _signal, _update, ctx) {
      return pipeline.reviewRecord(ctx.cwd, fields<{ taskId: string; version: string; specId: string; kind: "tests" | "code"; result: Record<string, unknown> }>(input));
    },
  });
  pi.registerTool({ name: "dev_task_spec_merge", label: "Merge spec", executionMode: "sequential",
    description: "Squash-merge a sub-spec into the task's target branch once every gate passes (test gate, both review axes on the commit being merged, one-way approval of that commit, merged dependencies, clean target on the locked branch), then run the post-merge checks. A failing check rolls the target back only when nothing else changed in it meanwhile; otherwise the merge commit stays and the user decides. Never pushes.",
    parameters: { type: "object", properties: base, required: ["taskId", "specId"], additionalProperties: false },
    async execute(_id, input, _signal, _update, ctx) {
      return pipeline.merge(ctx.cwd, fields<{ taskId: string; specId: string }>(input));
    },
  });
}
