"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

// Task records (task.json + documents): v1 tasks and v2 spec-tracked tasks.
// Copied with the core to <project>/dev-tasks/tool/.
const fs = require("node:fs");
const path = require("node:path");
const { fail, hash, segment, text, safeDirectory, read, atomic, lock } = require("./fsutil.cjs");
const { DEFAULT_BUDGET, normalizeBudget, normalizeRoles } = require("./config.cjs");

const STATUSES = ["planned", "in_progress", "blocked", "review", "completed"];
// v2 tasks may also end without completing: cancelled by the user, or reverted as a whole (phase 3).
// v1 tasks keep STATUSES only.
const CLOSED = ["cancelled", "reverted"];
const TASK_STATUSES = [...STATUSES, ...CLOSED];
// Tasks that take no further control changes (pause, budget, cancel…).
const ENDED = ["completed", ...CLOSED];
const DOCUMENTS = ["requirements", "research", "progress", "summary"];
const MAX_TASKS = 200;
const STALE = "任务已被其他会话修改，请刷新后重试；当前草稿仍保留。";

function taskDirectory(base, id) {
  const folder = path.join(base.directory, segment(id));
  if (!safeDirectory(folder)) fail(404, "Development task not found");
  return folder;
}

// Checklist and step rules shared by v1 tasks and v2 specs.
function normalizeChecklist(value, limit = 100) {
  if (!Array.isArray(value) || value.length > limit) fail(400, `A task supports at most ${limit} acceptance items`);
  const ids = new Set();
  return value.map((item) => {
    if (!item || typeof item !== "object" || typeof item.done !== "boolean") fail(400, "Invalid acceptance item");
    const key = segment(item.id);
    if (ids.has(key)) fail(400, "Duplicate acceptance item ID");
    ids.add(key);
    return { id: key, text: text(item.text, "acceptance item", 500), done: item.done };
  });
}
function normalizeSteps(value) {
  const raw = value === undefined ? [] : value;
  if (!Array.isArray(raw) || raw.length > 100) fail(400, "A task supports at most 100 development steps");
  const ids = new Set();
  return raw.map((item) => {
    if (!item || !["pending", "in_progress", "completed"].includes(item.status)) fail(400, "Invalid development step");
    const key = segment(item.id);
    if (ids.has(key)) fail(400, "Duplicate development step ID");
    ids.add(key);
    return { id: key, text: text(item.text, "development step", 500), status: item.status };
  });
}
// Edited (or new) acceptance text is unticked; a renamed (or new) step returns to pending.
function applyEditRules(current, next, patch) {
  if (Object.hasOwn(patch, "checklist")) {
    const prior = new Map(current.checklist.map((item) => [item.id, item]));
    next.checklist = next.checklist.map((item) => {
      const previous = prior.get(item.id);
      return !previous || previous.text !== item.text ? { ...item, done: false } : item;
    });
  }
  if (Object.hasOwn(patch, "steps")) {
    const prior = new Map(current.steps.map((item) => [item.id, item]));
    next.steps = next.steps.map((item) => prior.get(item.id)?.text === item.text ? item : { ...item, status: "pending" });
  }
  return next;
}
const unfinished = (record) => record.checklist.some((item) => !item.done) || record.steps.some((item) => item.status !== "completed");
function requireFinished(record) {
  if (!record.checklist.length || record.checklist.some((item) => !item.done)) fail(400, "完成任务前，需要通过所有验收项。");
  if (record.steps.some((item) => item.status !== "completed")) fail(400, "完成任务前，需要完成所有开发步骤。");
}
function checkDates(value) {
  if (![value.createdAt, value.updatedAt].every((date) => typeof date === "string" && date.length <= 40 && Number.isFinite(Date.parse(date)))) fail(400, "Invalid task dates");
}

function normalize(value, id) {
  if (!value || typeof value !== "object" || Array.isArray(value) || value.schemaVersion !== 1 || value.id !== id) fail(400, "Unsupported or malformed task.json");
  const title = text(value.title, "task title", 120);
  if (!STATUSES.includes(value.status)) fail(400, "Invalid task status");
  const nextAction = text(value.nextAction, "next action", 2000, true);
  const checklist = normalizeChecklist(value.checklist);
  if (!Array.isArray(value.sessions) || value.sessions.length > 30) fail(400, "Invalid linked sessions");
  const sessions = value.sessions.map((session) => {
    if (!session || !["pi", "codex", "claude"].includes(session.engine)) fail(400, "Invalid session engine");
    const sessionId = text(session.id, "session ID", 200);
    if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) fail(400, "Invalid session ID");
    return { engine: session.engine, id: sessionId };
  });
  checkDates(value);
  const steps = normalizeSteps(value.steps);
  return { ...value, title, nextAction, checklist, steps, sessions };
}

// v2 tasks: created only from a user-confirmed plan; work is tracked per spec.
const DOORS = ["one-way", "two-way"];
// Pipeline statuses are written by pipeline.cjs; in_progress/completed remain for phase-1 tasks.
const SPEC_STATUSES = ["pending", "preparing", "ready", "writing_tests", "test_review", "implementing", "reviewing", "fixing", "ready_to_merge", "awaiting_approval", "merging", "merged", "conflict", "blocked", "interrupted", "review_failed", "rejected", "in_progress", "completed", "dropped", "cancelled"];
// dropped: removed by a confirmed revision (no longer part of the task); cancelled: the task was
// cancelled before this spec merged (its worktree and branch are kept).
// The only statuses an agent may set through updateSpec (the phase-1 flow); the rest belong to the pipeline.
const AGENT_SPEC_STATUSES = ["pending", "in_progress", "completed", "blocked"];
// A spec whose work is finished: phase-1 completion or a phase-2 merge.
const FINISHED_SPEC = ["completed", "merged"];
const TEST_KINDS = ["unit", "api", "browser"];
// Spec kinds (phase 4): code (the default, also for older records); docs, the synthetic documentation
// sub-spec appended at confirmation (no test gates); fix, a final-review fix spec (full gates).
const SPEC_KINDS = ["code", "docs", "fix"];
const FILE_ACTIONS = ["create", "modify"];
// Phase 3 adds the user's task controls; "advance" records an autoAdvance toggle.
// Phase 4: "fix-spec" (the agent added the final review's fix spec), "accept" (the user accepted a blocked final review).
const DECISION_KINDS = ["door", "tests", "ruling", "confirm", "approve", "reject", "pause", "resume", "cancel", "revert", "budget", "revise", "advance", "fix-spec", "accept", "roles", "autonomy", "retry-review"];
const PAUSE_REASONS = ["user", "budget", "revision"];
// Who spent the usage: the main chat or one of the task's sub-agent roles.
const USAGE_ROLES = ["main", "author", "reviewer", "implementer", "codeReviewer", "finalReviewer"];
const MAX_REVERT_COMMITS = 20;
const STAGES = ["implementation", "review", "merge", "docs", "done"];
// finalReviewer/final_review: the whole-task final review job (task.finalReview.job, phase 4).
const JOB_ROLES = ["implementer", "codeReviewer", "finalReviewer"];
const JOB_PHASES = ["tests", "implement", "fix", "merge_target", "test_review", "code_review", "final_review"];
const JOB_STATUSES = ["running", "completed", "failed", "cancelled", "timed_out", "interrupted"];
// Statuses an interrupted spec remembers in interruptedFrom (pipeline.cjs ACTIVE).
// "merge_target" marks a fixing spec whose latest work was a merge_target run (pipeline.cjs resumeMarker).
const INTERRUPTIBLE = ["preparing", "writing_tests", "test_review", "implementing", "reviewing", "fixing", "merge_target", "merging"];
const SEVERITIES = ["critical", "important", "minor"];
// task.json is capped at 128 KiB, so pipeline records stay small: at most 20 issues of 1000 characters per review.
const MAX_JOBS = 50, MAX_REVIEWS = 6, MAX_ISSUES = 20, MAX_FIX_ROUNDS = 5, MAX_CHECKS_LOG = 50, MAX_CHECK_PATHS = 10;
// Records still load with up to MAX_JOBS / MAX_CHECKS_LOG entries; new writes keep only the newest
// KEEP_JOBS jobs and KEEP_CHECKS check runs per spec (older rounds stay in their review summaries).
const KEEP_JOBS = 8, KEEP_CHECKS = 20;
// Unusable review outputs (no parsable verdict) allowed: the last one blocks the spec (per review
// phase, since its latest work) or the task (per final review cycle).
const MAX_UNUSABLE = 3;
const SHA = /^[a-f0-9]{40,64}$/;
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const object = (value, name) => { if (!value || typeof value !== "object" || Array.isArray(value)) fail(400, `Invalid ${name}`); return value; };
const date = (value, name) => { if (typeof value !== "string" || value.length > 40 || !Number.isFinite(Date.parse(value))) fail(400, `Invalid ${name} date`); return value; };
const sha = (value, name) => { if (typeof value !== "string" || !SHA.test(value)) fail(400, `Invalid ${name}`); return value; };
const jobId = (value) => { if (typeof value !== "string" || !JOB_ID.test(value)) fail(400, "Invalid job ID"); return value; };
const bounded = (value, name, max) => { if (value === undefined) return []; if (!Array.isArray(value) || value.length > max) fail(400, `Invalid ${name}`); return value; };

