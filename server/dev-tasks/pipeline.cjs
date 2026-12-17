"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

// Spec pipeline state machine (phase 2): server-owned spec records, merge gates and the
// user's approve/reject decisions. Copied with the core to <project>/dev-tasks/tool/.
// Both sizes end in `merged`: a full-size spec when its squash lands on the target branch, a
// small spec when its own commits are squashed in the target worktree.
const { fail, text } = require("./fsutil.cjs");
const tasks = require("./tasks.cjs");

const EVENTS = ["prepare_started", "prepared", "prepare_failed", "dispatched", "job_ended", "red_verified", "red_failed", "green_verified", "check_blocked", "test_review_recorded", "code_review_recorded", "review_unusable", "approved", "rejected", "merge_started", "merged", "merge_conflict", "merge_failed", "interrupted"];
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
// The docs sub-spec (kind "docs", phase 4) has no tests: it is implemented straight from `ready`, and
// no phase waits for a test gate. Its code review still binds the reviewed commit (headSha).
const DOCS_DISPATCH = {
  implement: { from: ["ready", "implementing"], to: "implementing", resumes: "implementing" },
  code_review: { from: ["implementing", "fixing", "reviewing"], to: "reviewing", resumes: "reviewing" },
  fix: DISPATCH.fix,
  merge_target: DISPATCH.merge_target,
};
// Test-gate events a docs spec never takes.
const TEST_EVENTS = ["red_verified", "red_failed", "green_verified", "test_review_recorded", "check_blocked"];
const isDocs = (spec) => spec.kind === "docs";
/**
 * Docs write guard: the changed paths (repository-relative, from the caller's `git diff --name-only`
 * between the merge base with the target branch and the reviewed commit) a docs spec has outside its
 * listed files; null when the caller passed no valid list.
 */
function docsOutside(spec, changed) {
  if (!Array.isArray(changed) || changed.length > 10000 || changed.some((file) => typeof file !== "string")) return null;
  const allowed = new Set((spec.files || []).map((file) => file.path));
  return changed.filter((file) => !allowed.has(file));
}
const NO_DOCS_CHANGE = "文档子 Spec 没有任何改动";
const outsideText = (spec, outside) => `文档子 Spec ${spec.id} 改动了未列出的路径：${outside.slice(0, 20).join("、")}${outside.length > 20 ? ` 等 ${outside.length} 个` : ""}（只能改 ${(spec.files || []).map((file) => file.path).join("、") || "列出的文档"}）`;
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
const WORK = ["implement", "fix", "merge_target"];
const REVIEW_TEXT = { test_review: "测试", code_review: "代码" };
/**
 * The latest review job of `phase` (test_review / code_review) whose verdict is still owed: completed,
 * not marked unusable and not yet recorded. Code reviews count after the latest implementation work;
 * test reviews after the red run that started the current test review (recording moves the spec on).
 */
