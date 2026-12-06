"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

// Spec pipeline state machine (phase 2): server-owned spec records, merge gates and the
// user's approve/reject decisions. Copied with the core to <project>/dev-tasks/tool/.
// Both sizes end in `merged`: a full-size spec when its squash lands on the target branch, a
// small spec when its own commits are squashed in the target worktree.
const { fail, text } = require("./fsutil.cjs");
const tasks = require("./tasks.cjs");

const EVENTS = ["prepare_started", "prepared", "prepare_failed", "dispatched", "job_ended", "red_verified", "red_failed", "green_verified", "check_blocked", "test_review_recorded", "code_review_recorded", "approved", "rejected", "merge_started", "merged", "merge_conflict", "merge_failed", "interrupted"];
// Statuses with work in flight; a restart or a lost job turns them into `interrupted`.
const ACTIVE = ["preparing", "writing_tests", "test_review", "implementing", "reviewing", "fixing", "merging"];
const PHASE_ROLE = { tests: "implementer", implement: "implementer", fix: "implementer", merge_target: "implementer", test_review: "codeReviewer", code_review: "codeReviewer" };
// Per dispatched phase: the statuses it may start from, the status it leads to, the test-gate
// precondition, and the only interrupted status it may resume (`interruptedFrom`).
const DISPATCH = {
  tests: { from: ["ready", "writing_tests"], to: "writing_tests", gate: null, resumes: "writing_tests" },
  test_review: { from: ["test_review"], to: "test_review", gate: "red", resumes: "test_review" },
  implement: { from: ["implementing"], to: "implementing", gate: "passed", resumes: "implementing" },
  code_review: { from: ["implementing", "fixing", "reviewing"], to: "reviewing", gate: "passed", resumes: "reviewing" },
  fix: { from: ["fixing", "rejected", "blocked"], to: "fixing", gate: "passed", resumes: "fixing" },
  // After a squash conflict: merge the target branch into the spec worktree, then review again.
  merge_target: { from: ["conflict"], to: "fixing", gate: "passed", resumes: "merge_target" },
};
const JOB_END = ["completed", "failed", "cancelled", "timed_out"];
// Events that start new work: refused while tasks.canProceed() reports a reason (paused, over budget,
// cancelled, reverted, completed). Every other event still lets work already in flight settle.
const NEW_WORK = ["prepare_started", "dispatched", "merge_started"];
// Cancelled and reverted tasks are read-only except for these: a job that was running when the task
// was cancelled may still end or be found lost. Test/review results and merge events are refused (a
// task cannot be cancelled during a merge, see tasks.cancelTask).
const SETTLING = ["job_ended", "interrupted"];
/** Throws 409 when `event` may not apply to the task as a whole now. */
function guard(task, event) {
  if (task.status === "completed") fail(409, "任务已完成，不能再推进子 Spec");
  if (tasks.CLOSED.includes(task.status) && !SETTLING.includes(event)) fail(409, `${task.status === "cancelled" ? "任务已取消" : "任务已整体撤回"}，只读：不能执行 ${event}`);
  if (NEW_WORK.includes(event)) {
    const reasons = tasks.canProceed(task);
    if (reasons.length) fail(409, `不能执行 ${event}：${reasons.join("；")}`);
  }
}
const SEVERITY_ORDER = { critical: 0, important: 1, minor: 2 };

