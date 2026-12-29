import { contextBlock } from "./dev-tasks-context";
import { SUBMIT_REVIEW_TOOL, type VerdictKind } from "./dev-tasks-submit-review";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { requireWriterTools, type PiSubagentRuntime } from "./pi-subagent-runtime";
import type { DevTaskUsageRole } from "./dev-tasks-types";
import { flushDevTaskUsage, recordTaskUsage } from "./dev-tasks-usage";
import { notifyTaskChange } from "./dev-tasks-notify";
import { MAX_FAILED_JOB_WAKES, wakeAfterJob } from "./dev-tasks-wake";
import { webProcess } from "./pi-web-process";

// Spec pipeline tools (phase 2): each tool runs one server-gated step for a confirmed spec —
// worktree preparation, test-first, test review, implementation, green check, code review with fix
// rounds, and squash merge. Every gate is decided by the core state machine (server/dev-tasks/pipeline.cjs).

type RoleModel = { provider: string; model: string; thinkingLevel: ThinkingLevel };
type Job = { role: string; phase: string; jobId: string; status: string; startedAt: string; endedAt?: string; headSha?: string; unusable?: boolean; superseded?: boolean };
type Issue = { id: string; severity: string; text: string; file?: string; line?: number; specId?: string };
type Counts = { critical: number; important: number; minor: number };
// Since the final review wave, issues live in their own file and the record keeps counts; older records keep them inline.
type IssueRecord = { issues?: Issue[]; counts?: Counts; issuesFile?: string; issuesTruncated?: number };
type Review = IssueRecord & { round: number; jobId: string; reviewedSha?: string; specAxis: string; standardsAxis: string; at: string };
type CheckEntry = { kind: string; file: string; exit: number | null; at: string; restored?: string[]; modified?: string[] };
type Spec = {
  id: string; title: string; status: string; door: string; dependsOn: string[]; testCases: { file: string }[];
  /** code (default), docs (the documentation sub-spec: no test gates) or fix. `files`: the docs paths. */
  kind?: "code" | "docs" | "fix"; files?: { path: string; action: string }[];
  /** Plan `context`: files inlined into the implementer's and reviewers' briefs. */
  context?: { path: string; reason: string }[];
  worktree: { path: string; branch: string; baseSha: string } | null; baseSha?: string; jobs: Job[];
  testGate: { redSha: string; redLog: string; redAt: string; reviewPassed: boolean } | null; reviews: Review[]; fixRounds: number;
  green?: { sha: string; log: string; at: string } | null;
  testReview?: IssueRecord & { passed: boolean; at: string };
  blockedReason?: string; blockedFrom?: string; blockedBy?: string; interruptedFrom?: string; merge: unknown; checksLog: CheckEntry[];
};
type Checks = { install?: string; baseline: string[]; test: string; postMerge: string[]; timeoutSeconds?: number; linkDependencies?: boolean };
type Decision = { at: string; kind: string; specId?: string; detail: string; by: string; sha?: string };
type Task = {
  schemaVersion: number; id: string; version: string; title: string; status: string; stage: string; size: "small" | "full";
  mainSession: { id: string }; roles: Record<string, RoleModel | null>; specs: Spec[]; decisions: Decision[];
  targetBranch?: string; targetPath?: string; targetRelative?: string; checks?: Checks;
  paused?: { reason: string; draftId?: string } | null;
  autonomy?: "hands-off";
  /** "main": specs run one after another in the user's own workspace, no worktrees (like a small task). */
  workspace?: "main";
  budget?: { maxCalls: number | null; maxCost: number | null };
  usage?: { calls: number; cost?: number };
  autoAdvance?: boolean;
  /** The whole-task final review (phase 4); absent on tasks confirmed before it (no final review, no gate). */
  finalReview?: FinalReview;
};
type FinalRound = { round: number; verdict: FinalVerdict; reviewedHead: string; jobId: string; counts: Counts; issuesFile: string; issuesTruncated?: number; at: string };
type FinalReview = { cycleStart: number; rounds: FinalRound[]; job: Job | null; unusable?: number; fixSpecId?: string; blockedReason?: string; acceptedHead?: string };
type FinalVerdict = "can_complete" | "cannot_complete" | "fix_then_complete";
type PipelineRole = "implementer" | "codeReviewer" | "finalReviewer";
/** The target as observed right before a final review: its HEAD, cleanliness and branch (like the merge gates). */
type FinalTarget = { headSha: string; targetClean: boolean; currentBranch: string; dirty?: string[] };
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
  approveSpec(cwd: string, id: string, version: string, specId: string): unknown;
  canMerge(task: unknown, specId: string, target: { targetClean: boolean; currentBranch: string; headSha: string; changedFiles?: string[] }): string[];
  readSpecArtifact(cwd: string, id: string, specId: string, kind: "review", name: string): unknown;
  addUsage(cwd: string, id: string, usage: { calls: number; cost: number; role: DevTaskUsageRole }): unknown;
  finalReviewCheck(task: unknown, data: FinalTarget): void;
  finalReviewDispatched(cwd: string, id: string, version: string, data: FinalTarget & { jobId: string }): unknown;
  finalReviewJobEnded(cwd: string, id: string, version: string, data: { jobId: string; status: string }): unknown;
  recordFinalReview(cwd: string, id: string, version: string, data: { jobId: string; verdict: FinalVerdict; issues: Issue[] }): unknown;
  finalReviewUnusable(cwd: string, id: string, version: string, data: { jobId: string }): unknown;
  readFinalReviewIssues(cwd: string, id: string, round: number): unknown;
  addFixSpec(cwd: string, id: string, version: string, input: Record<string, unknown>): unknown;
};
type GitOps = {
  createSpecWorktree(input: { repoRoot: string; targetBranch: string; taskId: string; specId: string }): { path: string; branch: string; baseSha: string };
  linkDependencies(input: { repoRoot: string; worktree: string; relative?: string; enabled?: boolean }): "linked" | "skipped" | "next" | "disabled";
  diffPackage(input: { cwd: string; baseSha: string; head: string; outFile: string }): { truncated?: boolean } | undefined;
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

declare global { var __devTasksPipelineOps: Set<string> | undefined; var __devTasksPipelineLocks: Map<string, Promise<void>> | undefined; var __devTasksSpawning: Map<string, number> | undefined; }
// Prepare/red-check/green-check/merge operations in flight in this process, keyed `<taskId>/<specId>`.
const operations = () => globalThis.__devTasksPipelineOps ??= new Set();
/**
 * Process-wide queue per key (on globalThis, so HMR copies and duplicate module instances share it):
 * merges into one target, and worktree creation in one repository, run one at a time.
 * Pages revert and complete tasks too, so Pi's own process takes the web process's lock of a target.
 */
export async function withLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  const web = webProcess();
  if (web && key.startsWith("merge:")) {
    let result: Promise<T> | undefined;
    await web.call("withLock", [key], { answer: () => (result = work()).then(() => null, () => null) });
    return result!;
  }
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
const IMPLEMENTER = "实施者", REVIEWER = "代码审查者", FINAL_REVIEWER = "整体审查者";
const AGENT_NAMES: Record<PipelineRole, string> = { implementer: IMPLEMENTER, codeReviewer: REVIEWER, finalReviewer: FINAL_REVIEWER };
const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];
const THINKING: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];
const ENDED = ["completed", "failed", "cancelled", "timed_out"];
const WORK_PHASES = ["implement", "fix", "merge_target"];
const MAX_TEXT = 16000;
const INSTALL_NEEDED = "需要安装依赖：请在检查命令中填写 install（例如 npm ci）";

const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 }).trim();
/** True when the git command exits 0 (`diff --quiet`: no differences). */
const gitQuiet = (cwd: string, args: string[]) => { try { git(cwd, args); return true; } catch { return false; } };
/**
 * Repository-relative paths changed between two commits: NUL-separated and never trimmed, so names
 * stay exact (a file named " AGENTS.md" is not "AGENTS.md").
 */