// plan.checks / task.checks: commands the pipeline runs. Returns error messages (validatePlan style).
const CHECK_KEYS = ["install", "baseline", "test", "postMerge", "timeoutSeconds", "linkDependencies"];
function checksErrors(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return ["checks 必须是对象"];
  const errors = [];
  const command = (item, name) => { if (typeof item !== "string" || !item.trim() || item.length > 2000) errors.push(`${name} 需要非空命令，最多 2000 字符`); };
  const commands = (items, name) => {
    if (!Array.isArray(items) || items.length > 10) errors.push(`${name} 需要 0–10 条命令`);
    else items.forEach((item, i) => command(item, `${name}[${i}]`));
  };
  for (const key of Object.keys(value)) if (!CHECK_KEYS.includes(key)) errors.push(`checks.${key} 不是已知的检查项`);
  if (value.install !== undefined) command(value.install, "checks.install");
  commands(value.baseline, "checks.baseline");
  command(value.test, "checks.test");
  commands(value.postMerge, "checks.postMerge");
  if (value.timeoutSeconds !== undefined && (!Number.isSafeInteger(value.timeoutSeconds) || value.timeoutSeconds < 60 || value.timeoutSeconds > 3600)) errors.push("checks.timeoutSeconds 需要 60–3600 的整数");
  if (value.linkDependencies !== undefined && typeof value.linkDependencies !== "boolean") errors.push("checks.linkDependencies 需要 true 或 false");
  return errors;
}
function normalizeChecks(value) {
  const errors = checksErrors(value);
  if (errors.length) fail(400, `Invalid checks: ${errors.join("; ")}`);
  const checks = {};
  if (value.install !== undefined) checks.install = value.install.trim();
  checks.baseline = value.baseline.map((item) => item.trim());
  checks.test = value.test.trim();
  checks.postMerge = value.postMerge.map((item) => item.trim());
  if (value.timeoutSeconds !== undefined) checks.timeoutSeconds = value.timeoutSeconds;
  // false: never link the main checkout's node_modules into spec worktrees (install instead).
  if (value.linkDependencies !== undefined) checks.linkDependencies = value.linkDependencies;
  return checks;
}
function normalizeTestCase(value) {
  object(value, "test case");
  if (!Number.isSafeInteger(value.acceptance) || value.acceptance < 0 || !TEST_KINDS.includes(value.kind)) fail(400, "Invalid test case");
  return { id: segment(value.id), acceptance: value.acceptance, given: text(value.given, "test case", 500), when: text(value.when, "test case", 500), then: text(value.then, "test case", 500), kind: value.kind, file: text(value.file, "test file", 300) };
}
function normalizeSpec(value) {
  object(value, "spec");
  if (!DOORS.includes(value.door) || !["ai", "user"].includes(value.doorSetBy) || !SPEC_STATUSES.includes(value.status)) fail(400, "Invalid spec");
  const kind = value.kind ?? "code";
  if (!SPEC_KINDS.includes(kind)) fail(400, "Invalid spec kind");
  if (!Array.isArray(value.dependsOn) || value.dependsOn.length > 20 || !Array.isArray(value.testCases) || value.testCases.length > 100) fail(400, "Invalid spec");
  const checklist = normalizeChecklist(value.checklist, 50);
  const testCases = value.testCases.map(normalizeTestCase);
  // Each test case covers one confirmed acceptance item (by index), as validatePlan required.
  if (testCases.some((item) => item.acceptance >= checklist.length)) fail(400, "A test case refers to a missing acceptance item");
  const spec = {
    id: segment(value.id), kind, title: text(value.title, "spec title", 120), door: value.door, doorSetBy: value.doorSetBy,
    dependsOn: value.dependsOn.map(segment), status: value.status,
    steps: normalizeSteps(value.steps), checklist, testCases,
    // Pipeline records, written by the server only; phase-1 tasks load with these defaults.
    worktree: normalizeWorktree(value.worktree),
    jobs: bounded(value.jobs, "jobs", MAX_JOBS).map(specJob),
    testGate: normalizeTestGate(value.testGate),
    // The latest passing test run on the implementation (dev_task_spec_green_check); new work clears it.
    green: normalizeGreen(value.green),
    reviews: bounded(value.reviews, "reviews", MAX_REVIEWS).map(normalizeCodeReview),
    fixRounds: value.fixRounds ?? 0,
    merge: normalizeMerge(value.merge),
    checksLog: bounded(value.checksLog, "checks log", MAX_CHECKS_LOG).map(normalizeCheckLog),
  };
  if (!Number.isSafeInteger(spec.fixRounds) || spec.fixRounds < 0 || spec.fixRounds > MAX_FIX_ROUNDS) fail(400, "Invalid fix rounds");
  // Unusable review outputs since the latest work (pipeline.cjs review_unusable); new work clears it.
  if (value.unusableReviews !== undefined) {
    if (!Number.isSafeInteger(value.unusableReviews) || value.unusableReviews < 1 || value.unusableReviews > MAX_UNUSABLE) fail(400, "Invalid unusable review count");
    spec.unusableReviews = value.unusableReviews;
  }
  // The paths a docs spec may change (its plan.docs entries).
  if (value.files !== undefined) spec.files = bounded(value.files, "spec files", 50).map((file) => {
    object(file, "spec file");
    if (!FILE_ACTIONS.includes(file.action)) fail(400, "Invalid spec file action");
    return { path: text(file.path, "spec file path", 300), action: file.action };
  });
  // Files inlined into the sub-agents' briefs (plan spec `context`).
  if (value.context !== undefined) spec.context = bounded(value.context, "spec context", 20).map((item) => {
    object(item, "spec context entry");
    return { path: text(item.path, "context path", 300), reason: text(item.reason, "context reason", 300) };
  });
  if (value.blockedReason !== undefined) spec.blockedReason = text(value.blockedReason, "blocked reason", 2000);
  // A block only the user lifts (spec-reject or a revision): MAX_UNUSABLE unusable review outputs.
  if (value.blockedBy !== undefined) {
    if (value.blockedBy !== "unusable_reviews" || value.status !== "blocked") fail(400, "Invalid blocked cause");
    spec.blockedBy = value.blockedBy;
  }
  // The latest test review (its issues feed the next tests dispatch).
  if (value.testReview !== undefined && value.testReview !== null) spec.testReview = normalizeTestReview(value.testReview);
  // Small specs have no worktree: the target HEAD they started from.
  if (value.baseSha !== undefined && value.baseSha !== null) spec.baseSha = sha(value.baseSha, "base commit");
  // A spec blocked by an untrustworthy check in the user's checkout: the status whose check may run again.
  if (value.blockedFrom !== undefined) {
    if (value.status !== "blocked" || !["writing_tests", "implementing", "fixing"].includes(value.blockedFrom)) fail(400, "Invalid blocked status");
    spec.blockedFrom = value.blockedFrom;
  }
  // The status an interrupted spec was in: only the matching step may resume it.
  if (value.interruptedFrom !== undefined) {
    if (value.status !== "interrupted" || !INTERRUPTIBLE.includes(value.interruptedFrom)) fail(400, "Invalid interrupted status");
    spec.interruptedFrom = value.interruptedFrom;
  }
  return spec;
}
function normalizeWorktree(value) {
  if (value === undefined || value === null) return null;
  object(value, "worktree");
  return { path: absolutePath(value.path, "worktree path"), branch: text(value.branch, "worktree branch", 250), baseSha: sha(value.baseSha, "base commit") };
}
function normalizeJob(value) {
  object(value, "job");
  if (!JOB_ROLES.includes(value.role) || !JOB_PHASES.includes(value.phase) || !JOB_STATUSES.includes(value.status)) fail(400, "Invalid job");
  const job = { role: value.role, phase: value.phase, jobId: jobId(value.jobId), status: value.status, startedAt: date(value.startedAt, "job") };
  if (value.endedAt !== undefined) job.endedAt = date(value.endedAt, "job");
  // Code reviews: the commit their diff package ends at.
  if (value.headSha !== undefined) job.headSha = sha(value.headSha, "reviewed commit");
  // A completed review job whose output held no usable verdict (unparsable or truncated): it records
  // nothing, and a new review of the same phase may be dispatched.
  if (value.unusable !== undefined) {
    if (value.unusable !== true || job.status !== "completed") fail(400, "Invalid unusable job");
    job.unusable = true;
  }
  // A completed final review left unrecorded when a revision started a new cycle: never recorded, never owed.
  if (value.superseded !== undefined) {
    if (value.superseded !== true || job.status !== "completed") fail(400, "Invalid superseded job");
    job.superseded = true;
  }
  return job;
}
// Spec jobs never take the final review's role or phase (those live only on task.finalReview.job).
function specJob(value) {
  const job = normalizeJob(value);
  if (job.role === "finalReviewer" || job.phase === "final_review") fail(400, "Invalid job: the final review job is not a spec job");
  return job;
}
function normalizeTestGate(value) {
  if (value === undefined || value === null) return null;
  object(value, "test gate");
  if (!Number.isSafeInteger(value.redExit) || typeof value.reviewPassed !== "boolean") fail(400, "Invalid test gate");
  return { redSha: sha(value.redSha, "red commit"), redExit: value.redExit, redLog: text(value.redLog, "red log", 1000), redAt: date(value.redAt, "red run"), reviewPassed: value.reviewPassed };
}
function normalizeGreen(value) {
  if (value === undefined || value === null) return null;
  object(value, "green check");
  return { sha: sha(value.sha, "green commit"), log: text(value.log, "green log", 1000), at: date(value.at, "green check") };
}
function normalizeIssue(value) {
  object(value, "review issue");
  if (!SEVERITIES.includes(value.severity)) fail(400, "Invalid review issue");
  const issue = { id: text(value.id, "review issue ID", 90), severity: value.severity, text: text(value.text, "review issue", 1000) };
  if (value.file !== undefined) issue.file = text(value.file, "review issue file", 300);
  if (value.line !== undefined) {
    if (!Number.isSafeInteger(value.line) || value.line < 1) fail(400, "Invalid review issue line");
    issue.line = value.line;
  }
  // Final review issues may name the spec they concern.
  if (value.specId !== undefined) issue.specId = text(value.specId, "review issue spec", 90);
  return issue;
}
// Review issues live in their own files (specs/<specId>/reviews/round-<n>.json, test-review.json);
// task.json keeps per-severity counts and the file name. Records written before that keep their
// issues inline and are read as they are.
const ISSUES_FILE = /^specs\/[a-z0-9][a-z0-9_-]{0,89}\/reviews\/(?:round-[1-9][0-9]{0,5}|test-review)\.json$/;
function normalizeIssueRecord(value, review, name) {
  if (value.issuesFile !== undefined) {
    if (typeof value.issuesFile !== "string" || !ISSUES_FILE.test(value.issuesFile)) fail(400, `Invalid ${name} issues file`);
    const counts = object(value.counts, `${name} counts`);
    for (const key of SEVERITIES) if (!Number.isSafeInteger(counts[key]) || counts[key] < 0) fail(400, `Invalid ${name} counts`);
    review.counts = { critical: counts.critical, important: counts.important, minor: counts.minor };
    review.issuesFile = value.issuesFile;
  } else review.issues = bounded(value.issues, `${name} issues`, MAX_ISSUES).map(normalizeIssue);
  // Issues dropped by the pipeline beyond MAX_ISSUES (least severe first).
  if (value.issuesTruncated !== undefined) {
    if (!Number.isSafeInteger(value.issuesTruncated) || value.issuesTruncated < 1) fail(400, "Invalid truncated issue count");
    review.issuesTruncated = value.issuesTruncated;
  }
  return review;
}
function normalizeCodeReview(value) {
  object(value, "code review");
  if (!Number.isSafeInteger(value.round) || value.round < 1 || !["pass", "fail", "unknown"].includes(value.specAxis) || !["pass", "fail"].includes(value.standardsAxis)) fail(400, "Invalid code review");
  const review = { round: value.round, jobId: jobId(value.jobId) };
  // The commit the reviewer saw (HEAD of its diff package); a merge requires the branch to still end there.
  if (value.reviewedSha !== undefined) review.reviewedSha = sha(value.reviewedSha, "reviewed commit");
  review.specAxis = value.specAxis;
  review.standardsAxis = value.standardsAxis;
  normalizeIssueRecord(value, review, "review");
  review.at = date(value.at, "code review");
  return review;
}
function normalizeTestReview(value) {
  object(value, "test review");
  if (typeof value.passed !== "boolean") fail(400, "Invalid test review");
  const review = normalizeIssueRecord(value, { passed: value.passed }, "test review");
  review.at = date(value.at, "test review");
  return review;
}
function normalizeMerge(value) {
  if (value === undefined || value === null) return null;
  object(value, "merge");
  const hiddenRef = text(value.hiddenRef, "hidden ref", 300);
  if (!hiddenRef.startsWith("refs/dev-tasks/")) fail(400, "Invalid hidden ref");
  const merge = { commitSha: sha(value.commitSha, "merge commit"), hiddenRef, mergedAt: date(value.mergedAt, "merge") };
  // Why a small spec kept its original commits instead of one squashed commit.
  if (value.note !== undefined) merge.note = text(value.note, "merge note", 500);
  return merge;
}
function normalizeCheckLog(value) {
  object(value, "check log");
  // exit is null when the command was stopped (timeout) before it exited.
  if (value.exit !== null && !Number.isSafeInteger(value.exit)) fail(400, "Invalid check exit code");
  const entry = { kind: text(value.kind, "check kind", 40), file: text(value.file, "check log file", 300), exit: value.exit, at: date(value.at, "check log") };
  // Tracked files the check changed: restored by the pipeline, or (in the user's checkout) only reported.
  for (const key of ["restored", "modified"]) {
    if (value[key] !== undefined) entry[key] = bounded(value[key], `check log ${key}`, MAX_CHECK_PATHS).map((item) => text(item, `check log ${key} path`, 300));
  }
  return entry;
}
function branchName(value) {
  const name = text(value, "target branch", 250);
  if (name === "HEAD" || /[\s~^:?*[\\]|\.\.|@\{|^-|^\/|\/$|\.lock$/.test(name)) fail(400, "目标分支无效：需要一个具体分支，不能是分离的 HEAD");
  return name;
}
function relativePath(value) {
  if (value === "") return "";
  const result = text(value, "target relative path", 1000);
  if (path.isAbsolute(result) || result.split(/[\\/]/).some((part) => part === ".." || part === "." || part === "")) fail(400, "Invalid target relative path");
  return result;
}
function absolutePath(value, name) {
  const result = text(value, name, 1000);
  if (!path.isAbsolute(result)) fail(400, `Invalid ${name}`);
  return result;
}

// Task stage, derived from its spec statuses (written on every v2 save; completed ↔ done).
// A dropped spec is out of the task: it never holds the stage back.
const REVIEWED = new Set(["reviewing", "fixing", "ready_to_merge", "awaiting_approval", "merging", "merged", "conflict", "review_failed", "rejected", "completed", "dropped"]);
const settled = (spec) => FINISHED_SPEC.includes(spec.status) || spec.status === "dropped";
function deriveStage(task) {
  if (task.status === "completed") return "done";
  const specs = task.specs || [];
  // A blocked or interrupted spec that already had a code review stays in the review stage.
  const reviewed = (spec) => REVIEWED.has(spec.status) || (["blocked", "interrupted"].includes(spec.status) && Array.isArray(spec.reviews) && spec.reviews.length > 0);
  // Every other spec settled and only docs specs still at work: the docs stage.
  const docsOpen = specs.some((spec) => spec.kind === "docs" && !settled(spec) && spec.status !== "cancelled");
  if (docsOpen && specs.every((spec) => spec.kind === "docs" || settled(spec))) return "docs";
  if (!specs.length || !specs.every(reviewed)) return "implementation";
  if (specs.every(settled)) return "review";
  return specs.some((spec) => spec.status === "awaiting_approval" || spec.status === "merging") ? "merge" : "review";
}
function normalizeV2(value, id) {
  if (!value || typeof value !== "object" || Array.isArray(value) || value.schemaVersion !== 2 || value.id !== id) fail(400, "Unsupported or malformed task.json");
  if (!TASK_STATUSES.includes(value.status) || !STAGES.includes(value.stage) || !["small", "full"].includes(value.size)) fail(400, "Invalid task status");
  const main = object(value.mainSession, "main session");
  const mainId = text(main.id, "session ID", 200);
  if (main.engine !== "pi" || !/^[a-zA-Z0-9_-]+$/.test(mainId)) fail(400, "Invalid main session");
  object(value.roles, "roles");
  if (!Array.isArray(value.specs) || value.specs.length < 1 || value.specs.length > 20) fail(400, "Invalid specs");
  const specs = value.specs.map(normalizeSpec);
  if (new Set(specs.map((item) => item.id)).size !== specs.length) fail(400, "Duplicate spec ID");
  if (!Array.isArray(value.decisions) || value.decisions.length > MAX_DECISIONS) fail(400, "Invalid decisions");
  const decisions = value.decisions.map((item) => {
    object(item, "decision");
    if (!DECISION_KINDS.includes(item.kind) || !["user", "agent"].includes(item.by) || typeof item.at !== "string" || !Number.isFinite(Date.parse(item.at))) fail(400, "Invalid decision");
    const decision = { at: item.at, kind: item.kind };
    if (item.specId !== undefined) decision.specId = segment(item.specId);
    // An approval names the reviewed commit it approves.
    if (item.sha !== undefined) decision.sha = sha(item.sha, "approved commit");
    return { ...decision, detail: text(item.detail, "decision", 2000, true), by: item.by };
  });
  checkDates(value);
  const task = {
    schemaVersion: 2, id, title: text(value.title, "task title", 120), status: value.status, stage: value.stage,
    mainSession: { engine: "pi", id: mainId }, size: value.size, roles: value.roles, specs, decisions,
  };
  // Locked at confirmation since phase 2; phase-1 tasks have none of these.
  if (value.targetBranch !== undefined) task.targetBranch = branchName(value.targetBranch);
  // "main": the specs run one after another in the user's own workspace (no worktrees), like a small task does.
  if (value.workspace !== undefined) {
    if (value.workspace !== "main" || task.targetBranch === undefined) fail(400, "Invalid workspace: only main, and only for a task locked to a branch");
    task.workspace = "main";
  }
  if (value.targetPath !== undefined) task.targetPath = absolutePath(value.targetPath, "target path");
  // targetPath relative to its repository's top level ("" at the top): the same folder inside spec worktrees.
  if (value.targetRelative !== undefined) task.targetRelative = relativePath(value.targetRelative);
  if (value.checks !== undefined) task.checks = normalizeChecks(value.checks);
  // Task control (phase 3); tasks written before it load with these defaults.
  if (value.autoAdvance !== undefined && typeof value.autoAdvance !== "boolean") fail(400, "Invalid autoAdvance");
  task.autoAdvance = value.autoAdvance ?? true;
  task.paused = normalizePaused(value.paused);
  task.budget = value.budget === undefined ? { ...DEFAULT_BUDGET } : normalizeBudget(value.budget);
  task.usage = normalizeUsage(value.usage);
  task.revert = normalizeRevert(value.revert);
  // The user pre-authorized the agents to finish without them ("hands-off"); set at confirmation or from the task tab.
  if (value.autonomy === "hands-off") task.autonomy = "hands-off";
  // Hidden from the default list by the user (finished tasks only); the record is otherwise untouched.
  if (value.archivedAt !== undefined && value.archivedAt !== null) task.archivedAt = date(value.archivedAt, "archive");
  // The whole-task final review (phase 4): pipeline tasks confirmed since then carry it (and its gate).
  if (value.finalReview !== undefined && value.finalReview !== null) task.finalReview = normalizeFinalReview(value.finalReview);
  return { ...task, createdAt: value.createdAt, updatedAt: value.updatedAt };
}
// ---- Whole-task final review (phase 4) ----
const FINAL_VERDICTS = ["can_complete", "cannot_complete", "fix_then_complete"];
// Rounds kept in task.json (older summaries drop out; their issue files stay).
const MAX_FINAL_ROUNDS = 10;
const FINAL_ISSUES_FILE = /^final-review\/round-[1-9][0-9]{0,5}\.json$/;
/**
 * `{cycleStart, rounds, job, fixSpecId?, blockedReason?}`. A cycle is the run of rounds since the task
 * was confirmed or last revised (rounds numbered from cycleStart); each cycle allows one fix spec and
 * blocks at its second verdict that is not can_complete. `job`: the latest final-review job.
 */
function normalizeFinalReview(value) {
  object(value, "final review");
  const cycleStart = value.cycleStart ?? 1;
  if (!Number.isSafeInteger(cycleStart) || cycleStart < 1) fail(400, "Invalid final review cycle");
  const rounds = bounded(value.rounds, "final review rounds", MAX_FINAL_ROUNDS).map((item) => {
    object(item, "final review round");
    if (!Number.isSafeInteger(item.round) || item.round < 1 || !FINAL_VERDICTS.includes(item.verdict)) fail(400, "Invalid final review round");
    const round = { round: item.round, verdict: item.verdict, reviewedHead: sha(item.reviewedHead, "reviewed head"), jobId: jobId(item.jobId) };
    if (typeof item.issuesFile !== "string" || !FINAL_ISSUES_FILE.test(item.issuesFile)) fail(400, "Invalid final review issues file");
    const counts = object(item.counts, "final review counts");
    for (const key of SEVERITIES) if (!Number.isSafeInteger(counts[key]) || counts[key] < 0) fail(400, "Invalid final review counts");
    round.counts = { critical: counts.critical, important: counts.important, minor: counts.minor };
    round.issuesFile = item.issuesFile;
    if (item.issuesTruncated !== undefined) {
      if (!Number.isSafeInteger(item.issuesTruncated) || item.issuesTruncated < 1) fail(400, "Invalid truncated issue count");
      round.issuesTruncated = item.issuesTruncated;
    }
    round.at = date(item.at, "final review");
    return round;
  });
  if (rounds.some((item, i) => i && item.round <= rounds[i - 1].round)) fail(400, "Invalid final review rounds");
  let job = null;
  if (value.job !== undefined && value.job !== null) {
    job = normalizeJob(value.job);
    if (job.role !== "finalReviewer" || job.phase !== "final_review" || !job.headSha) fail(400, "Invalid final review job");
  }
  const record = { cycleStart, rounds, job };
  // Unusable final review outputs in this cycle (a revision's new cycle starts again from none).
  if (value.unusable !== undefined) {
    if (!Number.isSafeInteger(value.unusable) || value.unusable < 1 || value.unusable > MAX_UNUSABLE) fail(400, "Invalid unusable final review count");
    record.unusable = value.unusable;
  }
  if (value.fixSpecId !== undefined) record.fixSpecId = segment(value.fixSpecId);
  if (value.blockedReason !== undefined) record.blockedReason = text(value.blockedReason, "blocked reason", 2000);
  // The user accepted a blocked final review (accept-final-review) at this target HEAD.
  if (value.acceptedHead !== undefined) {
    if (value.acceptedBy !== "user" || record.blockedReason) fail(400, "Invalid final review acceptance");
    record.acceptedBy = "user";
    record.acceptedHead = sha(value.acceptedHead, "accepted head");
  } else if (value.acceptedBy !== undefined) fail(400, "Invalid final review acceptance");
  return record;
}
/** The rounds of the current final review cycle. */
const finalCycle = (task) => task.finalReview ? task.finalReview.rounds.filter((item) => item.round >= task.finalReview.cycleStart) : [];
/**
 * Why the user may not complete a task with a final review record now (empty when they may):
 * the latest round of the current cycle passed (can_complete) on `targetHead`, the target branch's
 * current HEAD read by the caller. Tasks without the record have no such gate.
 */
function finalReviewGate(task, targetHead) {
  if (!task.finalReview) return [];
  // The block is the record's, whatever task.status says: only a revision's new cycle or the user's acceptance lifts it.
  if (task.finalReview.blockedReason) return [`整体审查未通过，任务受阻：${task.finalReview.blockedReason}（修订需求，或由你接受整体审查结果）`];
  if (task.finalReview.job?.status === "running") return ["整体审查正在进行，等它结束"];
  if (task.finalReview.acceptedHead) {
    if (typeof targetHead !== "string" || !SHA.test(targetHead)) return ["无法读取目标分支当前的提交，不能核对你接受的整体审查"];
    return targetHead === task.finalReview.acceptedHead ? [] : ["你接受整体审查结果之后目标分支有新提交，需要重新接受"];
  }
  const latest = finalCycle(task).at(-1);
  if (!latest) return ["还没有整体审查：主 Agent 需要先 dev_task_final_review 并记录结论"];
  if (latest.verdict !== "can_complete") return [`最近一次整体审查（第 ${latest.round} 轮）结论不是可完成`];
  if (typeof targetHead !== "string" || !SHA.test(targetHead)) return ["无法读取目标分支当前的提交，不能核对整体审查"];
  if (targetHead !== latest.reviewedHead) return ["整体审查之后目标分支有新提交，需要重新整体审查"];
  return [];
}
function normalizePaused(value) {
  if (value === undefined || value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value) || !PAUSE_REASONS.includes(value.reason)) fail(400, "Invalid paused state");
  const paused = { reason: value.reason };
  // A revision pause names the revision draft.
  if (value.draftId !== undefined) {
    if (value.reason !== "revision") fail(400, "Invalid paused state: only a revision names a draft");
    paused.draftId = segment(value.draftId);
  }
  // A revision pause remembers the pause it replaced (the user's or the budget's), restored when it ends.
  if (value.prior !== undefined) {
    if (value.reason !== "revision") fail(400, "Invalid paused state: only a revision remembers a prior pause");
    if (value.prior === null) paused.prior = null;
    else {
      object(value.prior, "prior pause");
      if (!["user", "budget"].includes(value.prior.reason)) fail(400, "Invalid prior pause");
      paused.prior = { reason: value.prior.reason, at: date(value.prior.at, "prior pause") };
    }
  }
  paused.at = date(value.at, "pause");
  return paused;
}
/**
 * The pause left when a revision pause ends (abandoned or confirmed): the pause it replaced, except
 * a budget pause whose budget is no longer used up; a used-up budget pauses an otherwise free task.
 */
function restorePause(task, at) {
  const prior = task.paused?.reason === "revision" ? task.paused.prior ?? null : null;
  const exceeded = budgetReasons(task).length > 0;
  if (prior?.reason === "user") return prior;
  if (prior?.reason === "budget" && exceeded) return prior;
  return exceeded ? { reason: "budget", at } : null;
}
const count = (value, name) => { if (!Number.isSafeInteger(value) || value < 0) fail(400, `Invalid ${name}`); return value; };
const amount = (value, name) => { if (typeof value !== "number" || !Number.isFinite(value) || value < 0) fail(400, `Invalid ${name}`); return value; };
// Costs are sums of provider-reported floats: keep them to nine decimals.
const money = (value) => Math.round(value * 1e9) / 1e9;
function normalizeUsage(value) {
  if (value === undefined || value === null) value = {};
  object(value, "usage");
  const byRole = value.byRole === undefined ? {} : object(value.byRole, "usage roles");
  if (Object.keys(byRole).some((key) => !USAGE_ROLES.includes(key))) fail(400, "Invalid usage role");
  const usage = {
    calls: count(value.calls ?? 0, "usage calls"), cost: amount(value.cost ?? 0, "usage cost"),
    byRole: Object.fromEntries(USAGE_ROLES.map((role) => {
      const item = byRole[role] === undefined ? {} : object(byRole[role], "usage role");
      return [role, { calls: count(item.calls ?? 0, "usage calls"), cost: amount(item.cost ?? 0, "usage cost") }];
    })),
  };
  if (value.updatedAt !== undefined) usage.updatedAt = date(value.updatedAt, "usage");
  return usage;
}
// Usage lives in <task>/usage.json, outside task.json, so counting model calls never changes the
// task version (agents and the user keep their versions). Records written before that keep usage
// inline: it is read as a fallback and moved to usage.json on the next task.json save.
const usageFile = (base, id) => path.join(taskDirectory(base, id), "usage.json");
// Fail-soft: an unreadable or invalid usage.json reads as absent (the inline fallback, else zero
// usage) with `warning`, so it never makes the task unloadable; the next addUsage rewrites it.
const USAGE_WARNING = "用量记录 usage.json 无法读取，已按 0 计算；下次记录用量时会重写";
function readUsageState(base, id) {
  try {
    const content = read(usageFile(base, id), true);
    if (content === null) return { usage: null };
    return { usage: normalizeUsage(JSON.parse(content)) };
  } catch {
    return { usage: null, warning: USAGE_WARNING };
  }
}
const readUsage = (base, id) => readUsageState(base, id).usage;
function writeUsage(base, id, usage) {
  // An unreadable usage.json is about to be replaced by counts that restart from the inline fallback or zero:
  // keep its bytes beside it, so the recorded numbers can still be recovered by hand.
  try {
    const file = usageFile(base, id);
    const old = read(file, true);
    if (old !== null) { try { normalizeUsage(JSON.parse(old)); } catch { atomic(`${file}.corrupt`, old); } }
  } catch { /* A backup that cannot be made never blocks recording. */ }
  const record = { calls: usage.calls, cost: usage.cost, byRole: usage.byRole, updatedAt: new Date().toISOString() };
  atomic(usageFile(base, id), JSON.stringify(record, null, 2) + "\n");
  return record;
}
const usedAny = (usage) => Boolean(usage) && (usage.calls > 0 || usage.cost > 0);
// Decisions are capped at 500: at the cap, the oldest control decisions (pause/resume/budget/advance)
// make room first, so repeated controls can never make the task unwritable. Without any, the oldest
// decision other than a confirmation makes room (cancel/revert/pause never fail on a full record).
const CONTROL_KINDS = ["pause", "resume", "budget", "advance", "roles"];
const MAX_DECISIONS = 500;
function addDecision(decisions, decision) {
  const next = [...decisions];
  while (next.length >= MAX_DECISIONS) {
    let index = next.findIndex((item) => CONTROL_KINDS.includes(item.kind));
    if (index < 0) index = next.findIndex((item) => item.kind !== "confirm");
    if (index < 0) break;
    next.splice(index, 1);
  }
  return [...next, decision];
}
function normalizeRevertCommit(value) {
  object(value, "reverted commit");
  const commit = { specId: segment(value.specId), sha: sha(value.sha, "reverted commit") };
  // Missing: the revert of this commit failed or was not attempted.
  if (value.revertSha !== undefined) commit.revertSha = sha(value.revertSha, "revert commit");
  // The merge landed no commit of the spec (an empty merge): nothing to revert, counted as reverted.
  if (value.empty !== undefined) {
    if (value.empty !== true || commit.revertSha) fail(400, "Invalid reverted commit");
    commit.empty = true;
  }
  return commit;
}
function normalizeRevert(value) {
  if (value === undefined || value === null) return null;
  object(value, "revert");
  if (!Array.isArray(value.commits) || value.commits.length < 1 || value.commits.length > MAX_REVERT_COMMITS || typeof value.partial !== "boolean") fail(400, "Invalid revert");
  return { commits: value.commits.map(normalizeRevertCommit), at: date(value.at, "revert"), partial: value.partial };
}
// task.json layout: nested structure indented, every small record (a job, a check run, a review
// summary, a decision, a step…) on one line. Readable, and far smaller than full indentation, so
// large pipeline tasks stay below the 128 KiB record cap.
const primitive = (value) => value === null || typeof value !== "object";
const flat = (value) => primitive(value) || Object.values(value).every((item) => primitive(item) || Object.values(item).every(primitive));
function layout(value, indent) {
  if (flat(value)) return JSON.stringify(value);
  const inner = `${indent}  `;
  if (Array.isArray(value)) return `[\n${value.map((item) => inner + layout(item, inner)).join(",\n")}\n${indent}]`;
  const entries = Object.entries(value).filter(([, item]) => item !== undefined);
  return `{\n${entries.map(([key, item]) => `${inner}${JSON.stringify(key)}: ${layout(item, inner)}`).join(",\n")}\n${indent}}`;
}
function serialize(task) {
  const rest = { ...task };
  delete rest.version;
  // usage.json holds the usage (see readUsage); the read warning is never stored.
  delete rest.usage;
  delete rest.usageWarning;
  return layout(rest, "") + "\n";
}

function load(base, id) {
  const file = path.join(taskDirectory(base, id), "task.json");
  const content = read(file);
  let parsed;
  try { parsed = JSON.parse(content); } catch { fail(400, "task.json is not valid JSON"); }
  if (parsed && parsed.schemaVersion === 2) {
    const record = normalizeV2(parsed, id);
    // The version covers task.json only; usage is a read-only view attached from usage.json.
    const usage = readUsageState(base, id);
    // So are the rulings (rulings.json) and the summary marker (summary.md); normalizeV2 drops all
    // three on the next save, so task.json never stores them.
    const rulings = readRulingsState(base, id);
    return { ...record, usage: usage.usage ?? record.usage, ...(usage.warning ? { usageWarning: usage.warning } : {}),
      rulings: rulings.rulings, ...(rulings.warning ? { rulingsWarning: rulings.warning } : {}), summaryWritten: summaryWritten(base, id), version: hash(content) };
  }
  return { ...normalize(parsed, id), version: hash(content) };
}
function list(base) {
  const tasks = [], warnings = [];
  if (base.exists) {
    const entries = fs.readdirSync(base.directory, { withFileTypes: true });
    const candidates = entries.filter((entry) => !entry.name.startsWith(".") && entry.name !== "tool" && entry.name !== "drafts" && (entry.isDirectory() || entry.isSymbolicLink()));
    // Over the cap, keep the most recently changed folders (directory order says nothing about age).
    const shown = candidates.length <= MAX_TASKS ? candidates : candidates
      .map((entry) => { try { return { entry, at: fs.statSync(path.join(base.directory, entry.name, "task.json")).mtimeMs }; } catch { return { entry, at: 0 }; } })
      .sort((a, b) => b.at - a.at).slice(0, MAX_TASKS).map((item) => item.entry);
    for (const entry of shown) {
      try { tasks.push(load(base, entry.name)); }
      catch (error) { warnings.push(`${entry.name}: ${error.message}`); }
    }
    if (candidates.length > MAX_TASKS) warnings.push(`Only the first ${MAX_TASKS} task folders are shown`);
  }
  tasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  // Required lazily: drafts.cjs depends on this module.
  const drafts = require("./drafts.cjs").listDrafts(base);
  return { cwd: base.cwd, directory: base.directory, initialized: base.exists && read(path.join(base.directory, "SKILL.md"), true) !== null, tasks, drafts, warnings };
}

function update(base, id, version, patch) {
  if (!base.exists) fail(404, "Development task not found");
  return lock(base, () => {
    const current = load(base, id);
    if (typeof version !== "string" || current.version !== version) fail(409, STALE);
    if (current.schemaVersion !== 1) fail(400, "This task is tracked per spec; update its specs instead");
    const old = { ...current };
    delete old.version;
    const allowed = ["title", "status", "nextAction", "checklist", "steps", "sessions"];
    if (!patch || typeof patch !== "object" || Object.keys(patch).some((key) => !allowed.includes(key))) fail(400, "Invalid task update");
    const task = applyEditRules(current, normalize({ ...old, ...patch, updatedAt: new Date().toISOString() }, id), patch);
    // Changed work or acceptance invalidates an earlier completion.
    if (current.status === "completed" && !Object.hasOwn(patch, "status") && unfinished(task)) task.status = "review";
    if (task.status === "completed") requireFinished(task);
    atomic(path.join(taskDirectory(base, id), "task.json"), JSON.stringify(task, null, 2) + "\n");
    return load(base, id);
  });
}
function documentFile(base, id, name) {
  if (!DOCUMENTS.includes(name) && name !== "plan-review") fail(400, "Unknown development document");
  if (!base.exists) fail(404, "Development task not found");
  if (name === "plan-review" && load(base, id).schemaVersion !== 2) fail(400, "Only v2 tasks have a plan review");
  return path.join(taskDirectory(base, id), `${name}.md`);
}
function readDocument(base, id, name) {
  const file = documentFile(base, id, name);
  const content = read(file, true);
  return { path: file, content: content ?? "", version: content === null ? "missing" : hash(content) };
}
function writeDocument(base, id, name, content, version) {
  if (typeof content !== "string") fail(400, "Document content must be text");
  if (!base.exists) fail(404, "Development task not found");
  return lock(base, () => {
    const current = readDocument(base, id, name);
    if (current.version !== version) fail(409, "文档已被其他会话修改，请刷新后合并；当前草稿仍保留。");
    atomic(current.path, content);
    return readDocument(base, id, name);
  });
}

function linkSession(base, id, session) {
  if (!base.exists) fail(404, "Development task not found");
  return lock(base, () => {
    const current = load(base, id);
    if (current.schemaVersion !== 1) fail(400, "This task records its main session instead of linked sessions");
    if (current.sessions.some((item) => item.engine === session?.engine && item.id === session?.id)) return current;
    const task = normalize({ ...current, sessions: [...current.sessions, session], updatedAt: new Date().toISOString() }, id);
    delete task.version;
    atomic(path.join(taskDirectory(base, id), "task.json"), JSON.stringify(task, null, 2) + "\n");
    return load(base, id);
  });
}

function mutateV2(base, id, version, change) {
  if (!base.exists) fail(404, "Development task not found");
  return lock(base, () => {
    const current = load(base, id);
    if (typeof version !== "string" || current.version !== version) fail(409, STALE);
    if (current.schemaVersion !== 2) fail(400, "Only v2 tasks have specs");
    const next = change(current);
    return next === current ? current : save(base, id, next);
  });
}
// Writes a changed v2 task (inside the lock): validated, stage derived, updatedAt stamped.
function save(base, id, next) {
  // A blocked final review blocks the task (open tasks only) until its reason is cleared.
  const status = next.finalReview?.blockedReason && !ENDED.includes(next.status) ? "blocked" : next.status;
  const task = normalizeV2({ ...next, status, stage: deriveStage(next), updatedAt: new Date().toISOString() }, id);
  // Inline usage of an older record moves to usage.json before task.json drops it.
  if (usedAny(task.usage) && readUsage(base, id) === null) writeUsage(base, id, task.usage);
  atomic(path.join(taskDirectory(base, id), "task.json"), serialize(task));
  return load(base, id);
}
const closedMessage = (task) => task.status === "cancelled" ? "任务已取消，只读" : task.status === "reverted" ? "任务已整体撤回，只读" : "任务已完成";
// Cancelled and reverted tasks are read-only: only settling pipeline events (pipeline.cjs) still apply.
function requireOpen(task) { if (CLOSED.includes(task.status)) fail(409, closedMessage(task)); }
function actor(by) {
  if (by !== "agent" && by !== "user") fail(400, "Invalid actor");
  return by;
}
function specIndex(task, specId) {
  const index = task.specs.findIndex((item) => item.id === specId);
  if (index < 0) fail(404, "Spec not found");
  return index;
}
function updateSpec(base, id, version, specId, patch, by) {
  actor(by);
  if (!patch || typeof patch !== "object" || Array.isArray(patch) || Object.keys(patch).some((key) => !["status", "steps", "checklist"].includes(key))) fail(400, "Invalid spec update");
  if (Object.hasOwn(patch, "status") && !AGENT_SPEC_STATUSES.includes(patch.status)) fail(400, "Invalid spec status: pipeline statuses are set by the server");
  return mutateV2(base, id, version, (current) => {
    requireOpen(current);
    const index = specIndex(current, specId);
    const previous = current.specs[index];
    // Pipeline tasks (locked to a branch): the pipeline owns every spec status; agents tick steps and acceptance only.
    if (Object.hasOwn(patch, "status") && current.targetBranch) fail(409, "这个任务的子 Spec 状态由流水线推进；合并后服务器会自动勾选步骤和验收项");
    if (Object.hasOwn(patch, "status") && patch.status !== previous.status && !AGENT_SPEC_STATUSES.includes(previous.status)) fail(409, "这个子 Spec 由流水线推进，不能直接修改状态");
    // Confirmed acceptance belongs to the user: an agent may only tick existing items.
    if (by === "agent" && Object.hasOwn(patch, "checklist")) frozenChecklist(previous.checklist, patch.checklist);
    // The server ticked a merged spec at its merge (pipeline.cjs `merged`): an agent cannot untick it.
    if (by === "agent" && previous.status === "merged") mergedTicks(previous, patch);
    const spec = applyEditRules(previous, normalizeSpec({ ...previous, ...patch }), patch);
    if (by === "agent" && !current.targetBranch) requireDependenciesFinished(current, previous, spec);
    // Changed work or acceptance invalidates an earlier completion.
    if (previous.status === "completed" && !Object.hasOwn(patch, "status") && unfinished(spec)) spec.status = "in_progress";
    if (spec.status === "completed") requireFinished(spec);
    const specs = current.specs.map((item, at) => at === index ? spec : item);
    return { ...current, specs, status: taskStatus(current.status, specs) };
  });
}
// Finished work waits for the user's final acceptance (completeTask); an already accepted
// task stays completed while it remains finished.
// Cancelled and reverted tasks keep their status; dropped specs are no longer part of the task.
function taskStatus(status, specs) {
  if (CLOSED.includes(status)) return status;
  // blocked (a failed final review) comes from task.finalReview.blockedReason, applied by save().
  if (specs.filter((item) => item.status !== "dropped").every((item) => FINISHED_SPEC.includes(item.status) && !unfinished(item))) return status === "completed" ? "completed" : "review";
  if (status === "completed" || status === "review" || status === "blocked" || (status === "planned" && specs.some((item) => item.status !== "pending"))) return "in_progress";
  return status;
}
/**
 * Tasks without a pipeline have no server-run steps, so the dependency order is enforced where the agent
 * records progress: a spec whose dependency is not finished cannot start, tick steps or acceptance items,
 * or complete (pipeline tasks have prepare/merge gates for this). Undoing progress is always allowed; the
 * user's own edits are not checked.
 */
function requireDependenciesFinished(current, previous, spec) {
  const progressed = (spec.status !== previous.status && ["in_progress", "completed"].includes(spec.status))
    || spec.steps.filter((item) => item.status === "completed").length > previous.steps.filter((item) => item.status === "completed").length
    || spec.checklist.filter((item) => item.done).length > previous.checklist.filter((item) => item.done).length;
  if (!progressed) return;
  const waiting = previous.dependsOn
    .map((dependency) => current.specs.find((item) => item.id === dependency))
    .filter((dependency) => dependency && dependency.status !== "dropped" && !(FINISHED_SPEC.includes(dependency.status) && !unfinished(dependency)));
  if (waiting.length) fail(409, `子 Spec ${previous.id} 依赖 ${waiting.map((item) => item.id).join("、")}，它还没有完成：先完成并验收依赖的子 Spec（步骤与验收项都要完成），再推进 ${previous.id}`);
}
function mergedTicks(previous, patch) {
  const message = `子 Spec ${previous.id} 已合并：合并时服务器已勾选它的步骤和验收项，Agent 不能取消`;
  const was = (list, id) => list.find((item) => item.id === id);
  if (Object.hasOwn(patch, "checklist") && patch.checklist.some((item) => !item.done && was(previous.checklist, item.id)?.done)) fail(409, message);
  if (Object.hasOwn(patch, "steps") && Array.isArray(patch.steps) && patch.steps.some((item) => item?.status !== "completed" && was(previous.steps, item?.id)?.status === "completed")) fail(409, message);
}
function frozenChecklist(previous, next) {
  const message = "验收项由用户确认，Agent 只能勾选或取消已有验收项，不能修改、增加或删除";
  if (!Array.isArray(next) || next.length !== previous.length) fail(403, message);
  const prior = new Map(previous.map((item) => [item.id, item.text]));
  const seen = new Set();
  for (const item of next) {
    if (!item || typeof item !== "object" || !prior.has(item.id) || prior.get(item.id) !== item.text || seen.has(item.id)) fail(403, message);
    seen.add(item.id);
  }
}
// The user's final acceptance of a task the agents finished (status review). `gate.targetHead`: the
// target branch's current HEAD (read by the caller), checked against a passing final review.
function completeTask(base, id, version, gate = {}) {
  return mutateV2(base, id, version, (current) => {
    if (current.status !== "review") fail(400, "只有待验收的任务可以确认完成");
    if (current.revert?.partial) fail(409, "任务部分撤回：先处理未撤回的子 Spec，再确认完成");
    if (current.specs.some((spec) => spec.status !== "dropped" && (!FINISHED_SPEC.includes(spec.status) || unfinished(spec)))) fail(400, "确认完成前，所有子 Spec 需要完成且验收项全部通过");
    // targetHead may be a callback: then the target's HEAD is read here, inside the task lock.
    const head = current.finalReview && typeof gate?.targetHead === "function" ? gate.targetHead() : gate?.targetHead;
    const missing = finalReviewGate(current, head);
    if (missing.length) fail(409, `不能确认完成：${missing.join("；")}`);
    const decision = { at: new Date().toISOString(), kind: "confirm", detail: typeof gate?.detail === "string" ? gate.detail : "用户确认任务完成", by: "user" };
    return { ...current, status: "completed", stage: "done", decisions: addDecision(current.decisions, decision) };
  });
}
/**
 * The user's hands-off switch on an open task (web PATCH only): with it on, the agents approve one-way specs after
 * their review and finish the task themselves; the stops that need a person (budget, blocked, conflict, failed
 * reviews, a dirty target) stay. Recorded as a decision either way.
 */
function setTaskAutonomy(base, id, version, autonomy) {
  if (!["manual", "hands-off"].includes(autonomy)) fail(400, "autonomy must be manual or hands-off");
  return mutateV2(base, id, version, (current) => {
    requireOpen(current);
    if (current.status === "completed") fail(409, closedMessage(current));
    if (autonomy === (current.autonomy ?? "manual")) return current;
    const next = { ...current };
    if (autonomy === "hands-off") next.autonomy = "hands-off"; else delete next.autonomy;
    const detail = autonomy === "hands-off" ? "无人介入：单向门通过与任务完成交给 Agent 按你的预授权自动完成" : "恢复人工把关：单向门通过与任务完成由你确认";
    next.decisions = addDecision(current.decisions, { at: new Date().toISOString(), kind: "autonomy", detail, by: "user" });
    return next;
  });
}
/**
 * The user's clean-up of the list (web PATCH only): hide a finished task from the default list, or bring it
 * back. Only completed, cancelled and reverted tasks can be archived; nothing else about the record changes.
 */
function archiveTask(base, id, version, archived) {
  if (typeof archived !== "boolean") fail(400, "archived must be true or false");
  return mutateV2(base, id, version, (current) => {
    if (!ENDED.includes(current.status)) fail(409, "只有已完成、已取消或已撤回的任务可以归档：进行中的任务先取消或完成");
    if (archived === Boolean(current.archivedAt)) return current;
    const next = { ...current };
    if (archived) next.archivedAt = new Date().toISOString(); else delete next.archivedAt;
    return next;
  });
}
/**
 * The user's permanent removal of a finished task (web PATCH only): its records folder goes away. Refused while
 * the task is open, or while a spec worktree it created still exists (finish or remove it first). Returns the
 * deleted record so the caller can drop its hidden Git refs.
 */
function deleteTask(base, id, version) {
  if (!base.exists) fail(404, "Development task not found");
  return lock(base, () => {
    const current = load(base, id);
    if (typeof version !== "string" || current.version !== version) fail(409, STALE);
    if (current.schemaVersion !== 2) fail(400, "只有新版任务可以在这里删除");
    if (!ENDED.includes(current.status)) fail(409, "只有已完成、已取消或已撤回的任务可以删除：进行中的任务先取消");
    const leftover = current.specs.map((spec) => spec.worktree?.path).filter((dir) => typeof dir === "string" && fs.existsSync(dir));
    if (leftover.length) fail(409, `任务还有未清理的 worktree，删除会丢掉其中的工作：${leftover.join("、")}。请先处理它们（git worktree remove）`);
    fs.rmSync(taskDirectory(base, id), { recursive: true, force: true });
    return current;
  });
}
/**
 * The user's escape from a blocked final review (web PATCH only, never the CLI or the Pi extension):
 * `{reason (1–500), targetHead}` (the target branch's current HEAD, read by the caller). Records an
 * `accept` decision, lifts the block and lets completion pass while the target stays at that HEAD; a
 * later commit needs a new acceptance. Allowed while blocked, or to renew an earlier acceptance.
 */
function acceptFinalReview(base, id, version, input) {
  object(input, "acceptance");
  if (typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > 500) fail(400, "接受整体审查结果需要填写原因（最多 500 字）");
  const head = sha(input.targetHead, "target head");
  return mutateV2(base, id, version, (current) => {
    if (ENDED.includes(current.status)) fail(409, `${closedMessage(current)}，不能再修改`);
    const review = current.finalReview;
    if (!review || !(review.blockedReason || review.acceptedHead)) fail(409, "只有整体审查未通过而受阻的任务可以接受整体审查结果");
    if (review.job?.status === "running") fail(409, "整体审查正在进行，等它结束");
    const detail = `用户接受整体审查结果（${review.blockedReason ?? "重新接受"}，目标提交 ${head.slice(0, 12)}）：${input.reason.trim()}`;
    const finalReview = { ...review, acceptedBy: "user", acceptedHead: head };
    delete finalReview.blockedReason;
    const next = { ...current, finalReview, decisions: addDecision(current.decisions, userDecision("accept", detail)) };
    return { ...next, status: taskStatus(current.status, current.specs) };
  });
}
function setSpecDoor(base, id, version, specId, door, by) {
  actor(by);
  if (!DOORS.includes(door)) fail(400, "Invalid door");
  return mutateV2(base, id, version, (current) => {
    requireOpen(current);
    const index = specIndex(current, specId);
    const spec = current.specs[index];
    if (spec.door === door) return current;
    if (by === "agent" && door === "two-way") fail(403, "只有用户可以把单向门降为双向门");
    const decision = { at: new Date().toISOString(), kind: "door", specId, detail: `${spec.door} → ${door}`, by };
    return { ...current, specs: current.specs.map((item, at) => at === index ? { ...item, door, doorSetBy: by === "user" ? "user" : "ai" } : item), decisions: addDecision(current.decisions, decision) };
  });
}

// The user's check commands for a confirmed task (web PATCH only): fills in missing checks or edits them.
function setChecks(base, id, version, checks) {
  return mutateV2(base, id, version, (current) => {
    if (current.status === "completed") fail(409, "任务已完成，不能再修改检查命令");
    requireOpen(current);
    return { ...current, checks: normalizeChecks(checks) };
  });
}

// ---- Task control (phase 3) ----
const PAUSE_TEXT = { user: "任务已暂停", budget: "预算已用完，加预算后继续", revision: "需求修订中：确认或放弃修订后继续" };
/** Budget limits the task's usage has reached (empty when within budget or unlimited). */
function budgetReasons(task) {
  const { budget, usage } = task;
  if (!budget || !usage) return [];
  const reasons = [];
  if (budget.maxCalls !== null && usage.calls >= budget.maxCalls) reasons.push(`预算已用完：模型调用 ${usage.calls}/${budget.maxCalls} 次`);
  if (budget.maxCost !== null && usage.cost >= budget.maxCost) reasons.push(`预算已用完：费用 ${usage.cost}/${budget.maxCost}`);
  return reasons;
}
/**
 * Why the task may not start new work (dispatch, prepare, merge) or be woken: empty when it may.
 * A budget pause is reported through the exceeded limits themselves.
 */
function canProceed(task) {
  if (!task || task.schemaVersion !== 2) return [];
  const reasons = [];
  if (task.status === "completed") reasons.push("任务已完成");
  if (task.status === "cancelled") reasons.push("任务已取消");
  if (task.status === "reverted") reasons.push("任务已整体撤回");
  else if (task.revert?.partial) reasons.push("任务部分撤回：还有已合并的子 Spec 没有撤回");
  const budget = budgetReasons(task);
  if (task.paused && !(task.paused.reason === "budget" && budget.length)) reasons.push(PAUSE_TEXT[task.paused.reason]);
  return [...reasons, ...budget];
}
const userDecision = (kind, detail) => ({ at: new Date().toISOString(), kind, detail, by: "user" });
// The user's task controls (web PATCH only): version-checked, refused on completed/cancelled/reverted tasks.
function control(base, id, version, change) {
  return mutateV2(base, id, version, (current) => {
    if (ENDED.includes(current.status)) fail(409, `${closedMessage(current)}，不能再修改`);
    return change(current);
  });
}
function pauseTask(base, id, version) {
  return control(base, id, version, (current) => current.paused ? current
    : { ...current, paused: { reason: "user", at: new Date().toISOString() }, decisions: addDecision(current.decisions, userDecision("pause", "用户暂停任务")) });
}
function revisionDraftOpen(base, draftId) {
  if (!draftId) return false;
  // Required lazily: drafts.cjs depends on this module.
  try { const draft = require("./drafts.cjs").loadDraft(base, draftId); return draft.state !== "confirmed" && draft.state !== "abandoned"; }
  catch (error) { if (error && (error.status === 404 || error.code === "ENOENT")) return false; throw error; }
}
function resumeTask(base, id, version) {
  return control(base, id, version, (current) => {
    if (!current.paused) return current;
    if (current.paused.reason === "revision") {
      // Recovery: a revision pause whose draft is gone or closed (a failed cleanup) ends here.
      if (revisionDraftOpen(base, current.paused.draftId)) fail(409, "需求修订中：确认或放弃修订草稿后才能继续");
      const at = new Date().toISOString();
      return { ...current, paused: restorePause(current, at), decisions: addDecision(current.decisions, { at, kind: "resume", detail: "用户继续任务（需求修订草稿已不存在）", by: "user" }) };
    }
    const budget = budgetReasons(current);
    if (budget.length) fail(409, `${budget.join("；")}。请先加预算再继续`);
    return { ...current, paused: null, decisions: addDecision(current.decisions, userDecision("resume", "用户继续任务")) };
  });
}
const limitText = (value) => value === null ? "不限" : String(value);
/**
 * A new budget (recorded only when it changes). A budget pause ends once the new budget is no longer
 * exceeded; a budget that is already exceeded pauses an unpaused task.
 */
function setBudget(base, id, version, budget) {
  const next = normalizeBudget(budget);
  return control(base, id, version, (current) => {
    if (current.budget.maxCalls === next.maxCalls && current.budget.maxCost === next.maxCost) return current;
    const detail = `调用上限 ${limitText(current.budget.maxCalls)} → ${limitText(next.maxCalls)}；费用上限 ${limitText(current.budget.maxCost)} → ${limitText(next.maxCost)}`;
    const task = { ...current, budget: next, decisions: addDecision(current.decisions, userDecision("budget", detail)) };
    const exceeded = budgetReasons(task).length > 0;
    if (current.paused?.reason === "budget" && !exceeded) task.paused = null;
    if (!current.paused && exceeded) task.paused = { reason: "budget", at: new Date().toISOString() };
    return task;
  });
}
/**
 * The user changes which model a role uses on an existing task (web PATCH only). It only affects work
 * dispatched afterwards: running jobs keep the model they started with.
 */
function setTaskRoles(base, id, version, roles) {
  const next = normalizeRoles(roles);
  return control(base, id, version, (current) => {
    const before = normalizeRoles(current.roles);
    const changed = Object.keys(next).filter((role) => JSON.stringify(next[role]) !== JSON.stringify(before[role]));
    if (!changed.length) return current;
    return { ...current, roles: next, decisions: addDecision(current.decisions, userDecision("roles", `修改角色模型：${changed.join("、")}`)) };
  });
}
function setAutoAdvance(base, id, version, enabled) {
  if (typeof enabled !== "boolean") fail(400, "Invalid autoAdvance");
  return control(base, id, version, (current) => current.autoAdvance === enabled ? current
    : { ...current, autoAdvance: enabled, decisions: addDecision(current.decisions, userDecision("advance", enabled ? "开启自动推进" : "关闭自动推进")) });
}
/**
 * Cancels the task: specs not yet merged (nor dropped/completed) become cancelled; worktree records and
 * running jobs stay, so the runtime can stop them and their job_ended/interrupted events still settle.
 * Refused while a preparation or merge is in flight (worktree creation / a landing squash must finish
 * and be recorded first).
 */
function cancelTask(base, id, version, reason) {
  const detail = reason === undefined || reason === null || reason === "" ? "用户取消任务" : text(reason, "cancel reason", 2000);
  return control(base, id, version, (current) => {
    const busy = current.specs.filter((spec) => spec.status === "merging" || spec.status === "preparing");
    if (busy.length) fail(409, `子 Spec ${busy.map((spec) => spec.id).join("、")} 正在准备或合并，结束后再取消`);
    const specs = current.specs.map((spec) => {
      if (["merged", "dropped", "completed", "cancelled"].includes(spec.status)) return spec;
      const next = { ...spec, status: "cancelled" };
      delete next.blockedReason;
      delete next.blockedFrom;
      delete next.blockedBy;
      delete next.interruptedFrom;
      return next;
    });
    return { ...current, specs, status: "cancelled", paused: null, decisions: addDecision(current.decisions, userDecision("cancel", detail)) };
  });
}
/**
 * Records a whole-task revert (the git work is done by the caller): `{commits: [{specId, sha, revertSha?}]}`,
 * where `sha` is the spec's merge commit and a missing revertSha means it was not reverted. A later
 * attempt replaces earlier entries of the same spec. Every spec with a merge record (merged, or dropped
 * by a revision after merging) reverted → status reverted.
 */
function recordRevert(base, id, version, result) {
  object(result, "revert");
  if (!Array.isArray(result.commits) || result.commits.length < 1 || result.commits.length > MAX_REVERT_COMMITS) fail(400, "Invalid revert");
  const commits = result.commits.map(normalizeRevertCommit);
  return mutateV2(base, id, version, (current) => {
    if (current.status === "reverted") fail(409, "任务已整体撤回");
    // Any spec with a merge record: merged, or dropped (or reset) by a revision after it merged.
    for (const commit of commits) {
      const spec = current.specs[specIndex(current, commit.specId)];
      if (!spec.merge || spec.merge.commitSha !== commit.sha) fail(400, `子 Spec ${spec.id} 没有合并提交 ${commit.sha}`);
    }
    const combined = [...(current.revert?.commits ?? [])];
    for (const commit of commits) {
      const at = combined.findIndex((item) => item.specId === commit.specId);
      if (at >= 0) combined[at] = commit; else combined.push(commit);
    }
    const reverted = new Set(combined.filter((item) => item.revertSha || item.empty).map((item) => item.specId));
    const left = current.specs.filter((spec) => spec.merge && !reverted.has(spec.id)).map((spec) => spec.id);
    const partial = left.length > 0;
    const detail = `撤回子 Spec：${[...reverted].join("、") || "无"}${partial ? `；未撤回：${left.join("、")}` : ""}`;
    return { ...current, revert: { commits: combined, at: new Date().toISOString(), partial }, ...(partial ? {} : { status: "reverted", paused: null }),
      decisions: addDecision(current.decisions, userDecision("revert", detail)) };
  });
}
/**
 * Adds model usage (`{calls, cost?, role}`) to the task. A counter, not a decision: no version check,
 * applied to the latest record inside the lock and written to usage.json only, so the task version
 * stays. Reaching the budget pauses an open, unpaused task (`paused.reason` budget, the only
 * task.json write) without a decision; usage never lifts a pause.
 */
function addUsage(base, id, input) {
  object(input, "usage");
  if (!USAGE_ROLES.includes(input.role)) fail(400, "Invalid usage role");
  const calls = count(input.calls, "usage calls");
  const cost = input.cost === undefined || input.cost === null ? 0 : amount(input.cost, "usage cost");
  if (!base.exists) fail(404, "Development task not found");
  return lock(base, () => {
    const current = load(base, id);
    if (current.schemaVersion !== 2) fail(400, "Only v2 tasks record usage");
    if (calls === 0 && cost === 0) return current;
    const role = current.usage.byRole[input.role];
    const usage = { calls: current.usage.calls + calls, cost: money(current.usage.cost + cost), byRole: { ...current.usage.byRole, [input.role]: { calls: role.calls + calls, cost: money(role.cost + cost) } } };
    const record = writeUsage(base, id, usage);
    // usage.json was just rewritten: an earlier read warning no longer applies.
    const next = { ...current, usage: record };
    delete next.usageWarning;
    if (!next.paused && !ENDED.includes(next.status) && budgetReasons(next).length) return save(base, id, { ...next, paused: { reason: "budget", at: new Date().toISOString() } });
    return next;
  });
}

// ---- Rulings (phase 4): the main agent's own calls, `{id, at, decision, reason, cost, specId?}` ----
// Appended by the agent (never edited or deleted; the user only reads them) to <task>/rulings.json,
// outside task.json like usage.json, so recording one never changes the task version.
const MAX_RULINGS = 100;
// The record cap of fsutil read()/atomic().
const MAX_RULINGS_BYTES = 128 * 1024;
const RULING_FIELDS = ["decision", "reason", "cost", "specId"];
const RULING_ID = /^r[1-9][0-9]{0,3}$/;
const RULINGS_WARNING = "裁定记录 rulings.json 已损坏，暂按空清单显示；下次记录裁定时原文件改存为 rulings.damaged-<时间>.json 并重新开始";
const RULINGS_UNREADABLE = "裁定记录 rulings.json 暂时无法读取（文件未改动），暂按空清单显示；恢复可读后才能记录新的裁定";
const rulingsFile = (base, id) => path.join(taskDirectory(base, id), "rulings.json");
function rulingFields(value) {
  object(value, "ruling");
  if (Object.keys(value).some((key) => !RULING_FIELDS.includes(key))) fail(400, "Invalid ruling");
  const ruling = { decision: text(value.decision, "ruling decision", 300), reason: text(value.reason, "ruling reason", 500), cost: text(value.cost, "ruling cost", 300) };
  if (value.specId !== undefined && value.specId !== null) ruling.specId = segment(value.specId);
  return ruling;
}
function normalizeRuling(value) {
  object(value, "ruling");
  if (typeof value.id !== "string" || !RULING_ID.test(value.id)) fail(400, "Invalid ruling ID");
  const { id, at, ...fields } = value;
  return { id, at: date(at, "ruling"), ...rulingFields(fields) };
}
// Fail-soft like usage.json: an unreadable or invalid file reads as an empty list with a warning.
function readRulingsState(base, id) {
  let content;
  // Not readable (I/O error, not a regular file, over the record cap): the content may be fine, so
  // it is never `damaged` and never moved aside; addRuling refuses until it reads again.
  try { content = read(rulingsFile(base, id), true); }
  catch { return { rulings: [], warning: RULINGS_UNREADABLE }; }
  if (content === null) return { rulings: [] };
  try {
    const parsed = JSON.parse(content);
    if (!parsed || !Array.isArray(parsed.rulings) || parsed.rulings.length > MAX_RULINGS) fail(400, "Invalid rulings");
    const rulings = parsed.rulings.map(normalizeRuling);
    if (new Set(rulings.map((item) => item.id)).size !== rulings.length) fail(400, "Duplicate ruling ID");
    return { rulings };
  } catch {
    // Read, but invalid: damaged. The next ruling sets it aside (setAsideDamaged) and starts afresh.
    return { rulings: [], warning: RULINGS_WARNING, damaged: true };
  }
}
// Damaged rulings files are kept as rulings.damaged-<time>-<n>.json, never overwritten; the newest
// MAX_DAMAGED stay (older ones are removed only when a new one is added).
const MAX_DAMAGED = 5;
const DAMAGED_NAME = /^rulings\.damaged-[0-9TZ-]+-[0-9]{3}\.json$/;
function setAsideDamaged(base, id) {
  const folder = taskDirectory(base, id);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  let n = 1;
  const name = () => path.join(folder, `rulings.damaged-${stamp}-${String(n).padStart(3, "0")}.json`);
  while (fs.existsSync(name())) n += 1;
  fs.renameSync(rulingsFile(base, id), name());
  const kept = fs.readdirSync(folder).filter((item) => DAMAGED_NAME.test(item)).sort();
  for (const old of kept.slice(0, Math.max(0, kept.length - MAX_DAMAGED))) fs.rmSync(path.join(folder, old), { force: true });
}
const sameRuling = (a, b) => a.decision === b.decision && a.reason === b.reason && a.cost === b.cost && (a.specId ?? null) === (b.specId ?? null);
/**
 * Records one ruling `{decision ≤300, reason ≤500, cost ≤300, specId?}` of the main agent on an open
 * v2 task. Append-only and not version-checked (applied to the latest record inside the lock). An
 * identical ruling already recorded is returned instead (`duplicate: true`); a full list refuses.
 */
function addRuling(base, id, input) {
  const ruling = rulingFields(input);
  if (!base.exists) fail(404, "Development task not found");
  return lock(base, () => {
    const current = load(base, id);
    if (current.schemaVersion !== 2) fail(400, "Only v2 tasks record rulings");
    if (ENDED.includes(current.status)) fail(409, current.status === "completed" ? "任务已完成，裁定清单只读" : closedMessage(current));
    if (ruling.specId && !current.specs.some((spec) => spec.id === ruling.specId)) fail(400, `Unknown spec ${ruling.specId}`);
    const existing = current.rulings.find((item) => sameRuling(item, ruling));
    if (existing) return { ruling: existing, duplicate: true, count: current.rulings.length };
    if (current.rulings.length >= MAX_RULINGS) fail(409, `裁定记录已满：请合并措辞（最多 ${MAX_RULINGS} 条）`);
    const used = new Set(current.rulings.map((item) => item.id));
    let n = current.rulings.length + 1;
    while (used.has(`r${n}`)) n += 1;
    const record = { id: `r${n}`, at: new Date().toISOString(), ...ruling };
    // One ruling per line. 100 rulings at full length can exceed the record cap (128 KiB, CJK text
    // is 3 bytes a character): the list is full then too, before the file would become unreadable.
    const content = layout({ rulings: [...current.rulings, record] }, "") + "\n";
    if (Buffer.byteLength(content) > MAX_RULINGS_BYTES) fail(409, `裁定记录已满：请合并措辞（裁定记录最多 ${MAX_RULINGS_BYTES / 1024} KiB）`);
    // Re-read for the damaged flag (load() only exposes the warning).
    const state = readRulingsState(base, id);
    if (state.warning && !state.damaged) fail(409, RULINGS_UNREADABLE);
    if (state.damaged) setAsideDamaged(base, id);
    atomic(rulingsFile(base, id), content);
    return { ruling: record, duplicate: false, count: current.rulings.length + 1 };
  });
}

// ---- summary.md ----
// Created at confirmation (drafts.cjs); the main agent writes it before the user confirms completion.
const SUMMARY_TEMPLATE = "# 总结\n\n## 裁定清单\n\n（收尾时由主 Agent 依据裁定记录写入：决定、理由、代价。）\n";
const plain = (content) => content.replace(/\r\n/g, "\n").trim();
// The template of earlier tasks ("# 总结") counts as unwritten too.
const SUMMARY_TEMPLATES = new Set([SUMMARY_TEMPLATE, "# 总结\n"].map(plain));
const TEMPLATE_BYTES = 4096;
/** summary.md differs from a generated template (line endings and outer whitespace aside). Missing or unreadable: false. Not a gate. */
function summaryWritten(base, id) {
  try {
    const file = path.join(taskDirectory(base, id), "summary.md");
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) return false;
    // Far larger than any template (possibly beyond the 128 KiB record cap): written, never read.
    if (stat.size > TEMPLATE_BYTES) return true;
    const content = read(file, true);
    return content !== null && !SUMMARY_TEMPLATES.has(plain(content));
  } catch {
    return false;
  }
}