const illegal = (spec, event) => fail(400, `子 Spec ${spec.id} 当前状态为 ${spec.status}${spec.status === "interrupted" && spec.interruptedFrom ? `（中断于 ${spec.interruptedFrom}）` : ""}，不能执行 ${event}`);
const expect = (spec, event, statuses) => { if (!statuses.includes(spec.status)) illegal(spec, event); };
// A spec blocked by an untrustworthy check in the user's checkout (`blockedFrom`) may repeat that step.
const blockedIn = (spec, statuses) => spec.status === "blocked" && statuses.includes(spec.blockedFrom);
// Either one of `statuses` (or blocked by a check while in one), or interrupted while in `resumes`.
const expectOrResume = (spec, event, statuses, resumes) => {
  if (statuses.includes(spec.status) || blockedIn(spec, statuses) || (spec.status === "interrupted" && spec.interruptedFrom === resumes)) return;
  illegal(spec, event);
};
// One of `statuses`, or blocked by a check while in one; returns the status the step continues from.
const expectOrBlocked = (spec, event, statuses) => {
  if (statuses.includes(spec.status)) return spec.status;
  if (blockedIn(spec, statuses)) return spec.blockedFrom;
  return illegal(spec, event);
};
const CHECK_STATUSES = ["writing_tests", "implementing", "fixing"];
// What an interruption remembers: the status, except that a fixing spec whose latest work was a
// merge_target run is marked "merge_target", so fix and merge_target never resume each other.
function resumeMarker(spec) {
  if (spec.status !== "fixing") return spec.status;
  const work = spec.jobs.filter((job) => job.phase === "fix" || job.phase === "merge_target").at(-1);
  return work && work.phase === "merge_target" ? "merge_target" : "fixing";
}
const running = (spec) => spec.jobs.filter((job) => job.status === "running");
function idle(spec, event) {
  if (running(spec).length) fail(409, `子 Spec ${spec.id} 仍有子 Agent 在运行（${running(spec).map((job) => job.jobId).join("、")}），不能执行 ${event}`);
}
const object = (data) => {
  if (data === undefined || data === null) return {};
  if (typeof data !== "object" || Array.isArray(data)) fail(400, "Invalid transition data");
  return data;
};
// Keeps the newest jobs: the oldest finished job that is not the latest of its phase goes first, so
// the gates (latest tests, test review, implementation/fix and code review) never lose their job.
function capJobs(jobs) {
  const next = [...jobs];
  while (next.length > tasks.KEEP_JOBS) {
    const latest = (job) => next.filter((item) => item.phase === job.phase).at(-1) === job;
    const index = next.findIndex((job) => job.status !== "running" && !latest(job));
    if (index < 0) break;
    next.splice(index, 1);
  }
  return next;
}
// Pipeline tasks (locked to a branch) only count merged dependencies; phase-1 tasks keep `completed`.
const depDone = (task, other) => Boolean(other) && (task.targetBranch ? other.status === "merged" : tasks.FINISHED_SPEC.includes(other.status));

/**
 * Missing merge gates for one spec (empty when it may be merged). `target` describes the
 * target worktree and the commit to merge as observed by the caller right before merging.
 */
function canMerge(task, specId, target) {
  const spec = task.specs.find((item) => item.id === specId);
  if (!spec) fail(404, "Spec not found");
  // headSha: the commit that would be merged (spec branch tip, or the target HEAD for a small task).
  const { targetClean, currentBranch, headSha } = target || {};
  const missing = [];
  const gate = spec.testGate;
  if (!gate || !gate.redSha) missing.push("测试关卡未通过：没有红灯验证（测试需要在实现前先失败）");
  else if (!gate.reviewPassed) missing.push("测试关卡未通过：测试审查还没有通过");
  const latest = (spec.reviews || []).at(-1);
  const passed = latest && latest.specAxis === "pass" && latest.standardsAxis === "pass";
  if (!passed) missing.push("最新一轮代码审查未通过（Spec 轴与规范轴都需要通过）");
  // The merged commit must be the reviewed one: the spec branch tip (small tasks: the target HEAD).
  else if (!latest.reviewedSha || headSha !== latest.reviewedSha) missing.push("评审后分支有新提交：由用户在卡片中驳回 → 修复 → 转绿 → 重新审查");
  if (spec.door === "one-way") {
    // The approval must follow the latest review and name its reviewed commit: a new review round needs a new approval.
    const approved = latest && task.decisions.some((item) => item.kind === "approve" && item.by === "user" && item.specId === spec.id && item.at >= latest.at
      && item.sha !== undefined && item.sha === latest.reviewedSha);
    if (!approved) missing.push("单向门需要你的通过（approve）");
  }
  for (const dep of spec.dependsOn) {
    if (!depDone(task, task.specs.find((item) => item.id === dep))) missing.push(`依赖的子 Spec ${dep} 尚未合并`);
  }
  if (targetClean !== true) missing.push("目标工作区有未提交的修改，需要先保持干净");
  if (!task.targetBranch) missing.push("需要 Git 仓库：任务没有锁定目标分支");
  else if (currentBranch !== task.targetBranch) missing.push(`目标工作区当前分支是 ${typeof currentBranch === "string" && currentBranch ? currentBranch : "未知"}，不是任务锁定的 ${task.targetBranch}`);
  return missing;
}