export function changedPaths(cwd: string, from: string, to: string): string[] {
  const out = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", from, to], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
  return out.split("\0").filter((name) => name !== "");
}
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
 * between the running jobs, the `reserved` other spawns still in flight and the new one (each job
 * counts one call per turn), at least 1 while calls remain, at most 200; 0 when the call budget is
 * used up. No call limit: 200.
 */
export function budgetTurns(task: Pick<Task, "budget" | "usage"> & { specs: { jobs?: { status: string }[] }[]; finalReview?: { job?: { status: string } | null } | null }, reserved = 0): number {
  // A spent cost limit stops new work like a spent call limit (the server pauses the task on it as well).
  const maxCost = task.budget?.maxCost;
  if (typeof maxCost === "number" && (task.usage?.cost ?? 0) >= maxCost) return 0;
  const max = task.budget?.maxCalls;
  if (max === null || max === undefined) return MAX_JOB_TURNS;
  const remaining = max - (task.usage?.calls ?? 0);
  if (remaining <= 0) return 0;
  const running = task.specs.reduce((count, spec) => count + (spec.jobs ?? []).filter((job) => job.status === "running").length, 0)
    + (task.finalReview?.job?.status === "running" ? 1 : 0);
  return Math.min(MAX_JOB_TURNS, Math.max(1, Math.floor(remaining / (running + reserved + 1))));
}
// Pipeline spawns in flight per task in this process (on globalThis, shared by HMR copies): reserved
// before the turn limit is computed, released once the job is recorded running or the spawn failed.
const spawning = () => globalThis.__devTasksSpawning ??= new Map<string, number>();
/** Spawns of the task currently reserved (diagnostics and tests). */
export function inFlightSpawns(taskId: string): number { return spawning().get(taskId) ?? 0; }
function reserveSpawn(taskId: string): () => void {
  spawning().set(taskId, inFlightSpawns(taskId) + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const left = inFlightSpawns(taskId) - 1;
    if (left > 0) spawning().set(taskId, left); else spawning().delete(taskId);
  };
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
export function rejection(task: Pick<Task, "decisions">, spec: Pick<Spec, "id" | "reviews">, since?: string): string | null {
  const after = since ?? spec.reviews.at(-1)?.at ?? "";
  return task.decisions.filter((item) => item.kind === "reject" && item.specId === spec.id && item.at >= after).at(-1)?.detail ?? null;
}

const isDocs = (spec: Pick<Spec, "kind">) => spec.kind === "docs";
const NO_TESTS = (spec: Spec) => `子 Spec ${spec.id} 是文档子 Spec，没有测试：不做红灯验证、测试审查与绿灯验证，实施或修复后直接 dev_task_spec_review kind=code`;
/** After finished implementation work: the green check, a failed one's retry, or the code review (docs: the review). */
function afterWork(spec: Spec, work: Job, retry: string): string {
  if (isDocs(spec)) return "dev_task_spec_review kind=code";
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
  // The docs spec has no green check: after a fix it goes straight back to the code review.
  const recheck = isDocs(spec) ? "" : "dev_task_spec_green_check、";
  switch (spec.status) {
    case "pending": {
      const waiting = spec.dependsOn.filter((id) => task.specs.find((item) => item.id === id)?.status !== "merged");
      if (waiting.length) return isDocs(spec) ? `文档子 Spec：等所有其他子 Spec 合并后再开始（尚未合并：${waiting.join("、")}）` : `等待依赖合并：${waiting.join("、")}`;
      return "dev_task_spec_prepare";
    }
    case "preparing": return "准备进行中，等待 dev_task_spec_prepare 返回";
    case "ready": return isDocs(spec) ? "dev_task_spec_dispatch phase=implement（文档子 Spec 没有测试阶段）" : "dev_task_spec_dispatch phase=tests";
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
      return review?.status === "completed" && !review.unusable && spec.testGate && review.startedAt > spec.testGate.redAt
        ? "读取审查结果后 dev_task_spec_review_record kind=tests（记录之前不能重新审查）" : "dev_task_spec_review kind=tests";
    }
    case "implementing": {
      const work = lastJob(spec, "implement");
      return work?.status === "completed" ? afterWork(spec, work, "dev_task_spec_dispatch phase=implement") : "dev_task_spec_dispatch phase=implement";
    }
    case "reviewing": {
      const review = lastJob(spec, "code_review");
      return review?.status === "completed" && !review.unusable ? "读取审查结果后 dev_task_spec_review_record kind=code（记录之前不能重新审查）" : "dev_task_spec_review kind=code";
    }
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
      ? finalNext(task) ?? "所有子 Spec 已合并：写 summary.md，请用户在任务标签中确认完成" : "已合并；继续其他子 Spec（依赖它的子 Spec 现在可以准备）";
    case "conflict": return `停下交给用户：${spec.blockedReason ?? "合并冲突"}。用户同意后可 dev_task_spec_dispatch phase=merge_target，然后 ${recheck}dev_task_spec_review kind=code`;
    case "blocked": return spec.blockedBy === "unusable_reviews"
      ? `停下交给用户：${spec.blockedReason ?? "审查输出多次无法使用"}。只有用户在任务标签中驳回后才能继续（驳回后按 next 继续）`
      : spec.blockedFrom
      ? `停下交给用户：${spec.blockedReason ?? "检查不可信"}。用户确认这些文件后重新 ${spec.blockedFrom === "writing_tests" ? "dev_task_spec_red_check" : "dev_task_spec_green_check"}`
      : spec.testGate || (isDocs(spec) && spec.jobs.length)
      ? `停下交给用户：${spec.blockedReason ?? "已阻塞"}。用户同意后 dev_task_spec_dispatch phase=fix`
      : `停下交给用户：${spec.blockedReason ?? "已阻塞"}。问题解决后重新 dev_task_spec_prepare`;
    case "review_failed": return "停下交给用户：5 轮修复后代码审查仍未通过，需要用户决定";
    case "rejected": return `用户驳回：dev_task_spec_dispatch phase=fix（驳回理由会自动带给实施者），然后 ${recheck}dev_task_spec_review kind=code`;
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

const FINAL_LABEL: Record<FinalVerdict, string> = { can_complete: "可完成", cannot_complete: "不可完成", fix_then_complete: "修复后可完成" };
/**
 * The next whole-task step once every spec is merged (null while specs still have work): the final
 * review, its record, the one fix spec, or the user's completion. Tasks without a final review: the
 * user's completion.
 */
export function finalNext(task: Task): string | null {
  if (!task.specs.every((item) => item.status === "merged" || item.status === "dropped")) return null;
  const review = task.finalReview;
  const finish = task.autonomy === "hands-off" ? "写 summary.md，再 dev_task_finish 完成任务（用户已设为无人介入，不用等他）" : "写 summary.md，请用户在任务标签中确认完成";
  if (!review) return `所有子 Spec 已合并：${finish}`;
  if (review.blockedReason || task.status === "blocked") return `停下交给用户：${review.blockedReason ?? "整体审查未通过"}。任务受阻，等用户处理（修订需求，或在任务标签中接受整体审查结果）`;
  if (review.acceptedHead) return `用户已接受整体审查结果：${finish}`;
  const job = review.job;
  const cycle = review.rounds.filter((item) => item.round >= review.cycleStart);
  const last = cycle.at(-1);
  if (job?.status === "running") return `等待整体审查：tianforge_subagent_result {id: "${job.jobId}", waitSeconds: 30}，结束后 dev_task_final_review_record`;
  if (job?.status === "completed" && job.unusable) return "上一次整体审查的输出无法使用：重新 dev_task_final_review";
  if (job?.status === "completed" && job.superseded) return "需求已修订，之前的整体审查作废：dev_task_final_review（整体审查，结论由审查子 Agent 给出）";
  if (job?.status === "completed" && !review.rounds.some((item) => item.jobId === job.jobId)) return "读取整体审查结果后 dev_task_final_review_record（记录之前不能重新整体审查）";
  if (job && job.status !== "completed" && !review.rounds.some((item) => item.jobId === job.jobId)) return `整体审查子 Agent 没有正常结束（${job.status}）：重新 dev_task_final_review`;
  if (!last) return "所有子 Spec 已合并：dev_task_final_review（整体审查，结论由审查子 Agent 给出）";
  if (last.verdict === "can_complete") return `整体审查已通过：${finish}（之后目标分支再有新提交需要重新 dev_task_final_review）`;
  if (last.verdict === "fix_then_complete" && !review.fixSpecId) return `整体审查结论：修复后可完成（第 ${last.round} 轮）。读取问题后 dev_task_add_fix_spec 追加一个修复子 Spec（只允许一轮修复），再按流水线推进它`;
  return `修复子 Spec 已合并：dev_task_final_review（第二次整体审查；再不通过任务会受阻）`;
}

/** A reply that says the reviewer could not review (no tools, nothing readable): never salvaged into issues. */
const BLIND_REVIEW = /(未能|无法|不能|没法).{0,8}(执行|读取|审查|访问|查看)|没有.{0,6}(工具|权限)|unable to (read|run|review|access)|no tools?/i;

function summary(task: Task) {
  return { id: task.id, version: task.version, title: task.title, status: task.status, stage: task.stage, size: task.size, targetBranch: task.targetBranch, ...(task.workspace ? { workspace: task.workspace } : {}),
    specs: task.specs.map((spec) => ({ id: spec.id, title: spec.title, status: spec.status, door: spec.door, dependsOn: spec.dependsOn, fixRounds: spec.fixRounds,
      ...(spec.blockedReason ? { blockedReason: spec.blockedReason } : {}), ...(spec.interruptedFrom ? { interruptedFrom: spec.interruptedFrom } : {}),
      worktree: spec.worktree?.path ?? null, jobs: spec.jobs.map(({ jobId, phase, status }) => ({ jobId, phase, status })),
      testGate: spec.testGate ? { redSha: spec.testGate.redSha, reviewPassed: spec.testGate.reviewPassed } : null,
      green: spec.green ? { sha: spec.green.sha } : null,
      latestReview: spec.reviews.at(-1) ? { round: spec.reviews.at(-1)!.round, specAxis: spec.reviews.at(-1)!.specAxis, standardsAxis: spec.reviews.at(-1)!.standardsAxis,
        reviewedSha: spec.reviews.at(-1)!.reviewedSha ?? null, issues: issueCount(spec.reviews.at(-1)!) } : null,
      merge: spec.merge })),
    ...(task.finalReview ? { finalReview: { cycleStart: task.finalReview.cycleStart, job: task.finalReview.job ? { jobId: task.finalReview.job.jobId, status: task.finalReview.job.status, headSha: task.finalReview.job.headSha } : null,
      rounds: task.finalReview.rounds.map(({ round, verdict, reviewedHead, counts }) => ({ round, verdict, reviewedHead, counts })),
      ...(task.finalReview.fixSpecId ? { fixSpecId: task.finalReview.fixSpecId } : {}), ...(task.finalReview.blockedReason ? { blockedReason: task.finalReview.blockedReason } : {}) } } : {}) };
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
  /** A small task, or one set to the main workspace: no worktrees, the target workspace itself is the work directory. */
  const inPlace = (task: Task) => task.size === "small" || task.workspace === "main";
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
    const final = task.finalReview?.job;
    if (final?.status === "running") {
      const record = runtime.get(final.jobId);
      if (record && ENDED.includes(record.status)) {
        const prior = task;
        task = call(() => core().finalReviewJobEnded(cwd, taskId, task.version, { jobId: final.jobId, status: record.status })) as Task;
        notifyTaskChange(prior, task, { cwd });
      }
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
  function roleModel(task: Task, role: PipelineRole, ctx: ExtensionContext): RoleModel {
    const configured = task.roles?.[role] ?? null;
    if (configured && !ctx.modelRegistry.find(configured.provider, configured.model)) throw new Error(`Model for role ${role} not found: ${configured.provider}/${configured.model}`);
    const selected = configured ?? deps.mainModel(ctx);
    if (!selected) throw new Error(`Select a model before running the ${role} role`);
    return selected;
  }
  type SpawnInput = { verdictKind?: VerdictKind; role: PipelineRole; phase: string; text: string; thinkingLevel?: ThinkingLevel; tools?: string[]; dir: string; writeRoot?: string; dispatch?: Record<string, unknown> };
  // How a spawned job is recorded (the spec's `dispatched`, or the task's final review) and settled.
  type SpawnHooks = { record(jobId: string): Task; ended(jobId: string, status: string, turnLimit: boolean): void };
  const specHooks = (cwd: string, task: Task, spec: Spec, input: SpawnInput): SpawnHooks => ({
    record: (jobId) => step(cwd, task, spec, "dispatched", { role: input.role, phase: input.phase, jobId, ...input.dispatch }),
    ended: (jobId, status, turnLimit) => jobEndedByServer(cwd, task.id, spec.id, jobId, status, input.role, input.phase, turnLimit),
  });
  async function spawnFor(cwd: string, task: Task, spec: Spec | null, ctx: ExtensionContext, signal: AbortSignal | undefined, input: SpawnInput, hooks?: SpawnHooks) {
    const selected = roleModel(task, input.role, ctx);
    const settle = hooks ?? specHooks(cwd, task, spec!, input);
    // Reserve a share before computing the limit, then yield one macrotask so dispatches started in
    // the same tool batch (parallel tool calls) all hold their reservation before any computes its
    // share: parallel spawns cannot each take the whole remaining budget. Released once recorded.
    const release = reserveSpawn(task.id);
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      // The caller flushed the usage batch before its precheck; the latest record bounds this job.
      const maxTurns = budgetTurns(load(cwd, task.id), inFlightSpawns(task.id) - 1);
      if (!maxTurns) throw new Error("409：预算已用完（模型调用次数），不能派发新的子 Agent；请用户加预算后再继续");
      return await spawnRecorded(cwd, task, ctx, signal, input, selected, maxTurns, settle);
    } finally { release(); }
  }
  async function spawnRecorded(cwd: string, task: Task, ctx: ExtensionContext, signal: AbortSignal | undefined,
    input: SpawnInput, selected: RoleModel, maxTurns: number, hooks: SpawnHooks) {
    if (input.role === "implementer") requireWriterTools("实施子 Agent", input.tools ?? runtime.enabledTools());
    const job = await runtime.spawn({ agent: AGENT_NAMES[input.role], task: clip(input.text, MAX_TEXT), tools: input.tools,
      ...(input.role === "implementer" ? {} : { readOnlyBuiltins: true }),
      ...(input.verdictKind ? { verdictKind: input.verdictKind } : {}),
      provider: selected.provider, model: selected.model, thinkingLevel: input.thinkingLevel ?? selected.thinkingLevel,
      maxTurns, timeoutSeconds: 3600, cwd: input.dir, ...(input.writeRoot ? { writeRoot: input.writeRoot } : {}),
      // The job → task/role mapping is bound here, at spawn, so no assistant message can arrive unattributed.
      onUsage: (_job, usage) => recordTaskUsage(core(), { cwd, taskId: task.id, role: input.role }, { cost: { total: usage.cost } }),
      onEnd: (ended) => {
        flushDevTaskUsage();
        // A stop at the job's own turn limit (status cancelled) is a budget stop, not the user's cancel.
        const turnLimit = ended.status === "cancelled" && (ended.turns ?? 0) >= maxTurns;
        hooks.ended(ended.id, ended.status, turnLimit);
      } }, ctx, signal);
    try { return { job, task: hooks.record(job.id) }; }
    catch (error) { await runtime.cancel(job.id).catch(() => undefined); throw error; }
  }

  /**
   * A pipeline job ended (completed, failed, cancelled — also on runtime disposal — or timed out):
   * the server records job_ended itself and wakes the main chat (auto-advance). A job the main agent
   * or sync() already settled is left as it is; the wake is still queued once for this end.
   * A job stopped by a cancel (the user's task cancel or revert, the main agent's own cancel) is only
   * recorded: a cancelled/reverted task, or a cancelled job other than a turn-limit stop, queues no wake.
   */
  function jobEndedByServer(cwd: string, taskId: string, specId: string, jobId: string, status: string, role: string, phase: string, turnLimit = false) {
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
    if (task.status === "cancelled" || task.status === "reverted" || (status === "cancelled" && !turnLimit)) return;
    const spec = task.specs.find((item) => item.id === specId);
    const label = role === "implementer" ? "实施" : "审查";
    const what = `子 Spec ${specId}${spec ? `「${clip(spec.title, 80)}」` : ""}的${label}子 Agent（${phase}，${jobId}）`;
    wakeAfterJob({ cwd, taskId, sessionId: task.mainSession.id,
      reason: interrupted ? `${what}因运行时结束（服务器重启或会话关闭）而中断` : `${what}已结束：${status}` }, status,
    interrupted ? "" : `（已连续失败 ${MAX_FAILED_JOB_WAKES} 次：连续失败过多，之后的失败不再自动推进，请向用户说明情况）`);
  }

  async function prepare(cwd: string, taskId: string, specId: string) {
    const task = pipelineTask(cwd, taskId), spec = specOf(task, specId);
    const waiting = spec.dependsOn.filter((id) => task.specs.find((item) => item.id === id)?.status !== "merged");
    if (waiting.length) throw new Error(`409：依赖的子 Spec 尚未合并（${waiting.join("、")}），先合并它们再准备 ${spec.id}`);
    if (inPlace(task)) {
      // One spec at a time in the shared workspace: its edits and checks would collide with a second one.
      const active = task.specs.find((item) => item.id !== spec.id && !["pending", "merged", "dropped", "cancelled"].includes(item.status));
      if (active) throw new Error(`409：主工作区模式一次只做一个子 Spec：先让 ${active.id}（${active.status}）合并或处理掉，再准备 ${spec.id}`);
      call(() => core().checkTransition(task, spec.id, "prepare_started"));
      // The user's own uncommitted work must never end up in agent commits.
      requireCleanTarget(task);
    }
    return exclusive(task, spec, async () => {
      if (inPlace(task)) {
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
        removeLeftover(cwd, task, spec, specBranch(task.id, spec.id), repoRoot);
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
          let run = await check(cwd, task, spec, kind, command, dir);
          // An install can fail once and pass on the next try (a flaky network; on an exFAT volume macOS races uv's copy of its "._" sidecar files, which
          // is what blocked a real task's first prepare): up to three tries, each with its own log. A baseline failure is real and is not retried.
          for (let attempt = 1; kind === "install" && !run.ok && attempt < 3; attempt++) run = await check(cwd, task, spec, kind, command, dir);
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
   * other than the spec itself references it, it is clean and its branch has no commits beyond the target; otherwise 409.
   */
  function removeLeftover(cwd: string, task: Task, spec: Spec, branch: string, repoRoot: string) {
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
    // The spec being prepared may still carry its old record (a revision restarts it as pending without clearing it): not an owner.
    const owner = (call(() => core().list(cwd)).tasks as Task[]).find((record) => record.specs?.some((item) => item.worktree
      && !(record.id === task.id && item.id === spec.id)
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
    if (inPlace(task)) { onTarget(task); requireCleanTarget(task); }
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
  const testCommand = (task: Task, spec: Spec) => task.checks!.test.replace(/\{files\}/g, () => testFiles(spec).map(quote).join(" "));
  /** The spec's plan `context` files (read from the work directory's repository root), inlined within a byte budget. */
  const contextParts = (_task: Task, spec: Spec, root: string): string[] => {
    try { const block = contextBlock(root, spec.context); return block ? [block] : []; }
    catch { return []; }
  };
  function implementerText(cwd: string, task: Task, spec: Spec, phase: string, dir: string, note?: string) {
    const folder = specFolder(cwd, task, spec), trailer = `Dev-Task: ${task.id}/${spec.id}`;
    const files = testFiles(spec);
    // A rejected test-review block sends the spec back to writing_tests: the reason reaches the next tests dispatch too.
    const rejected = phase === "fix" ? rejection(task, spec)
      : phase === "tests" ? rejection(task, spec, spec.jobs.filter((job) => job.phase === "tests").at(-1)?.startedAt ?? "") : null;
    const testIssues = spec.testReview && !spec.testReview.passed ? issuesOf(cwd, task, spec, spec.testReview, "tests") : [];
    const work: Record<string, string> = {
      tests: `本阶段只写测试：按 spec.md 的测试用例在这些文件中写测试：${files.join("、")}。不要写任何实现代码。测试现在应当失败（实现还不存在）。把测试单独提交（一个或多个只含测试的提交）。`
        + (spec.testReview && !spec.testReview.passed ? `\n上一轮测试审查没有通过，问题：\n${formatIssues(testIssues)}\n按这些问题改写测试。` : "")
        + (rejected ? `\n用户驳回理由：\n${rejected}\n按驳回理由重写测试。` : ""),
      implement: `本阶段实现：让已提交的测试通过（测试命令：${testCommand(task, spec)}）。不要削弱或删除测试。实现完成后提交。`,
      fix: rejected
        ? `本阶段处理用户的驳回。用户驳回理由：\n${rejected}\n按驳回理由修改实现（必要时同时处理下面最新一轮审查问题），修改后提交。\n最新一轮审查问题：\n${formatIssues(latestIssues(cwd, task, spec))}`
        : `本阶段修复代码审查问题（第 ${spec.fixRounds}/5 轮）。最新一轮审查问题：\n${formatIssues(latestIssues(cwd, task, spec))}\n逐条修复或在报告中说明理由，修复后提交。`,
      merge_target: `本阶段解决合并冲突：在工作目录内运行 \`git merge ${task.targetBranch}\`，解决冲突，确认测试通过后提交合并（提交信息同样带尾注）。`,
    };
    const writeRoot = writeRootOf(task, spec);
    if (isDocs(spec)) {
      // The documentation sub-spec: only the listed paths (relative to the repository top level).
      const paths = (spec.files ?? []).map((file) => `- ${file.path}（${file.action === "create" ? "新建" : "修改"}）`).join("\n") || "- （spec.md 中列出的文档路径）";
      work.implement = [
        `本阶段更新正式文档。工作目录已包含所有已合并的代码子 Spec。只修改下面这些文档路径（相对于仓库根目录 ${writeRoot}），不要改代码、测试或 dev-tasks/：`,
        paths,
        `依据已合并的代码核对每一个事实（读代码、各子 Spec 的 spec.md 与 ${join(records(cwd, task), "specs")}），不写未实现的行为；遵循项目现有的文档写法与 AGENTS.md（若存在）。不写测试。完成后提交。`,
      ].join("\n");
      work.fix = rejected
        ? `本阶段处理用户的驳回。用户驳回理由：\n${rejected}\n按驳回理由修改文档（只改上面的文档路径），修改后提交。\n最新一轮审查问题：\n${formatIssues(latestIssues(cwd, task, spec))}`
        : `本阶段修复文档审查问题（第 ${spec.fixRounds}/5 轮），只改列出的文档路径：\n${paths}\n最新一轮审查问题：\n${formatIssues(latestIssues(cwd, task, spec))}\n逐条修复或在报告中说明理由，修复后提交。`;
      work.merge_target = `本阶段解决合并冲突：在工作目录内运行 \`git merge ${task.targetBranch}\`，解决冲突后提交合并（提交信息同样带尾注）。`;
    }
    return [
      `你是开发任务 ${JSON.stringify(task.title)} 中子 Spec ${spec.id}（${spec.title}）的实施 Agent。`,
      `工作目录：${dir}。${writeRoot !== dir ? `只在 ${writeRoot} 内修改文件` : "只在这个目录内修改文件"}；bash 命令只在这个目录内运行，绝不修改目录外的任何文件。不要启动子 Agent，不要自审。`,
      `先读子 Spec：${join(folder, "spec.md")}（只读）。`,
      ...(phase === "merge_target" ? [] : contextParts(task, spec, writeRoot)),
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
    if (inPlace(task)) onTarget(task);
    const dir = workdir(task, spec);
    if (!gitops().isClean(dir)) throw new Error(`工作目录 ${dir} 有未提交的修改：${what}需要先提交`);
    const missing = testFiles(spec).filter((file) => !existsSync(join(dir, file)));
    if (missing.length) throw new Error(`测试文件不存在：${missing.join("、")}`);
    return { dir, head: git(dir, ["rev-parse", "HEAD"]) };
  }

  async function redCheck(cwd: string, input: { taskId: string; specId: string }) {
    const task = pipelineTask(cwd, input.taskId), spec = specOf(task, input.specId);
    if (isDocs(spec)) throw new Error(NO_TESTS(spec));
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
    if (isDocs(spec)) throw new Error(NO_TESTS(spec));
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
    const docs = isDocs(spec);
    if (docs && input.kind === "tests") throw new Error(NO_TESTS(spec));
    if (!base) throw new Error(`子 Spec ${spec.id} 还没有准备好`);
    let head: string, diffBase: string, reviewExtra: Record<string, unknown> = {};
    if (input.kind === "tests") {
      precheck(task, spec, "codeReviewer", "test_review");
      if (!spec.testGate) throw new Error(`子 Spec ${spec.id} 还没有红灯验证：先 dev_task_spec_red_check`);
      head = spec.testGate.redSha;
      diffBase = base;
    } else {
      if (!gitops().isClean(dir)) throw new Error(`工作目录 ${dir} 有未提交的修改：审查只看已提交的改动，先让实施 Agent 提交`);
      head = git(dir, ["rev-parse", "HEAD"]);
      // The reviewed commit must be the one the green check passed on (the core enforces it too); the
      // docs spec has no green check: the review binds the current HEAD (reviewedSha) instead.
      if (!docs && !spec.green) throw new Error(`子 Spec ${spec.id} 还没有绿灯验证：先 dev_task_spec_green_check`);
      if (!docs && spec.green!.sha !== head) throw new Error(`子 Spec ${spec.id} 在绿灯验证之后有新提交：先重新 dev_task_spec_green_check`);
      // Full tasks diff against the merge base with the target branch, so target commits brought in by merge_target stay out.
      diffBase = spec.worktree ? gitops().mergeBase(dir, task.targetBranch!) : base;
      // Docs write guard: the core refuses (409) a docs review whose change touches unlisted paths.
      reviewExtra = { headSha: head, ...(docs ? { changedFiles: changedPaths(dir, diffBase, head) } : {}) };
      precheck(task, spec, "codeReviewer", "code_review", reviewExtra);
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
      ...contextParts(task, spec, writeRootOf(task, spec)),
      input.kind === "tests"
        ? [
          "审查测试：每个测试用例（Given/When/Then）是否被测试覆盖、测试是否真的验证验收标准、是否只写了测试没有实现。",
          `红灯运行日志：${join(records(cwd, task), spec.testGate!.redLog)}（看结尾部分）。判断测试是否因为正确的原因失败（实现还不存在或行为还不对）；如果失败来自环境问题（依赖缺失、命令写错、语法或导入错误、端口占用等），pass 必须为 false，并在 issues 中说明。`,
          "以上都满足时 pass 为 true。",
        ].join("\n")
        : docs
        ? `这是文档子 Spec（只改文档）。按两个轴审查：Spec 轴（文档与合并后的代码一致——在工作目录中核对代码，不写未实现的行为——并覆盖 spec.md 的每一条文档条目，只改了列出的文档路径：${(spec.files ?? []).map((file) => file.path).join("、") || "见 spec.md"}；无法判断时为 unknown）与规范轴（符合项目现有的文档写法与项目规范）。只报告实际问题，不提风格偏好。`
        : "按两个轴审查：Spec 轴（是否实现了 spec.md 的目标、范围与验收，不多不少；无法判断时为 unknown）与规范轴（是否符合项目规范与代码质量）。只报告实际问题，不提风格偏好。",
      `完成审查后，必须调用工具 ${SUBMIT_REVIEW_TOOL} 提交结论（参数的结构与下面的 JSON 一致），每个问题一条 issue，理由写在 issue 的 text 里；这是唯一被系统采用的方式。提交之后的最后一条回复只用一两句话说明，不要再写长篇报告。\n万一该工具不可用，才在最后的回复里只输出一个 JSON 对象，格式：${format}`,
    ].join("\n\n");
    // Always the read-only built-ins, whatever the parent has enabled or replaced: a blind reviewer only produces unusable output.
    const tools = [...READ_ONLY_TOOLS, SUBMIT_REVIEW_TOOL];
    const { job, task: next } = await spawnFor(cwd, task, spec, ctx, signal, { role: "codeReviewer", phase: input.kind === "tests" ? "test_review" : "code_review", text, tools, dir, verdictKind: input.kind,
      ...(input.kind === "code" ? { dispatch: reviewExtra } : {}) });
    return result(next, spec.id, { job, diff: outFile });
  }

  // The verdict is the reviewer child's own final output; a `result` from the main agent never decides it.
  function reviewRecord(cwd: string, input: { taskId: string; version: string; specId: string; kind: "tests" | "code"; result?: unknown }) {
    if (load(cwd, input.taskId).version !== input.version) throw new Error("任务已被其他会话修改，请先 dev_task_status 读取最新 version 再重试");
    const task = pipelineTask(cwd, input.taskId), spec = specOf(task, input.specId);
    const phase = input.kind === "tests" ? "test_review" : "code_review";
    const reviewer = spec.jobs.filter((job) => job.phase === phase && job.status === "completed").at(-1);
    if (!reviewer) throw new Error(`子 Spec ${spec.id} 没有完成的${input.kind === "tests" ? "测试" : "代码"}审查子 Agent：先 dev_task_spec_review kind=${input.kind}，等它结束`);
    if (reviewer.unusable) throw new Error(`409：审查子 Agent ${reviewer.jobId} 的输出已标记为无法使用，请重新运行 dev_task_spec_review kind=${input.kind}`);
    const record = runtime.get(reviewer.jobId);
    // No usable verdict: the job is marked unusable (only the owed review; the core checks it), so the
    // review may run again — the third such output blocks the spec for the user.
    const refuse = (why: string): never => {
      let after = "";
      try {
        const marked = specOf(step(cwd, task, spec, "review_unusable", { jobId: reviewer.jobId }), spec.id);
        after = marked.status === "blocked" ? `。子 Spec 已受阻：${marked.blockedReason ?? "审查输出多次无法使用"}；停下交给用户` : "。这次输出已标记为无法使用";
      } catch { /* not the owed review: nothing to mark */ }
      throw new Error(`409：${why}${after}`);
    };
    // A cut-off output may have lost its real verdict; an earlier object must not stand in for it.
    if (record?.truncated) refuse(`审查子 Agent ${reviewer.jobId} 的输出被截断，结论不可信；请重新运行 dev_task_spec_review kind=${input.kind}，要求最后的回复只输出结论 JSON`);
    const output = record?.result ?? "";
    // The submitted tool call first (structured by construction), then a JSON object in the reply text.
    const verdict = (record?.submitted ? parseVerdict(record.submitted, input.kind) : null) ?? parseVerdict(output, input.kind);
    if (!verdict || verdict.kind === "final") {
      // A substantive review that did not come in the required form (neither the submit tool nor a JSON object) is not
      // thrown away: failing closed it is recorded as "not passed" with the text as the issue, so the implementer
      // gets what the reviewer wrote. It can never pass, so re-running reviews cannot shop for a verdict. A reply that
      // says the reviewer could not do the review is still unusable.
      const prose = output.trim();
      if (!record?.submitted && prose.length >= 80 && !BLIND_REVIEW.test(prose)) {
        const issue = { id: "prose-review", severity: "important", text: clip(prose, 1800) };
        const note = { salvaged: "审查子 Agent 没有按约定提交结论（工具或 JSON），已按“未通过”记录，它写的内容作为审查意见交给实施者" };
        const recorded = input.kind === "tests"
          ? step(cwd, task, spec, "test_review_recorded", { passed: false, issues: [issue] })
          : step(cwd, task, spec, "code_review_recorded", { jobId: reviewer.jobId, specAxis: "unknown", standardsAxis: "fail", issues: [issue] });
        return result(recorded, spec.id, { reviewer: reviewer.jobId, ...note });
      }
      return refuse(`审查子 Agent ${reviewer.jobId} 的输出里没有可解析的结论（既没有调用 ${SUBMIT_REVIEW_TOOL}，也没有 JSON），请重新运行 dev_task_spec_review kind=${input.kind}`);
    }
    const ignored = input.result !== undefined ? { ignoredResult: "result 参数不参与结论；已记录审查子 Agent 自己输出的结论" } : {};
    if (verdict.kind === "tests") {
      return result(step(cwd, task, spec, "test_review_recorded", { passed: verdict.pass, issues: verdict.issues }), spec.id, { verdict, reviewer: reviewer.jobId, ...ignored });
    }
    let next = step(cwd, task, spec, "code_review_recorded", { jobId: reviewer.jobId, specAxis: verdict.specAxis, standardsAxis: verdict.standardsAxis, issues: verdict.issues });
    // The person chose "hands-off": a one-way spec that passed its review is approved on their pre-authorization
    // (recorded as their approval, bound to the reviewed commit like any other). Only the web can set the switch.
    let autoApproved = false;
    if (task.autonomy === "hands-off" && specOf(next, spec.id).status === "awaiting_approval") {
      // The verdict is already recorded: a failed approval leaves the spec waiting for the user, never an error.
      try { next = core().approveSpec(cwd, next.id, next.version, spec.id) as Task; autoApproved = true; } catch { /* Stays awaiting_approval. */ }
    }
    return result(next, spec.id, { verdict, reviewer: reviewer.jobId, ...ignored, ...(autoApproved ? { autoApproved: "单向门已按你选择的“无人介入”自动通过，可以合并" } : {}) });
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
      // Docs specs: the paths the reviewed commit changes since its merge base with the target branch (write guard).
      const changedFiles = isDocs(spec) ? changedPaths(target, git(target, ["merge-base", `refs/heads/${task.targetBranch}`, headSha]), headSha) : undefined;
      const observed = { targetClean: gitops().isClean(target), currentBranch: gitops().currentBranch(target), headSha, ...(changedFiles ? { changedFiles } : {}) };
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
      // The docs spec lands as one `docs: …` commit.
      const commitMessage = `${commitSubject(isDocs(spec) ? `docs: ${spec.title}` : spec.title)}\n\n${body ? `${body}\n\n` : ""}${trailer}\n`;
      try {
        let note: string | undefined;
        if (inPlace(task)) {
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

  // ---- Whole-task final review (phase 4) ----
  /** One server-side final-review write against the latest version, with notifications. */
  const finalStep = (cwd: string, taskId: string, write: (version: string) => unknown) => {
    const latest = load(cwd, taskId);
    const next = call(() => write(latest.version)) as Task;
    notifyTaskChange(latest, next, { cwd });
    return next;
  };
  const finalResult = (task: Task, extra: Record<string, unknown> = {}) => deps.response({ ...extra, task: summary(task), next: finalNext(task) ?? "还有子 Spec 没有合并：按各子 Spec 的 next 继续" });
  /**
   * The final review job ended: recorded by the server itself, then the main chat is woken (as for
   * spec jobs). A cancelled job other than a turn-limit stop, or a cancelled/reverted task, only records.
   */
  function finalEndedByServer(cwd: string, taskId: string, jobId: string, status: string, turnLimit: boolean) {
    let task: Task | undefined;
    try { task = load(cwd, taskId); } catch { return; }
    const interrupted = status === "interrupted";
    for (let attempt = 0; !interrupted && attempt < 3; attempt++) {
      try {
        if (attempt) task = load(cwd, taskId);
        const job = task.finalReview?.job;
        if (!job || job.jobId !== jobId || job.status !== "running") break;
        const prior = task;
        task = core().finalReviewJobEnded(cwd, taskId, task.version, { jobId, status }) as Task;
        notifyTaskChange(prior, task, { cwd });
        break;
      } catch (error) { if ((error as { status?: unknown } | null)?.status !== 409) break; }
    }
    if (!task.mainSession?.id || task.status === "cancelled" || task.status === "reverted" || (status === "cancelled" && !turnLimit)) return;
    wakeAfterJob({ cwd, taskId, sessionId: task.mainSession.id,
      reason: interrupted ? `整体审查子 Agent（${jobId}）因运行时结束（服务器重启或会话关闭）而中断` : `整体审查子 Agent（${jobId}）已结束：${status}，记录结论用 dev_task_final_review_record` }, status);
  }
  /** The merge base every merged spec started from: the task's starting point on the target branch. */
  function taskBase(task: Task, head: string): string {
    const bases = [...new Set(task.specs.filter((spec) => spec.status === "merged").map(baseOf).filter((value): value is string => Boolean(value)))];
    if (!bases.length) throw new Error("409：找不到任务的起始提交（子 Spec 没有记录 baseSha），不能生成整体 diff");
    return bases.length === 1 ? git(task.targetPath!, ["merge-base", bases[0], head]) : git(task.targetPath!, ["merge-base", "--octopus", ...bases]);
  }
  async function finalReview(cwd: string, ctx: ExtensionContext, signal: AbortSignal | undefined, input: { taskId: string; note?: string }) {
    flushDevTaskUsage();
    const task = pipelineTask(cwd, input.taskId);
    const target = task.targetPath!;
    let head: string;
    try { head = git(target, ["rev-parse", "--verify", `refs/heads/${task.targetBranch}^{commit}`]); }
    catch (error) { throw new Error(`409：读不到目标分支 ${task.targetBranch} 的提交：${message(error)}`); }
    // The core decides whether the final review may start now (every spec merged, nothing running, a
    // clean target on the locked branch…).
    excludeArtifacts(task);
    const targetClean = gitops().isClean(target);
    const observed: FinalTarget = { headSha: head, targetClean, currentBranch: gitops().currentBranch(target), ...(targetClean ? {} : { dirty: gitops().dirtyPaths(target, 20) }) };
    try { call(() => core().finalReviewCheck(task, observed)); }
    catch (error) { throw new Error(`409：${message(error)}`); }
    const base = taskBase(task, head);
    const folder = join(records(cwd, task), "final-review");
    mkdirSync(folder, { recursive: true });
    const count = readdirSync(folder).filter((name) => /^review-\d+\.diff$/.test(name)).length;
    const outFile = join(folder, `review-${count + 1}.diff`);
    const diffTruncated = Boolean(gitops().diffPackage({ cwd: target, baseSha: base, head, outFile })?.truncated);
    const live = task.specs.filter((spec) => spec.status !== "dropped");
    const merges = live.map((spec) => `- ${spec.id}${spec.kind && spec.kind !== "code" ? `（${spec.kind === "docs" ? "文档" : "修复"}）` : ""}「${spec.title}」：${(spec.merge as { commitSha?: string } | null)?.commitSha ? short((spec.merge as { commitSha: string }).commitSha) : "无合并提交"}；子 Spec：${join(specFolder(cwd, task, spec), "spec.md")}`);
    let root = target;
    try { root = git(target, ["rev-parse", "--show-toplevel"]); } catch { /* the target itself */ }
    const standards = [...new Set([target, root])].flatMap((dir) => ["AGENTS.md", "CLAUDE.md"].map((name) => join(dir, name))).filter((file) => existsSync(file));
    const review = task.finalReview!;
    const previous = review.rounds.filter((item) => item.round >= review.cycleStart).at(-1);
    const format = `{"verdict": "can_complete"|"cannot_complete"|"fix_then_complete", "issues": [{"id": "...", "severity": "critical|important|minor", "text": "...", "file": "...", "line": 1, "specId": "..."}]}`;
    const text = [
      `你是开发任务 ${JSON.stringify(task.title)} 的整体审查 Agent：所有子 Spec 都已合并到目标分支 ${task.targetBranch}，你判断整个任务能否完成。只读：不要修改任何文件，不要运行会改动文件的命令。`,
      `工作目录（目标工作区）：${target}，当前提交 ${short(head)}。`,
      `任务需求：${join(records(cwd, task), "requirements.md")}`,
      `各子 Spec（目标、范围、验收标准在各自的 spec.md 中）与合并提交：\n${merges.join("\n")}`,
      `整体改动包（${short(base)}..${short(head)} 的提交列表、统计与 diff）：${outFile}`,
      ...(diffTruncated ? [`注意：整体改动包超过大小上限，diff 已被截断。改动包开头的提交列表是完整的：逐个提交审查——用只读工具阅读各提交涉及的文件（工作目录 ${target}），不要只依据截断的 diff 下结论。`] : []),
      standards.length ? `项目规范：${standards.join("、")}` : "项目没有 AGENTS.md/CLAUDE.md；按仓库现有代码与文档写法判断。",
      ...(previous ? [`上一轮整体审查（第 ${previous.round} 轮，${FINAL_LABEL[previous.verdict]}）的问题：${join(records(cwd, task), previous.issuesFile)}；逐条确认是否已修复。`] : []),
      [
        "审查整个任务，而不是单个子 Spec：",
        "1. 跨子 Spec 的集成：各部分是否真正连在一起工作（接口、调用、配置、数据流），没有遗漏的衔接；",
        "2. 验收覆盖：需求与每个子 Spec 的验收标准是否都被实现，没有缺失或只做了一半；",
        "3. 文档与代码一致：正式文档（AGENTS.md、docs/ 等）描述的行为与已合并的代码一致。",
        "结论：can_complete（可以完成，最多只有不影响完成的小问题）；fix_then_complete（有需要修复的问题，修复后可完成——只允许一轮修复）；cannot_complete（有无法通过一轮修复解决的问题，需要用户处理）。",
        "需要时在工作目录中阅读代码核对。只报告实际问题，不提风格偏好；issues 中能对应到子 Spec 时写 specId。",
      ].join("\n"),
      `完成审查后，必须调用工具 ${SUBMIT_REVIEW_TOOL} 提交结论（参数的结构与下面的 JSON 一致），每个问题一条 issue，理由写在 issue 的 text 里；这是唯一被系统采用的方式。提交之后的最后一条回复只用一两句话说明，不要再写长篇报告。\n万一该工具不可用，才在最后的回复里只输出一个 JSON 对象，格式：${format}`,
      ...(input.note ? [`主 Agent 补充说明：\n${input.note}`] : []),
    ].join("\n\n");
    // Always the read-only built-ins, whatever the parent has enabled or replaced: a blind reviewer only produces unusable output.
    const tools = [...READ_ONLY_TOOLS, SUBMIT_REVIEW_TOOL];
    const spawn: SpawnInput = { role: "finalReviewer", phase: "final_review", text, tools, dir: target, verdictKind: "final" };
    const { job, task: next } = await spawnFor(cwd, task, null, ctx, signal, spawn, {
      record: (jobId) => finalStep(cwd, task.id, (version) => core().finalReviewDispatched(cwd, task.id, version, { jobId, ...observed })),
      ended: (jobId, status, turnLimit) => finalEndedByServer(cwd, task.id, jobId, status, turnLimit),
    });
    return finalResult(next, { job, diff: outFile, reviewedHead: head, ...(diffTruncated ? { diffTruncated } : {}) });
  }
  // The verdict is the final reviewer child's own last JSON object; the main agent never asserts it.
  function finalReviewRecord(cwd: string, input: { taskId: string; version: string; result?: unknown }) {
    if (load(cwd, input.taskId).version !== input.version) throw new Error("任务已被其他会话修改，请先 dev_task_status 读取最新 version 再重试");
    const task = pipelineTask(cwd, input.taskId);
    const job = task.finalReview?.job;
    if (!task.finalReview || !job) throw new Error("还没有整体审查子 Agent：先 dev_task_final_review");
    if (job.status === "running") throw new Error(`整体审查子 Agent ${job.jobId} 仍在运行：用 tianforge_subagent_result {id: "${job.jobId}", waitSeconds: 30} 等它结束后再记录`);
    if (task.finalReview.rounds.some((item) => item.jobId === job.jobId)) throw new Error(`409：整体审查子 Agent ${job.jobId} 的结论已经记录过`);
    if (job.status !== "completed") throw new Error(`409：整体审查子 Agent ${job.jobId} 没有正常结束（${job.status}），请重新运行 dev_task_final_review`);
    const record = runtime.get(job.jobId);
    // No usable verdict: the job is marked unusable so the review may run again; the third such output
    // in a cycle blocks the task for the user.
    const refuse = (why: string): never => {
      let after = "";
      try {
        const marked = finalStep(cwd, task.id, (version) => core().finalReviewUnusable(cwd, task.id, version, { jobId: job.jobId }));
        after = marked.finalReview?.blockedReason ? `。任务已受阻：${marked.finalReview.blockedReason}；停下交给用户` : "。这次输出已标记为无法使用";
      } catch { /* already marked or not the owed review */ }
      throw new Error(`409：${why}${after}`);
    };
    if (job.unusable) throw new Error(`409：整体审查子 Agent ${job.jobId} 的输出已标记为无法使用，请重新运行 dev_task_final_review`);
    if (job.superseded) throw new Error(`409：整体审查子 Agent ${job.jobId} 审查的是修订之前的需求，结论不再记录：请重新运行 dev_task_final_review`);
    if (record?.truncated) refuse(`整体审查子 Agent ${job.jobId} 的输出被截断，结论不可信；请重新运行 dev_task_final_review，要求最后的回复只输出结论 JSON`);
    const verdict = (record?.submitted ? parseVerdict(record.submitted, "final") : null) ?? parseVerdict(record?.result ?? "", "final");
    if (!verdict || verdict.kind !== "final") return refuse(`整体审查子 Agent ${job.jobId} 的输出里没有可解析的结论 JSON，请重新运行 dev_task_final_review`);
    const next = finalStep(cwd, task.id, (version) => core().recordFinalReview(cwd, task.id, version, { jobId: job.jobId, verdict: verdict.verdict, issues: verdict.issues }));
    const ignored = input.result !== undefined ? { ignoredResult: "result 参数不参与结论；已记录整体审查子 Agent 自己输出的结论" } : {};
    return finalResult(next, { verdict, reviewer: job.jobId, ...ignored });
  }
  function addFixSpec(cwd: string, input: { taskId: string; version: string } & Record<string, unknown>) {
    const { taskId, version, ...fields } = input;
    if (load(cwd, taskId).version !== version) throw new Error("任务已被其他会话修改，请先 dev_task_status 读取最新 version 再重试");
    const task = pipelineTask(cwd, taskId);
    const next = finalStep(cwd, task.id, (latest) => core().addFixSpec(cwd, task.id, latest, fields));
    const fixId = next.finalReview?.fixSpecId;
    return fixId ? result(next, fixId) : finalResult(next);
  }

  /**
   * A pipeline task's status. By default the compact `summary` plus what decides whether to proceed
   * (pause, budget, usage, auto-advance); `full` returns the whole record (steps, test cases, check
   * logs, decisions) at about 2 KB per spec. Tasks without a pipeline always return their record:
   * their steps and checklist are what the agent updates.
   */
  function status(cwd: string, taskId: string, full = false) {
    const task = sync(cwd, taskId);
    if (!isPipeline(task)) return { task };
    const final = finalNext(task);
    const shown = full ? task : { ...summary(task), paused: task.paused ?? null, autoAdvance: task.autoAdvance ?? false, budget: task.budget ?? null, usage: task.usage ? { calls: task.usage.calls, cost: task.usage.cost ?? 0 } : null };
    return { task: shown, ...(full ? {} : { brief: true }), next: Object.fromEntries(task.specs.map((spec) => [spec.id, nextStep(task, spec)])), ...(final ? { final } : {}) };
  }

  return { sync, status, prepare, dispatch, jobEnded, redCheck, greenCheck, review, reviewRecord, merge, finalReview, finalReviewRecord, addFixSpec };
}

// Untracked (not ignored) paths, NUL-separated so unusual names stay exact.
function untracked(cwd: string): Set<string> {
  const out = execFileSync("git", ["status", "--porcelain", "-z", "--untracked-files=all"], { cwd, encoding: "utf8", timeout: 30_000 });
  return new Set(out.split("\0").filter((entry) => entry.startsWith("?? ")).map((entry) => entry.slice(3)));
}

type Verdict = { kind: "tests"; pass: boolean; issues: Issue[] } | { kind: "code"; specAxis: string; standardsAxis: string; issues: Issue[] }
  | { kind: "final"; verdict: FinalVerdict; issues: Issue[] };
const FINAL_VERDICTS: FinalVerdict[] = ["can_complete", "cannot_complete", "fix_then_complete"];
const SEVERITIES = ["critical", "important", "minor"];
// Reviewer issues as the core accepts them; entries without text are dropped.
function reviewIssues(value: unknown): Issue[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 1000).flatMap((item, index) => {
    if (!item || typeof item !== "object" || typeof item.text !== "string" || !item.text.trim()) return [];
    const id = typeof item.id === "string" && item.id.trim() ? clip(item.id.trim(), 90) : `issue-${index + 1}`;
    return [{ id, severity: SEVERITIES.includes(item.severity) ? item.severity : "important", text: clip(item.text.trim(), 1000),
      ...(typeof item.file === "string" && item.file.trim() ? { file: clip(item.file.trim(), 300) } : {}),
      ...(Number.isSafeInteger(item.line) && item.line >= 1 ? { line: item.line } : {}),
      ...(typeof item.specId === "string" && item.specId.trim() ? { specId: clip(item.specId.trim(), 90) } : {}) }];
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
export function parseVerdict(text: string, kind: "tests" | "code" | "final"): Verdict | null {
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
    if (kind === "final" && typeof record.verdict === "string" && (FINAL_VERDICTS as string[]).includes(record.verdict)) return { kind, verdict: record.verdict as FinalVerdict, issues: reviewIssues(record.issues) };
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
    description: "Write the sub-spec's diff package and start the read-only code reviewer: kind tests reviews the red test commit (with the red run's log), kind code reviews the green commit against its merge base with the target branch. Returns the job; record its JSON verdict with dev_task_spec_review_record. A finished review must be recorded before another review of the same kind starts (409 otherwise), unless its output was unusable.",
    parameters: { type: "object", properties: { ...base, kind: { type: "string", enum: ["tests", "code"] } }, required: ["taskId", "specId", "kind"], additionalProperties: false },
    async execute(_id, input, signal, _update, ctx) {
      return pipeline.review(ctx.cwd, ctx, signal, fields<{ taskId: string; specId: string; kind: "tests" | "code" }>(input));
    },
  });
  pi.registerTool({ name: "dev_task_spec_review_record", label: "Record review",
    description: "Record the latest completed reviewer's verdict, read from that sub-agent's own final output (its last JSON object: tests {pass, issues}, code {specAxis, standardsAxis, issues}). A missing, unparsable or truncated verdict is refused (409) and marks that output unusable, so the review may run again; the third unusable output blocks the spec until the user rejects it (spec-reject) or revises the task. A failing code review starts a fix round (at most 5); a passing one makes the spec ready to merge (two-way) or waits for the user's approval (one-way).",
    parameters: { type: "object", properties: { ...base, version: VERSION, kind: { type: "string", enum: ["tests", "code"] },
      result: { type: "object", description: "Ignored: the verdict always comes from the reviewer sub-agent's output." } },
    required: ["taskId", "version", "specId", "kind"], additionalProperties: false },
    async execute(_id, input, _signal, _update, ctx) {
      return pipeline.reviewRecord(ctx.cwd, fields<{ taskId: string; version: string; specId: string; kind: "tests" | "code"; result: Record<string, unknown> }>(input));
    },
  });
  pi.registerTool({ name: "dev_task_final_review", label: "Final review",
    description: "Once every sub-spec of a pipeline task is merged and nothing runs: write the whole-task diff package (task start..target HEAD) and start the read-only final reviewer (finalReviewer role) in the target workspace with the requirements, every spec.md, the merged commits and AGENTS.md. Returns the job; wait with tianforge_subagent_result, then record its verdict with dev_task_final_review_record. A second review needs a new commit on the target (after the fix spec merged). A finished review must be recorded with dev_task_final_review_record before another starts (409 otherwise), unless its output was unusable.",
    parameters: { type: "object", properties: { taskId: ID, note: { type: "string", maxLength: 4000 } }, required: ["taskId"], additionalProperties: false },
    async execute(_id, input, signal, _update, ctx) {
      return pipeline.finalReview(ctx.cwd, ctx, signal, fields<{ taskId: string; note?: string }>(input));
    },
  });
  pi.registerTool({ name: "dev_task_final_review_record", label: "Record final review",
    description: "Record the final reviewer's verdict, read from that sub-agent's own final output (its last JSON object {verdict: can_complete|cannot_complete|fix_then_complete, issues}). A missing, unparsable or truncated verdict is refused (409) and marks that output unusable, so dev_task_final_review may run again; the third unusable output in a cycle blocks the task. cannot_complete, or a second verdict that is not can_complete, blocks the task for the user; fix_then_complete allows one fix spec (dev_task_add_fix_spec).",
    parameters: { type: "object", properties: { taskId: ID, version: VERSION,
      result: { type: "object", description: "Ignored: the verdict always comes from the final reviewer sub-agent's output." } },
    required: ["taskId", "version"], additionalProperties: false },
    async execute(_id, input, _signal, _update, ctx) {
      return pipeline.finalReviewRecord(ctx.cwd, fields<{ taskId: string; version: string; result?: unknown }>(input));
    },
  });
  const text = (maxLength: number) => ({ type: "string", minLength: 1, maxLength }) as const;
  pi.registerTool({ name: "dev_task_add_fix_spec", label: "Add fix spec",
    description: "After a fix_then_complete final review: add the one fix sub-spec of this review cycle (kind fix, depends on every other spec, the highest existing door, full pipeline gates: tests first, red/green checks, reviews, merge). Validated like a plan spec; test cases refer to acceptance items by index. Then run it through the pipeline and call dev_task_final_review again.",
    parameters: { type: "object", properties: { taskId: ID, version: VERSION, title: text(120), reason: { ...text(500), description: "Why: the final review issues this fix addresses (recorded as a decision)." }, goal: text(4000),
      acceptance: { type: "array", minItems: 1, maxItems: 50, items: text(500) },
      steps: { type: "array", minItems: 1, maxItems: 100, items: text(500) },
      testCases: { type: "array", minItems: 1, maxItems: 100, items: { type: "object", properties: { id: ID, acceptance: { type: "integer", minimum: 0 },
        given: text(500), when: text(500), then: text(500), kind: { type: "string", enum: ["unit", "api", "browser"] }, file: text(300) },
      required: ["id", "acceptance", "given", "when", "then", "kind", "file"], additionalProperties: false } } },
    required: ["taskId", "version", "title", "reason", "goal", "acceptance", "steps", "testCases"], additionalProperties: false },
    async execute(_id, input, _signal, _update, ctx) {
      return pipeline.addFixSpec(ctx.cwd, fields<{ taskId: string; version: string } & Record<string, unknown>>(input));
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