// Pipeline artifacts of one spec, read-only: check logs in specs/<specId>/checks/ and the
// review-<n>.diff packages in specs/<specId>/. Every level must be a real directory and every
// file a regular file (no symbolic links); only the last 64 KiB of a file is returned.
const ARTIFACT_TAIL = 64 * 1024, MAX_ARTIFACTS = 200;
const LOG_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}\.log$/;
const DIFF_NUMBER = /^[1-9][0-9]{0,5}$/;
const DIFF_FILE = /^review-([1-9][0-9]{0,5})\.diff$/;
function specRecords(base, id, specId) {
  if (!base.exists) fail(404, "Development task not found");
  const task = load(base, id);
  if (task.schemaVersion !== 2) fail(404, "Spec not found");
  const spec = task.specs[specIndex(task, specId)];
  const specs = path.join(taskDirectory(base, id), "specs");
  const folder = path.join(specs, spec.id);
  if (!safeDirectory(specs) || !safeDirectory(folder)) return null;
  return folder;
}
function artifactName(kind, name) {
  if (kind === "log" && (typeof name !== "string" || !LOG_NAME.test(name))) fail(400, "Invalid check log name");
  if (kind === "diff" && (typeof name !== "string" || !DIFF_NUMBER.test(name))) fail(400, "Invalid diff package number");
  if (kind === "review" && (typeof name !== "string" || (name !== "tests" && !DIFF_NUMBER.test(name)))) fail(400, "Invalid review: a round number or tests");
  if (kind !== "log" && kind !== "diff" && kind !== "review") fail(400, "Unknown spec artifact");
}
const reviewFileName = (name) => name === "tests" ? "test-review.json" : `round-${Number(name)}.json`;
/** `specs/<specId>/reviews/<file>` relative to the task folder: where a review's full issue list lives. */
const reviewIssuesFile = (specId, name) => `specs/${segment(specId)}/reviews/${reviewFileName(name)}`;
/**
 * Writes one review's full issue list (`name`: round number or "tests") next to the task record.
 * Called by the pipeline inside the task lock, before task.json records the review's summary.
 */