// Review issues beyond the record limit are dropped, least severe first; the record keeps the count.
function trimIssues(issues) {
  if (issues === undefined) return { issues: [] };
  if (!Array.isArray(issues) || issues.length > 1000) fail(400, "Invalid review issues");
  if (issues.length <= tasks.MAX_ISSUES) return { issues };
  const rank = (issue) => SEVERITY_ORDER[issue && issue.severity] ?? 3;
  const kept = issues.map((issue, index) => ({ issue, index })).sort((a, b) => rank(a.issue) - rank(b.issue) || a.index - b.index).slice(0, tasks.MAX_ISSUES).map((item) => item.issue);
  return { issues: kept, issuesTruncated: issues.length - kept.length };
}

// Per-severity counts of every reported issue (including ones trimmed beyond the record limit).
function countIssues(issues) {
  const counts = { critical: 0, important: 0, minor: 0 };
  for (const issue of Array.isArray(issues) ? issues : []) if (issue && Object.hasOwn(counts, issue.severity)) counts[issue.severity]++;
  return counts;
}
/**
 * Moves the issues of a just-recorded review into their own file (specs/<specId>/reviews/), so
 * task.json keeps only the counts and the file name and stays far below its 128 KiB cap.
 */
function storeIssues(base, id, spec, event) {
  const move = (record, name) => {
    const { issues, issuesTruncated, ...summary } = record;
    const issuesFile = tasks.writeReviewIssues(base, id, spec.id, name, { issues, ...(issuesTruncated ? { issuesTruncated } : {}) });
    return { ...summary, ...(issuesTruncated ? { issuesTruncated } : {}), issuesFile };
  };
  if (event === "code_review_recorded") {
    const review = spec.reviews.at(-1);
    return { ...spec, reviews: [...spec.reviews.slice(0, -1), move(review, String(review.round))] };
  }
  if (event === "test_review_recorded") return { ...spec, testReview: move(spec.testReview, "tests") };
  return spec;
}