function unrecordedReview(spec, phase) {
  const job = spec.jobs.filter((item) => item.phase === phase).at(-1);
  if (!job || job.status !== "completed" || job.unusable) return null;
  if (phase === "test_review") return spec.status === "test_review" && spec.testGate && job.startedAt > spec.testGate.redAt ? job : null;
  const work = spec.jobs.filter((item) => WORK.includes(item.phase)).at(-1);
  if (work && job.startedAt <= (work.endedAt ?? work.startedAt)) return null;
  return spec.reviews.some((review) => review.jobId === job.jobId) ? null : job;
}
const reviewKind = (phase) => phase === "test_review" ? "tests" : "code";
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
  // A docs spec has no test gate; every other gate below applies to it too.
  if (isDocs(spec)) {
    // No tests; instead the merged change may only touch the listed documentation paths.
    const outside = docsOutside(spec, target?.changedFiles);
    if (outside === null) missing.push(`文档子 Spec ${spec.id} 需要核对改动的文件列表`);
    else if (!target.changedFiles.length) missing.push(NO_DOCS_CHANGE);
    else if (outside.length) missing.push(outsideText(spec, outside));
  } else if (!gate || !gate.redSha) missing.push("测试关卡未通过：没有红灯验证（测试需要在实现前先失败）");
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
/** A "pass" never stands next to a critical issue: the issue list wins over the verdict word. */
const hasCritical = (issues) => countIssues(issues).critical > 0;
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
  delete next.blockedBy;
  delete next.interruptedFrom;
  if (isDocs(spec) && TEST_EVENTS.includes(event)) fail(400, `子 Spec ${spec.id} 是文档子 Spec，没有测试关卡：不能执行 ${event}`);
  // The docs spec writes about the merged code: it starts only once every dependency is merged.
  if (isDocs(spec) && (event === "prepare_started" || event === "dispatched")) {
    const waiting = spec.dependsOn.filter((dep) => !depDone(task, task.specs.find((item) => item.id === dep)));
    if (waiting.length) fail(409, `文档子 Spec ${spec.id} 要等依赖全部合并后才能开始（尚未合并：${waiting.join("、")}）`);
  }
  switch (event) {
    case "prepare_started":
      // A blocked spec may be prepared again only if it never got past preparation (docs: no job yet).
      if (!(["pending", "in_progress"].includes(spec.status) || (spec.status === "blocked" && !spec.testGate && !spec.blockedFrom && !(isDocs(spec) && spec.jobs.length))))
        expectOrResume(spec, event, [], "preparing");
      idle(spec, event);
      if (!task.targetBranch) fail(409, "需要 Git 仓库：任务没有锁定目标分支，不能准备子 Spec");
      if (!task.checks) fail(409, "缺少检查命令：请先为任务补充 checks");
      return { ...next, status: "preparing" };
    case "prepared":
      expect(spec, event, ["preparing"]);
      const inPlace = task.size === "small" || task.workspace === "main";
      if (!inPlace && !data.worktree) fail(400, "完整任务的子 Spec 需要一个 worktree");
      if (inPlace && data.worktree) fail(400, "小任务和主工作区模式的任务不建 worktree");
      // An in-place spec (a small task, or a task set to the main workspace) works in the target workspace and remembers the HEAD it started from.
      if (inPlace) {
        if (typeof data.baseSha !== "string") fail(400, "小任务的子 Spec 需要记录起始提交 baseSha");
        return { ...next, status: "ready", worktree: null, baseSha: data.baseSha };
      }
      return { ...next, status: "ready", worktree: data.worktree ?? null };
    case "prepare_failed":
      expect(spec, event, ["preparing"]);
      return { ...next, status: "blocked", blockedReason: text(data.reason, "blocked reason", 2000) };
    case "dispatched": {
      const docs = isDocs(spec);
      const rule = docs ? DOCS_DISPATCH[data.phase] : DISPATCH[data.phase];
      if (docs && DISPATCH[data.phase] && !rule) fail(400, `子 Spec ${spec.id} 是文档子 Spec，没有测试阶段：不能派发 ${data.phase}`);
      if (!rule || PHASE_ROLE[data.phase] !== data.role) fail(400, "Invalid dispatch: role and phase do not match");
      if (spec.blockedBy === "unusable_reviews") fail(409, `子 Spec ${spec.id} 因审查输出多次无法使用而受阻，等用户在任务标签中驳回后才能继续`);
      expectOrResume(spec, `${event}(${data.phase})`, rule.from, rule.resumes);
      idle(spec, event);
      if (task.size === "full" && task.workspace !== "main" && !spec.worktree) fail(400, `子 Spec ${spec.id} 还没有准备好的 worktree，不能派发子 Agent`);
      // In place, preparation is what records the starting commit: a spec blocked while preparing has none.
      if ((task.size === "small" || task.workspace === "main") && !spec.baseSha) fail(400, `子 Spec ${spec.id} 还没有完成准备（没有起始提交），不能派发子 Agent`);
      if (!docs && rule.gate === "red" && !spec.testGate) fail(400, `子 Spec ${spec.id} 还没有红灯验证，不能派发测试审查`);
      if (!docs && rule.gate === "passed" && !spec.testGate?.reviewPassed) fail(400, `子 Spec ${spec.id} 的测试关卡还没有通过，不能派发 ${data.phase}`);
      if (spec.jobs.some((job) => job.jobId === data.jobId)) fail(400, "Duplicate job ID");
      // No verdict shopping: a finished review's verdict is recorded before another review of that
      // phase runs (an unusable output, marked by review_unusable, may be reviewed again).
      if (data.phase === "test_review" || data.phase === "code_review") {
        const owed = unrecordedReview(spec, data.phase);
        if (owed) fail(409, `上一次${REVIEW_TEXT[data.phase]}审查的结果还没有记录：请先调用 dev_task_spec_review_record kind=${reviewKind(data.phase)}（审查子 Agent ${owed.jobId}）`);
      } else delete next.unusableReviews;
      const job = { role: data.role, phase: data.phase, jobId: data.jobId, status: "running", startedAt: now };
      if (docs && data.phase === "code_review") {
        // No green check: the review follows finished docs work and names the commit it reviews.
        const work = spec.jobs.filter((item) => ["implement", "fix", "merge_target"].includes(item.phase)).at(-1);
        if (!work || work.status !== "completed") fail(409, `文档子 Spec ${spec.id} 还没有完成的实施或修复：审查要在它结束之后`);
        if (typeof data.headSha !== "string") fail(400, `文档子 Spec ${spec.id} 的代码审查需要记录被审查的提交 headSha`);
        const outside = docsOutside(spec, data.changedFiles);
        if (outside === null) fail(400, `文档子 Spec ${spec.id} 的代码审查需要改动的文件列表 changedFiles`);
        if (!data.changedFiles.length) fail(409, `${NO_DOCS_CHANGE}：实施或修复没有提交任何文档改动`);
        if (outside.length) fail(409, outsideText(spec, outside));
        job.headSha = data.headSha;
      } else if (data.phase === "code_review") {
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
      if (spec.blockedBy !== undefined) next.blockedBy = spec.blockedBy;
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
      // Only the latest test reviewer, run after this red run with a usable output, may decide the gate.
      if (!unrecordedReview(spec, "test_review")) fail(409, `子 Spec ${spec.id} 还没有在红灯验证之后完成、结论可用的测试审查`);
      delete next.unusableReviews;
      // The latest test review's issues stay on the spec, so the next tests dispatch can carry them.
      const testsPassed = data.passed && !hasCritical(data.issues);
      next.testReview = { passed: testsPassed, ...trimIssues(data.issues), counts: countIssues(data.issues), at: now };
      // Rejected tests are rewritten and need a new red run.
      return testsPassed ? { ...next, status: "implementing", testGate: { ...spec.testGate, reviewPassed: true } } : { ...next, status: "writing_tests", testGate: null };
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
      if (reviewer.unusable) fail(409, `审查子 Agent ${reviewer.jobId} 的输出已标记为无法使用，不能记录结论`);
      delete next.unusableReviews;
      const round = (spec.reviews.at(-1)?.round ?? 0) + 1;
      // reviewedSha: the commit the reviewer's diff package ended at (recorded at its dispatch).
      const review = { round, jobId: data.jobId, ...(reviewer.headSha ? { reviewedSha: reviewer.headSha } : {}), specAxis: data.specAxis, standardsAxis: data.standardsAxis,
        ...trimIssues(data.issues), counts: countIssues(data.issues), at: now };
      next.reviews = [...spec.reviews, review].slice(-tasks.MAX_REVIEWS);
      if (data.specAxis === "pass" && data.standardsAxis === "pass" && !hasCritical(data.issues)) return { ...next, status: spec.door === "one-way" ? "awaiting_approval" : "ready_to_merge" };
      if (spec.fixRounds >= tasks.MAX_FIX_ROUNDS) return { ...next, status: "review_failed" };
      return { ...next, status: "fixing", fixRounds: spec.fixRounds + 1 };
    }
    case "review_unusable": {
      // The completed reviewer's output held no usable verdict (unparsable or truncated, decided by the
      // tool that read it): the job records nothing and the review may run again; the MAX_UNUSABLE-th
      // in a row stops the spec for the user.
      idle(spec, event);
      const job = spec.jobs.find((item) => item.jobId === data.jobId);
      if (!job || !REVIEW_TEXT[job.phase]) fail(400, `子 Spec ${spec.id} 没有审查子 Agent ${String(data.jobId)}`);
      if (job.unusable) fail(409, `审查子 Agent ${job.jobId} 的输出已经标记为无法使用`);
      if (unrecordedReview(spec, job.phase) !== job) fail(409, `审查子 Agent ${job.jobId} 不是最近一次完成且尚未记录的${REVIEW_TEXT[job.phase]}审查`);
      next.jobs = spec.jobs.map((item) => item === job ? { ...item, unusable: true } : item);
      const count = (spec.unusableReviews ?? 0) + 1;
      if (count < tasks.MAX_UNUSABLE) return { ...next, unusableReviews: count };
      delete next.unusableReviews;
      const reason = `${REVIEW_TEXT[job.phase]}审查子 Agent 连续 ${count} 次没有给出可解析的结论（输出无法解析或被截断），需要你处理`;
      // A stop for the user: no agent step resumes it; the user's spec-reject does (rejectSpec) or a revision.
      return { ...next, status: "blocked", blockedBy: "unusable_reviews", blockedReason: `${reason}：在任务标签中驳回这个子 Spec（写明理由）后才能继续` };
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
      // The merged spec passed its gates (tests, the two-axis review whose Spec axis checks the
      // acceptance, the user's approval for one-way doors): the server ticks its steps and acceptance.
      next.steps = spec.steps.map((item) => ({ ...item, status: "completed" }));
      next.checklist = spec.checklist.map((item) => ({ ...item, done: true }));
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
  // The final review job (task-level): only the job itself is marked.
  const finalLost = (task) => task.finalReview?.job?.status === "running" && !active.has(task.finalReview.job.jobId);
  return latest(base, id, (current) => {
    if (current.schemaVersion !== 2 || current.status === "completed" || !(current.specs.some(lost) || finalLost(current))) return current;
    return tasks.mutateV2(base, id, current.version, (task) => {
      const specs = task.specs.map((spec) => lost(spec) ? step(task, spec, "interrupted", {}, after(spec)) : spec);
      const finalReview = finalLost(task) ? { ...task.finalReview, job: { ...task.finalReview.job, status: "interrupted", endedAt: new Date().toISOString() } } : task.finalReview;
      return { ...task, specs, status: tasks.taskStatus(task.status, specs), ...(finalReview ? { finalReview } : {}) };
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

// ---- Whole-task final review (phase 4) ----
// Every spec merged (dropped ones are out of the task), nothing running, the task free to start work:
// the main agent may dispatch the final reviewer on the target branch's HEAD (`headSha`).
const FINAL_TEXT = { can_complete: "可完成", cannot_complete: "不可完成", fix_then_complete: "修复后可完成" };
const finalJob = (task) => task.finalReview?.job ?? null;
/** The latest final review job when it completed with its verdict still owed (not recorded, not unusable). */
function owedFinal(task) {
  const job = finalJob(task);
  return job && job.status === "completed" && !job.unusable && !job.superseded && !task.finalReview.rounds.some((item) => item.jobId === job.jobId) ? job : null;
}
/** Throws (409/400) when the final review may not start now; writes nothing. */
function finalReviewCheck(task, data) {
  const input = object(data);
  if (!task || task.schemaVersion !== 2 || !task.targetBranch) fail(409, "只有锁定了目标分支的流水线任务有整体审查");
  if (!task.finalReview) fail(409, "这个任务创建于整体审查之前，不需要整体审查：请用户在任务标签中确认完成");
  guard(task, "dispatched");
  if (task.finalReview.blockedReason || task.status === "blocked") fail(409, `任务已受阻，等你处理：${task.finalReview.blockedReason ?? "整体审查未通过"}`);
  if (task.finalReview.acceptedHead) fail(409, "你已经接受了整体审查结果：不再整体审查");
  const open = task.specs.filter((spec) => spec.status !== "dropped" && spec.status !== "merged");
  if (open.length) fail(409, `还有子 Spec 没有合并：${open.map((spec) => `${spec.id}（${spec.status}）`).join("、")}；全部合并后才能整体审查`);
  const busy = task.specs.flatMap((spec) => running(spec).map((job) => job.jobId));
  if (finalJob(task)?.status === "running") busy.push(finalJob(task).jobId);
  if (busy.length) fail(409, `仍有子 Agent 在运行（${busy.join("、")}），结束后再整体审查`);
  // No verdict shopping: the latest completed review's verdict is recorded first (an unusable output,
  // marked by finalReviewUnusable, may be reviewed again).
  if (owedFinal(task)) fail(409, "上一次整体审查的结果还没有记录：请先调用 dev_task_final_review_record");
  if (typeof input.headSha !== "string" || !/^[a-f0-9]{40,64}$/.test(input.headSha)) fail(400, "整体审查需要目标分支当前的提交 headSha");
  // The reviewer reads the target workspace: it must be the locked branch with nothing uncommitted (as for a merge).
  if (input.targetClean !== true) {
    const dirty = Array.isArray(input.dirty) ? input.dirty.filter((item) => typeof item === "string").slice(0, 20) : [];
    fail(409, `目标工作区有未提交的修改${dirty.length ? `（${dirty.join("、")}）` : "（或有进行中的合并/变基）"}，先提交或暂存后再整体审查`);
  }
  if (input.currentBranch !== task.targetBranch) fail(409, `目标工作区当前分支是 ${typeof input.currentBranch === "string" && input.currentBranch ? input.currentBranch : "未知"}，不是任务锁定的 ${task.targetBranch}`);
  const cycle = tasks.finalCycle(task);
  const last = cycle.at(-1);
  // A fix spec merged after the last round may have landed no commit (an empty merge): it still earns a re-review.
  const fix = task.finalReview.fixSpecId ? task.specs.find((spec) => spec.id === task.finalReview.fixSpecId) : null;
  const fixedSince = Boolean(last && fix && fix.status === "merged" && fix.merge && fix.merge.mergedAt > last.at);
  if (last && last.reviewedHead === input.headSha && !fixedSince) fail(409, `目标分支自第 ${last.round} 轮整体审查（${FINAL_TEXT[last.verdict]}）以来没有新提交，不需要重审`);
  if (last && last.verdict === "fix_then_complete" && !task.finalReview.fixSpecId) fail(409, "上一轮整体审查要求先修复：先 dev_task_add_fix_spec 并让修复子 Spec 走完流水线合并");
}
function changeFinal(base, id, version, change) {
  return tasks.mutateV2(base, id, version, (current) => {
    if (current.schemaVersion !== 2 || !current.finalReview) fail(409, "这个任务没有整体审查记录");
    return change(current);
  });
}
/** Server-side: the final reviewer job `{jobId, headSha}` was spawned (the same checks as finalReviewCheck). */
function finalReviewDispatched(base, id, version, data) {
  const input = object(data);
  return changeFinal(base, id, version, (current) => {
    finalReviewCheck(current, input);
    const job = { role: "finalReviewer", phase: "final_review", jobId: text(input.jobId, "job ID", 200), status: "running", startedAt: new Date().toISOString(), headSha: input.headSha };
    return { ...current, finalReview: { ...current.finalReview, job } };
  });
}
/** Server-side: the final review job ended (also on cancelled/reverted tasks: it only settles the job). */
function finalReviewJobEnded(base, id, version, data) {
  const input = object(data);
  const status = input.status ?? "completed";
  if (!JOB_END.includes(status)) fail(400, "Invalid job status");
  return changeFinal(base, id, version, (current) => {
    const job = finalJob(current);
    if (!job || job.jobId !== input.jobId || job.status !== "running") fail(400, `没有运行中的整体审查 ${String(input.jobId)}`);
    return { ...current, finalReview: { ...current.finalReview, job: { ...job, status, endedAt: new Date().toISOString() } } };
  });
}
/**
 * Server-side: records the verdict the final reviewer job `{jobId}` itself output (`verdict`, `issues`).
 * Issues go to final-review/round-<n>.json; task.json keeps the round summary. cannot_complete, or a
 * second verdict in the cycle that is not can_complete, blocks the task (the user resolves it).
 */
function recordFinalReview(base, id, version, data) {
  const input = object(data);
  if (!tasks.FINAL_VERDICTS.includes(input.verdict)) fail(400, "Invalid final review verdict");
  return changeFinal(base, id, version, (current) => {
    guard(current, "final_review_recorded");
    if (current.finalReview.blockedReason || current.status === "blocked") fail(409, "任务已受阻：不能再记录整体审查");
    if (current.finalReview.acceptedHead) fail(409, "你已经接受了整体审查结果：不再记录整体审查");
    const job = finalJob(current);
    if (!job || job.jobId !== input.jobId) fail(409, "整体审查结论需要来自最近一次派发的整体审查子 Agent");
    if (job.status !== "completed") fail(409, `整体审查子 Agent ${job.jobId} ${job.status === "running" ? "仍在运行" : `没有正常结束（${job.status}）`}，需要重新 dev_task_final_review`);
    if (job.unusable) fail(409, `整体审查子 Agent ${job.jobId} 的输出已标记为无法使用，需要重新 dev_task_final_review`);
    if (job.superseded) fail(409, `整体审查子 Agent ${job.jobId} 审查的是修订之前的需求，结论不再记录：需要重新 dev_task_final_review`);
    if (current.finalReview.rounds.some((item) => item.jobId === job.jobId)) fail(409, `整体审查子 Agent ${job.jobId} 的结论已经记录过`);
    const round = (current.finalReview.rounds.at(-1)?.round ?? 0) + 1;
    const { issues, issuesTruncated } = trimIssues(input.issues);
    const verdict = input.verdict === "can_complete" && hasCritical(input.issues) ? "fix_then_complete" : input.verdict;
    const issuesFile = tasks.writeFinalReviewIssues(base, current.id, round, { issues, ...(issuesTruncated ? { issuesTruncated } : {}) });
    const summary = { round, verdict, reviewedHead: job.headSha, jobId: job.jobId, counts: countIssues(input.issues), issuesFile, ...(issuesTruncated ? { issuesTruncated } : {}), at: new Date().toISOString() };
    const failed = tasks.finalCycle(current).filter((item) => item.verdict !== "can_complete").length;
    const finalReview = { ...current.finalReview, rounds: [...current.finalReview.rounds, summary].slice(-tasks.MAX_FINAL_ROUNDS) };
    let blockedReason = null;
    if (verdict === "cannot_complete") blockedReason = `整体审查结论：不可完成（第 ${round} 轮）`;
    else if (verdict === "fix_then_complete" && failed >= 1) blockedReason = `整体审查第二次仍未通过（第 ${round} 轮：修复后可完成），只允许一轮修复`;
    if (!blockedReason) return { ...current, finalReview };
    return { ...current, status: "blocked", finalReview: { ...finalReview, blockedReason } };
  });
}

/**
 * Server-side: the latest completed final review job `{jobId}` gave no usable verdict (its output was
 * unparsable or truncated, decided by the tool that read it). The job is marked `unusable` so a new
 * review may be dispatched; the MAX_UNUSABLE-th in a cycle blocks the task for the user.
 */
function finalReviewUnusable(base, id, version, data) {
  const input = object(data);
  return changeFinal(base, id, version, (current) => {
    guard(current, "final_review_unusable");
    if (current.finalReview.blockedReason || current.status === "blocked") fail(409, "任务已受阻：不能再标记整体审查");
    const job = finalJob(current);
    if (!job || job.jobId !== input.jobId) fail(409, "只能标记最近一次派发的整体审查子 Agent");
    if (job.unusable) fail(409, `整体审查子 Agent ${job.jobId} 的输出已经标记为无法使用`);
    if (owedFinal(current) !== job) fail(409, `整体审查子 Agent ${job.jobId} 不是已完成且尚未记录的整体审查`);
    const count = (current.finalReview.unusable ?? 0) + 1;
    const finalReview = { ...current.finalReview, job: { ...job, unusable: true }, unusable: count };
    if (count < tasks.MAX_UNUSABLE) return { ...current, finalReview };
    return { ...current, status: "blocked", finalReview: { ...finalReview, blockedReason: `整体审查子 Agent 连续 ${count} 次没有给出可解析的结论（输出无法解析或被截断）` } };
  });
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
/**
 * The user's way out of three unusable review outputs that does not throw the work away: the spec goes back to the
 * review it was blocked in (the tests and their red evidence, or the committed code, stay as they are) with the
 * unusable count cleared. Rejecting also unblocks it but rewrites the tests or fixes the code, which is wrong when the
 * reviewer only failed to hand in a verdict.
 */
function retryReview(base, id, version, specId) {
  return changeSpec(base, id, version, specId, "review_retry", (task, spec, now) => {
    if (!(spec.status === "blocked" && spec.blockedBy === "unusable_reviews")) fail(409, "只有因审查输出多次无法使用而受阻的子 Spec 可以重新审查");
    const last = spec.jobs.findLast((job) => REVIEW_TEXT[job.phase]);
    const test = last?.phase === "test_review";
    // A tests review needs its red evidence, a code review its green check: a spec that lost them goes through the normal rejection instead.
    if (test && !spec.testGate?.redSha) fail(409, "测试关卡的红灯记录已经没有了：请驳回，让测试重写");
    if (!test && !spec.green && !isDocs(spec)) fail(409, "绿灯验证记录已经没有了：请驳回，让实施者重新修复");
    const next = { ...spec, status: test ? "test_review" : "reviewing" };
    delete next.blockedReason; delete next.blockedBy; delete next.unusableReviews;
    return { spec: next, decision: { at: now, kind: "retry-review", specId: spec.id, detail: `用户让${test ? "测试" : "代码"}审查重新进行（上一轮审查子 Agent 没有按约定交结论，测试与代码保持不变）`, by: "user" } };
  });
}
function rejectSpec(base, id, version, specId, reason) {
  const detail = text(reason, "rejection reason", 2000);
  return changeSpec(base, id, version, specId, "rejected", (task, spec, now) => {
    // A spec stopped by unusable review outputs is the user's to reject too: a code review goes on with
    // a fix round (rejected); a test review with the tests written again (writing_tests, test gate cleared).
    const unusable = spec.status === "blocked" && spec.blockedBy === "unusable_reviews";
    if (!unusable) expect(spec, "rejected", ["awaiting_approval", "ready_to_merge", "review_failed", "conflict"]);
    const tests = unusable && !spec.testGate?.reviewPassed && !isDocs(spec);
    const next = tests ? { ...spec, status: "writing_tests", testGate: null } : { ...spec, status: "rejected" };
    delete next.blockedReason;
    delete next.blockedBy;
    return { spec: next, decision: { at: now, kind: "reject", specId: spec.id, detail, by: "user" } };
  });
}

module.exports = { EVENTS, ACTIVE, NEW_WORK, SETTLING, finalReviewCheck, finalReviewDispatched, finalReviewJobEnded, recordFinalReview, finalReviewUnusable, transition, checkTransition, markInterrupted, recordCheck, canMerge, approveSpec, rejectSpec, retryReview, deriveStage: tasks.deriveStage };