function writeReviewIssues(base, id, specId, name, record) {
  artifactName("review", String(name));
  let folder = taskDirectory(base, id);
  for (const part of ["specs", segment(specId), "reviews"]) { folder = path.join(folder, part); safeDirectory(folder, true); }
  atomic(path.join(folder, reviewFileName(String(name))), JSON.stringify(record, null, 2) + "\n");
  return reviewIssuesFile(specId, String(name));
}
/** `{issues, issuesTruncated?}` of one review file (a regular file inside specs/<specId>/reviews/). */
function readReviewIssues(folder, name) {
  const reviews = folder && path.join(folder, "reviews");
  if (!reviews || !safeDirectory(reviews)) fail(404, "Spec artifact not found");
  let content;
  try { content = read(path.join(reviews, reviewFileName(name))); }
  catch (error) { if (error && (error.code === "ENOENT" || error.code === "ELOOP")) fail(404, "Spec artifact not found"); throw error; }
  let parsed;
  try { parsed = JSON.parse(content); } catch { fail(400, "Review issues file is not valid JSON"); }
  object(parsed, "review issues file");
  const result = { issues: bounded(parsed.issues, "review issues", MAX_ISSUES).map(normalizeIssue) };
  if (Number.isSafeInteger(parsed.issuesTruncated) && parsed.issuesTruncated > 0) result.issuesTruncated = parsed.issuesTruncated;
  return result;
}
/** Writes one final review round's issues to final-review/round-<n>.json (inside the task lock). */
function writeFinalReviewIssues(base, id, round, record) {
  if (!Number.isSafeInteger(round) || round < 1) fail(400, "Invalid final review round");
  const folder = path.join(taskDirectory(base, id), "final-review");
  safeDirectory(folder, true);
  atomic(path.join(folder, `round-${round}.json`), JSON.stringify(record, null, 2) + "\n");
  return `final-review/round-${round}.json`;
}
/** `{issues, issuesTruncated?}` of one final review round (a regular file inside final-review/). */
function readFinalReviewIssues(base, id, name) {
  if (!DIFF_NUMBER.test(String(name))) fail(400, "Invalid final review round");
  if (!base.exists) fail(404, "Development task not found");
  const folder = path.join(taskDirectory(base, id), "final-review");
  if (!safeDirectory(folder)) fail(404, "Final review not found");
  let content;
  try { content = read(path.join(folder, `round-${Number(name)}.json`)); }
  catch (error) { if (error && (error.code === "ENOENT" || error.code === "ELOOP")) fail(404, "Final review not found"); throw error; }
  let parsed;
  try { parsed = JSON.parse(content); } catch { fail(400, "Final review issues file is not valid JSON"); }
  object(parsed, "final review issues file");
  const result = { issues: bounded(parsed.issues, "final review issues", MAX_ISSUES).map(normalizeIssue) };
  if (Number.isSafeInteger(parsed.issuesTruncated) && parsed.issuesTruncated > 0) result.issuesTruncated = parsed.issuesTruncated;
  return result;
}
function readTail(file) {
  let fd;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) fail(400, "Spec artifacts must be regular files, not symbolic links");
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, ARTIFACT_TAIL);
    const buffer = Buffer.alloc(length);
    let bytes = 0;
    while (bytes < length) {
      const count = fs.readSync(fd, buffer, bytes, length - bytes, size - length + bytes);
      if (count === 0) break;
      bytes += count;
    }
    let start = 0;
    // A cut tail may start inside a UTF-8 character: skip its continuation bytes.
    if (size > length) while (start < 3 && start < bytes && (buffer[start] & 0xc0) === 0x80) start++;
    return { content: buffer.subarray(start, bytes).toString("utf8"), truncated: size > length };
  } catch (error) {
    if (error && (error.code === "ENOENT" || error.code === "ELOOP")) fail(404, "Spec artifact not found");
    throw error;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}