function step(task, spec, event, data, now) {
  const next = { ...spec, jobs: [...spec.jobs] };
  delete next.blockedReason;
  delete next.blockedFrom;
  delete next.interruptedFrom;
  switch (event) {
    case "prepare_started":
      // A blocked spec may be prepared again only if it never got past preparation.
      if (!(["pending", "in_progress"].includes(spec.status) || (spec.status === "blocked" && !spec.testGate && !spec.blockedFrom))) expectOrResume(spec, event, [], "preparing");
      idle(spec, event);
      if (!task.targetBranch) fail(409, "需要 Git 仓库：任务没有锁定目标分支，不能准备子 Spec");
      if (!task.checks) fail(409, "缺少检查命令：请先为任务补充 checks");
      return { ...next, status: "preparing" };
    case "prepared":
      expect(spec, event, ["preparing"]);
      if (task.size === "full" && !data.worktree) fail(400, "完整任务的子 Spec 需要一个 worktree");
      if (task.size === "small" && data.worktree) fail(400, "小任务不建 worktree");
      // A small spec works in the target workspace and remembers the HEAD it started from.
      if (task.size === "small") {
        if (typeof data.baseSha !== "string") fail(400, "小任务的子 Spec 需要记录起始提交 baseSha");
        return { ...next, status: "ready", worktree: null, baseSha: data.baseSha };
      }
      return { ...next, status: "ready", worktree: data.worktree ?? null };
    case "prepare_failed":
      expect(spec, event, ["preparing"]);
      return { ...next, status: "blocked", blockedReason: text(data.reason, "blocked reason", 2000) };
    case "dispatched": {
      const rule = DISPATCH[data.phase];
      if (!rule || PHASE_ROLE[data.phase] !== data.role) fail(400, "Invalid dispatch: role and phase do not match");
      expectOrResume(spec, `${event}(${data.phase})`, rule.from, rule.resumes);
      idle(spec, event);
      if (task.size === "full" && !spec.worktree) fail(400, `子 Spec ${spec.id} 还没有准备好的 worktree，不能派发子 Agent`);
      if (rule.gate === "red" && !spec.testGate) fail(400, `子 Spec ${spec.id} 还没有红灯验证，不能派发测试审查`);
      if (rule.gate === "passed" && !spec.testGate?.reviewPassed) fail(400, `子 Spec ${spec.id} 的测试关卡还没有通过，不能派发 ${data.phase}`);
      if (spec.jobs.some((job) => job.jobId === data.jobId)) fail(400, "Duplicate job ID");
      const job = { role: data.role, phase: data.phase, jobId: data.jobId, status: "running", startedAt: now };
      if (data.phase === "code_review") {
        // A code review reviews the commit the green check passed on (headSha: HEAD of its diff package).
        if (!spec.green) fail(409, `子 Spec ${spec.id} 还没有绿灯验证：先 dev_task_spec_green_check`);
        if (data.headSha !== spec.green.sha) fail(409, `子 Spec ${spec.id} 在绿灯验证之后有新提交，需要重新 dev_task_spec_green_check`);
        job.headSha = data.headSha;
      }
      next.jobs.push(job);
      // New implementation work makes the previous green run stale.
      if (["implement", "fix", "merge_target"].includes(data.phase)) next.green = null;
      return { ...next, status: rule.to, jobs: capJobs(next.jobs) };
    }
    case "job_ended": {
      const status = data.status ?? "completed";
      if (!JOB_END.includes(status)) fail(400, "Invalid job status");
      const index = spec.jobs.findIndex((job) => job.jobId === data.jobId && job.status === "running");
      if (index < 0) fail(400, `子 Spec ${spec.id} 没有运行中的 ${String(data.jobId)}`);
      next.jobs[index] = { ...spec.jobs[index], status, endedAt: now };
      if (spec.blockedReason !== undefined) next.blockedReason = spec.blockedReason;
      if (spec.blockedFrom !== undefined) next.blockedFrom = spec.blockedFrom;
      if (spec.interruptedFrom !== undefined) next.interruptedFrom = spec.interruptedFrom;
      return next;
    }
    case "red_verified":
      expectOrBlocked(spec, event, ["writing_tests"]);
      // Red means the new tests fail before the implementation exists.
      if (!Number.isSafeInteger(data.redExit) || data.redExit === 0) fail(400, "红灯验证需要非零退出码");
      idle(spec, event);
      return { ...next, status: "test_review", testGate: { redSha: data.redSha, redExit: data.redExit, redLog: data.redLog, redAt: now, reviewPassed: false } };
    case "red_failed":
      expectOrBlocked(spec, event, ["writing_tests"]);
      idle(spec, event);
      return { ...next, status: "writing_tests", testGate: null };
    case "check_blocked": {
      // A check in the user's checkout during which tracked files changed cannot gate anything:
      // the spec stops until the user has looked; the same check may then run again.
      const from = expectOrBlocked(spec, event, CHECK_STATUSES);
      idle(spec, event);
      return { ...next, status: "blocked", blockedFrom: from, blockedReason: text(data.reason, "blocked reason", 2000) };
    }
    case "green_verified": {
      // Green: the test command passed (exit 0) on the commit the latest implement/fix/merge_target work left.
      const from = expectOrBlocked(spec, event, ["implementing", "fixing"]);
      idle(spec, event);
      const work = spec.jobs.filter((job) => ["implement", "fix", "merge_target"].includes(job.phase)).at(-1);
      if (!work || work.status !== "completed") fail(409, `子 Spec ${spec.id} 还没有完成的实施或修复：绿灯验证要在实施或修复结束之后`);
      if (data.exit !== 0) fail(400, "绿灯验证需要退出码 0");
      return { ...next, status: from, green: { sha: data.greenSha, log: data.greenLog, at: now } };
    }
    case "test_review_recorded": {
      expect(spec, event, ["test_review"]);
      idle(spec, event);
      if (!spec.testGate || typeof data.passed !== "boolean") illegal(spec, event);
      // Only a test reviewer that ran after this red run may decide the gate.
      const reviewed = spec.jobs.some((job) => job.phase === "test_review" && job.status === "completed" && job.startedAt > spec.testGate.redAt);
      if (!reviewed) fail(409, `子 Spec ${spec.id} 还没有在红灯验证之后完成的测试审查`);
      // The latest test review's issues stay on the spec, so the next tests dispatch can carry them.
      next.testReview = { passed: data.passed, ...trimIssues(data.issues), counts: countIssues(data.issues), at: now };
      // Rejected tests are rewritten and need a new red run.
      return data.passed ? { ...next, status: "implementing", testGate: { ...spec.testGate, reviewPassed: true } } : { ...next, status: "writing_tests", testGate: null };
    }
    case "code_review_recorded": {
      expect(spec, event, ["reviewing"]);
      idle(spec, event);
      // The review must come from a completed code_review job started after the latest implement/fix job ended.
      const work = spec.jobs.filter((job) => ["implement", "fix", "merge_target"].includes(job.phase)).at(-1);
      const reviewer = spec.jobs.find((job) => job.jobId === data.jobId);
      if (!work || !reviewer || reviewer.phase !== "code_review" || reviewer.status !== "completed" || reviewer.startedAt <= (work.endedAt ?? work.startedAt)) {
        fail(409, `子 Spec ${spec.id} 的代码审查需要来自最近一次实施或修复之后完成的 code_review 任务`);
      }
      const round = (spec.reviews.at(-1)?.round ?? 0) + 1;
      // reviewedSha: the commit the reviewer's diff package ended at (recorded at its dispatch).
      const review = { round, jobId: data.jobId, ...(reviewer.headSha ? { reviewedSha: reviewer.headSha } : {}), specAxis: data.specAxis, standardsAxis: data.standardsAxis,
        ...trimIssues(data.issues), counts: countIssues(data.issues), at: now };
      next.reviews = [...spec.reviews, review].slice(-tasks.MAX_REVIEWS);
      if (data.specAxis === "pass" && data.standardsAxis === "pass") return { ...next, status: spec.door === "one-way" ? "awaiting_approval" : "ready_to_merge" };
      if (spec.fixRounds >= tasks.MAX_FIX_ROUNDS) return { ...next, status: "review_failed" };
      return { ...next, status: "fixing", fixRounds: spec.fixRounds + 1 };
    }
    case "merge_started": {
      // An interrupted merge restarts only through the same gate evaluation (a clean target included).
      expectOrResume(spec, event, ["ready_to_merge"], "merging");
      idle(spec, event);
      const missing = canMerge(task, spec.id, data);
      if (missing.length) fail(409, `不能合并子 Spec ${spec.id}：${missing.join("；")}`);
      return { ...next, status: "merging" };
    }
    case "merged":
      expect(spec, event, ["merging"]);
      return { ...next, status: "merged", merge: { commitSha: data.commitSha, hiddenRef: data.hiddenRef, mergedAt: now, ...(data.note === undefined ? {} : { note: data.note }) } };
    case "merge_conflict":
      expect(spec, event, ["merging"]);
      return { ...next, status: "conflict", blockedReason: data.reason === undefined ? "合并时发生冲突" : text(data.reason, "conflict reason", 2000) };
    case "merge_failed":
      expect(spec, event, ["merging"]);
      return { ...next, status: "blocked", blockedReason: text(data.reason, "merge failure", 2000) };
    case "interrupted":
      // A cancelled spec's lost job: the job is interrupted, the spec stays cancelled.
      if (spec.status === "cancelled") {
        if (!running(spec).length) illegal(spec, event);
        next.jobs = spec.jobs.map((job) => job.status === "running" && (data.jobId === undefined || job.jobId === data.jobId) ? { ...job, status: "interrupted", endedAt: now } : job);
        return next;
      }
      expect(spec, event, ACTIVE);
      next.jobs = spec.jobs.map((job) => job.status === "running" && (data.jobId === undefined || job.jobId === data.jobId) ? { ...job, status: "interrupted", endedAt: now } : job);
      return { ...next, status: "interrupted", interruptedFrom: resumeMarker(spec) };
    default:
      return fail(400, `Unknown pipeline event ${String(event)}`);
  }
}

// A timestamp strictly later than every time already recorded on the spec, so "started after the
// red run / the last implementation" comparisons hold even within one millisecond.
function after(spec) {
  const times = [spec.testGate?.redAt, spec.green?.at, ...spec.jobs.flatMap((job) => [job.startedAt, job.endedAt]), ...spec.reviews.map((review) => review.at)]
    .filter(Boolean).map((value) => Date.parse(value));
  return new Date(Math.max(Date.now(), ...times.map((time) => time + 1))).toISOString();
}
function changeSpec(base, id, version, specId, event, change) {
  return tasks.mutateV2(base, id, version, (current) => {
    guard(current, event);
    const index = tasks.specIndex(current, specId);
    const now = after(current.specs[index]);
    const { spec, decision } = change(current, current.specs[index], now);
    const specs = current.specs.map((item, at) => at === index ? spec : item);
    return { ...current, specs, status: tasks.taskStatus(current.status, specs), decisions: decision ? tasks.addDecision(current.decisions, decision) : current.decisions };
  });
}

/** Server-side pipeline step. `approved`/`rejected` belong to the user (approveSpec/rejectSpec). */
function transition(base, id, version, specId, event, data) {
  if (!EVENTS.includes(event)) fail(400, `Unknown pipeline event ${String(event)}`);
  if (event === "approved" || event === "rejected") fail(403, "只有用户可以通过或驳回子 Spec");
  const input = object(data);
  return changeSpec(base, id, version, specId, event, (task, spec, now) => ({ spec: storeIssues(base, task.id, step(task, spec, event, input, now), event) }));
}