/** `{content, truncated}`: the last 64 KiB of a check log (`kind` log, bare file name) or a diff package (`kind` diff, its number); `kind` review: a review's issues (round number or "tests"). */
function readSpecArtifact(base, id, specId, kind, name) {
  // The name is checked first, so a bad name is always a 400.
  artifactName(kind, name);
  const folder = specRecords(base, id, specId);
  // Review issues are returned parsed: `{issues, issuesTruncated?}`.
  if (kind === "review") return readReviewIssues(folder, name);
  const checks = folder && path.join(folder, "checks");
  const file = kind === "diff" ? folder && path.join(folder, `review-${Number(name)}.diff`) : checks && safeDirectory(checks) ? path.join(checks, name) : null;
  if (!file) fail(404, "Spec artifact not found");
  return readTail(file);
}
/** `{logs, diffs}`: the spec's check log names and diff package numbers (regular files only). */
function listSpecArtifacts(base, id, specId) {
  const folder = specRecords(base, id, specId);
  if (!folder) return { logs: [], diffs: [] };
  const files = (directory) => fs.readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name);
  const checks = path.join(folder, "checks");
  const logs = safeDirectory(checks) ? files(checks).filter((name) => LOG_NAME.test(name)).sort().slice(-MAX_ARTIFACTS) : [];
  const diffs = files(folder).map((name) => DIFF_FILE.exec(name)).filter(Boolean).map((match) => Number(match[1])).sort((a, b) => a - b).slice(-MAX_ARTIFACTS);
  return { logs, diffs };
}