/** Throws (like transition) when `event` is not legal for the spec now; writes nothing. */
function checkTransition(task, specId, event, data) {
  if (!EVENTS.includes(event) || event === "approved" || event === "rejected") fail(400, `Unknown pipeline event ${String(event)}`);
  const spec = task.specs[tasks.specIndex(task, specId)];
  guard(task, event);
  step(task, spec, event, object(data), after(spec));
}

// Retries a server-side write against the latest version (the caller does not hold one).
function latest(base, id, write) {
  for (let attempt = 0; ; attempt++) {
    const current = tasks.load(base, id);
    try { return write(current); }
    catch (error) { if (error.status !== 409 || attempt >= 2 || tasks.load(base, id).version === current.version) throw error; }
  }
}

/**
 * Marks specs whose running jobs are no longer alive as interrupted. `activeJobIds` are the jobs
 * the runtime still runs. `activeOperations` (spec IDs with a prepare/merge in flight in this
 * process) is optional: when given, a spec left in preparing/merging without one is interrupted too.
 */
function markInterrupted(base, id, activeJobIds, activeOperations) {
  const active = new Set(activeJobIds || []);
  const operations = Array.isArray(activeOperations) ? new Set(activeOperations) : null;
  const orphan = (spec) => spec.jobs.some((job) => job.status === "running" && !active.has(job.jobId));
  // A cancelled spec keeps its status; only its lost jobs are marked.
  const lost = (spec) => (spec.status === "cancelled" && orphan(spec)) || (ACTIVE.includes(spec.status) && (orphan(spec)
    || (operations !== null && ["preparing", "merging"].includes(spec.status) && !running(spec).length && !operations.has(spec.id))));
  return latest(base, id, (current) => {
    if (current.schemaVersion !== 2 || current.status === "completed" || !current.specs.some(lost)) return current;
    return tasks.mutateV2(base, id, current.version, (task) => {
      const specs = task.specs.map((spec) => lost(spec) ? step(task, spec, "interrupted", {}, after(spec)) : spec);
      return { ...task, specs, status: tasks.taskStatus(task.status, specs) };
    });
  });
}

/** Appends one check run (`{kind, file, exit, restored?, modified?}`) to a spec's bounded checksLog. Server-side only. */
function recordCheck(base, id, specId, entry) {
  const record = object(entry);
  if (typeof record.kind !== "string" || !record.kind.trim()) fail(400, "Invalid check kind");
  return latest(base, id, (current) => tasks.mutateV2(base, id, current.version, (task) => {
    const index = tasks.specIndex(task, specId);
    const spec = task.specs[index];
    // restored/modified: tracked files the check changed (at most 10 paths are kept).
    const paths = (key) => Array.isArray(record[key]) && record[key].length ? { [key]: record[key].slice(0, tasks.MAX_CHECK_PATHS) } : {};
    const checksLog = [...spec.checksLog, { kind: record.kind, file: record.file, exit: record.exit ?? null, ...paths("restored"), ...paths("modified"), at: new Date().toISOString() }].slice(-tasks.KEEP_CHECKS);
    return { ...task, specs: task.specs.map((item, at) => at === index ? { ...spec, checksLog } : item) };
  }));
}

// The user's decisions: web PATCH only, never exposed to the CLI or the Pi extension.
function approveSpec(base, id, version, specId) {
  return changeSpec(base, id, version, specId, "approved", (task, spec, now) => {
    expect(spec, "approved", ["awaiting_approval"]);
    const next = { ...spec, status: "ready_to_merge" };
    delete next.blockedReason;
    // The approval is bound to the reviewed commit: a later commit needs a new review and approval.
    const reviewed = spec.reviews.at(-1)?.reviewedSha;
    return { spec: next, decision: { at: now, kind: "approve", specId: spec.id, ...(reviewed ? { sha: reviewed } : {}), detail: "用户通过单向门子 Spec", by: "user" } };
  });
}
function rejectSpec(base, id, version, specId, reason) {
  const detail = text(reason, "rejection reason", 2000);
  return changeSpec(base, id, version, specId, "rejected", (task, spec, now) => {
    expect(spec, "rejected", ["awaiting_approval", "ready_to_merge", "review_failed", "conflict"]);
    const next = { ...spec, status: "rejected" };
    delete next.blockedReason;
    return { spec: next, decision: { at: now, kind: "reject", specId: spec.id, detail, by: "user" } };
  });
}

module.exports = { EVENTS, ACTIVE, NEW_WORK, SETTLING, transition, checkTransition, markInterrupted, recordCheck, canMerge, approveSpec, rejectSpec, deriveStage: tasks.deriveStage };