module.exports = { MAX_UNUSABLE, setTaskRoles, addRuling, MAX_RULINGS, SUMMARY_TEMPLATE, summaryWritten, acceptFinalReview, FINAL_VERDICTS, MAX_FINAL_ROUNDS, finalCycle, finalReviewGate, writeFinalReviewIssues, readFinalReviewIssues, requireOpen, addDecision, saveV2: save, restorePause, ENDED, closedMessage, PAUSE_TEXT, STATUSES, TASK_STATUSES, CLOSED, USAGE_ROLES, DECISION_KINDS, SPEC_STATUSES, canProceed, budgetReasons, pauseTask, resumeTask, setBudget, setAutoAdvance, cancelTask, recordRevert, addUsage, FINISHED_SPEC, MAX_JOBS, MAX_CHECKS_LOG, MAX_CHECK_PATHS, KEEP_JOBS, KEEP_CHECKS, MAX_REVIEWS, MAX_ISSUES, MAX_FIX_ROUNDS, DOCUMENTS, MAX_TASKS, DOORS, TEST_KINDS, SPEC_KINDS, checksErrors, deriveStage, taskStatus, mutateV2, specIndex, normalize, normalizeV2, serialize, load, list, update, updateSpec, setSpecDoor, completeTask, setTaskAutonomy, archiveTask, deleteTask, setChecks, readSpecArtifact, listSpecArtifacts, writeReviewIssues, readDocument, writeDocument, linkSession, taskDirectory };
