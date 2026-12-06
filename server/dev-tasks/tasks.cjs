"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

// Task records (task.json + documents): v1 tasks and v2 spec-tracked tasks.
// Copied with the core to <project>/dev-tasks/tool/.
const fs = require("node:fs");
const path = require("node:path");
const { fail, hash, segment, text, safeDirectory, read, atomic, lock } = require("./fsutil.cjs");

const STATUSES = ["planned", "in_progress", "blocked", "review", "completed"];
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
const SPEC_STATUSES = ["pending", "preparing", "ready", "writing_tests", "test_review", "implementing", "reviewing", "fixing", "ready_to_merge", "awaiting_approval", "merging", "merged", "conflict", "blocked", "interrupted", "review_failed", "rejected", "in_progress", "completed"];
// The only statuses an agent may set through updateSpec (the phase-1 flow); the rest belong to the pipeline.
const AGENT_SPEC_STATUSES = ["pending", "in_progress", "completed", "blocked"];
// A spec whose work is finished: phase-1 completion or a phase-2 merge.
const FINISHED_SPEC = ["completed", "merged"];
const TEST_KINDS = ["unit", "api", "browser"];
const DECISION_KINDS = ["door", "tests", "ruling", "confirm", "approve", "reject"];
const STAGES = ["implementation", "review", "merge", "docs", "done"];
const JOB_ROLES = ["implementer", "codeReviewer"];
const JOB_PHASES = ["tests", "implement", "fix", "merge_target", "test_review", "code_review"];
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
  if (!Array.isArray(value.dependsOn) || value.dependsOn.length > 20 || !Array.isArray(value.testCases) || value.testCases.length > 100) fail(400, "Invalid spec");
  const checklist = normalizeChecklist(value.checklist, 50);
  const testCases = value.testCases.map(normalizeTestCase);
  // Each test case covers one confirmed acceptance item (by index), as validatePlan required.
  if (testCases.some((item) => item.acceptance >= checklist.length)) fail(400, "A test case refers to a missing acceptance item");
  const spec = {
    id: segment(value.id), title: text(value.title, "spec title", 120), door: value.door, doorSetBy: value.doorSetBy,
    dependsOn: value.dependsOn.map(segment), status: value.status,
    steps: normalizeSteps(value.steps), checklist, testCases,
    // Pipeline records, written by the server only; phase-1 tasks load with these defaults.
    worktree: normalizeWorktree(value.worktree),
    jobs: bounded(value.jobs, "jobs", MAX_JOBS).map(normalizeJob),
    testGate: normalizeTestGate(value.testGate),
    // The latest passing test run on the implementation (dev_task_spec_green_check); new work clears it.
    green: normalizeGreen(value.green),
    reviews: bounded(value.reviews, "reviews", MAX_REVIEWS).map(normalizeCodeReview),
    fixRounds: value.fixRounds ?? 0,
    merge: normalizeMerge(value.merge),
    checksLog: bounded(value.checksLog, "checks log", MAX_CHECKS_LOG).map(normalizeCheckLog),
  };
  if (!Number.isSafeInteger(spec.fixRounds) || spec.fixRounds < 0 || spec.fixRounds > MAX_FIX_ROUNDS) fail(400, "Invalid fix rounds");
  if (value.blockedReason !== undefined) spec.blockedReason = text(value.blockedReason, "blocked reason", 2000);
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
const REVIEWED = new Set(["reviewing", "fixing", "ready_to_merge", "awaiting_approval", "merging", "merged", "conflict", "review_failed", "rejected", "completed"]);
function deriveStage(task) {
  if (task.status === "completed") return "done";
  const specs = task.specs || [];
  // A blocked or interrupted spec that already had a code review stays in the review stage.
  const reviewed = (spec) => REVIEWED.has(spec.status) || (["blocked", "interrupted"].includes(spec.status) && Array.isArray(spec.reviews) && spec.reviews.length > 0);
  if (!specs.length || !specs.every(reviewed)) return "implementation";
  if (specs.every((spec) => FINISHED_SPEC.includes(spec.status))) return "review";
  return specs.some((spec) => spec.status === "awaiting_approval" || spec.status === "merging") ? "merge" : "review";
}
function normalizeV2(value, id) {
  if (!value || typeof value !== "object" || Array.isArray(value) || value.schemaVersion !== 2 || value.id !== id) fail(400, "Unsupported or malformed task.json");
  if (!STATUSES.includes(value.status) || !STAGES.includes(value.stage) || !["small", "full"].includes(value.size)) fail(400, "Invalid task status");
  const main = object(value.mainSession, "main session");
  const mainId = text(main.id, "session ID", 200);
  if (main.engine !== "pi" || !/^[a-zA-Z0-9_-]+$/.test(mainId)) fail(400, "Invalid main session");
  object(value.roles, "roles");
  if (!Array.isArray(value.specs) || value.specs.length < 1 || value.specs.length > 20) fail(400, "Invalid specs");
  const specs = value.specs.map(normalizeSpec);
  if (new Set(specs.map((item) => item.id)).size !== specs.length) fail(400, "Duplicate spec ID");
  if (!Array.isArray(value.decisions) || value.decisions.length > 500) fail(400, "Invalid decisions");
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
  if (value.targetPath !== undefined) task.targetPath = absolutePath(value.targetPath, "target path");
  // targetPath relative to its repository's top level ("" at the top): the same folder inside spec worktrees.
  if (value.targetRelative !== undefined) task.targetRelative = relativePath(value.targetRelative);
  if (value.checks !== undefined) task.checks = normalizeChecks(value.checks);
  return { ...task, createdAt: value.createdAt, updatedAt: value.updatedAt };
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
  return layout(rest, "") + "\n";
}

function load(base, id) {
  const file = path.join(taskDirectory(base, id), "task.json");
  const content = read(file);
  let parsed;
  try { parsed = JSON.parse(content); } catch { fail(400, "task.json is not valid JSON"); }
  const record = parsed && parsed.schemaVersion === 2 ? normalizeV2(parsed, id) : normalize(parsed, id);
  return { ...record, version: hash(content) };
}
function list(base) {
  const tasks = [], warnings = [];
  if (base.exists) {
    const entries = fs.readdirSync(base.directory, { withFileTypes: true });
    const candidates = entries.filter((entry) => !entry.name.startsWith(".") && entry.name !== "tool" && entry.name !== "drafts" && (entry.isDirectory() || entry.isSymbolicLink()));
    for (const entry of candidates.slice(0, MAX_TASKS)) {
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
    if (next === current) return current;
    const task = normalizeV2({ ...next, stage: deriveStage(next), updatedAt: new Date().toISOString() }, id);
    atomic(path.join(taskDirectory(base, id), "task.json"), serialize(task));
    return load(base, id);
  });
}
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
    const index = specIndex(current, specId);
    const previous = current.specs[index];
    // Pipeline tasks (locked to a branch): the pipeline owns every spec status; agents tick steps and acceptance only.
    if (Object.hasOwn(patch, "status") && current.targetBranch) fail(409, "这个任务的子 Spec 状态由流水线推进，Agent 只能更新步骤和勾选验收项");
    if (Object.hasOwn(patch, "status") && patch.status !== previous.status && !AGENT_SPEC_STATUSES.includes(previous.status)) fail(409, "这个子 Spec 由流水线推进，不能直接修改状态");
    // Confirmed acceptance belongs to the user: an agent may only tick existing items.
    if (by === "agent" && Object.hasOwn(patch, "checklist")) frozenChecklist(previous.checklist, patch.checklist);
    const spec = applyEditRules(previous, normalizeSpec({ ...previous, ...patch }), patch);
    // Changed work or acceptance invalidates an earlier completion.
    if (previous.status === "completed" && !Object.hasOwn(patch, "status") && unfinished(spec)) spec.status = "in_progress";
    if (spec.status === "completed") requireFinished(spec);
    const specs = current.specs.map((item, at) => at === index ? spec : item);
    return { ...current, specs, status: taskStatus(current.status, specs) };
  });
}
// Finished work waits for the user's final acceptance (completeTask); an already accepted
// task stays completed while it remains finished.
function taskStatus(status, specs) {
  if (specs.every((item) => FINISHED_SPEC.includes(item.status) && !unfinished(item))) return status === "completed" ? "completed" : "review";
  if (status === "completed" || status === "review" || (status === "planned" && specs.some((item) => item.status !== "pending"))) return "in_progress";
  return status;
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
// The user's final acceptance of a task the agents finished (status review).
function completeTask(base, id, version) {
  return mutateV2(base, id, version, (current) => {
    if (current.status !== "review") fail(400, "只有待验收的任务可以确认完成");
    if (current.specs.some((spec) => !FINISHED_SPEC.includes(spec.status) || unfinished(spec))) fail(400, "确认完成前，所有子 Spec 需要完成且验收项全部通过");
    const decision = { at: new Date().toISOString(), kind: "confirm", detail: "用户确认任务完成", by: "user" };
    return { ...current, status: "completed", stage: "done", decisions: [...current.decisions, decision] };
  });
}
function setSpecDoor(base, id, version, specId, door, by) {
  actor(by);
  if (!DOORS.includes(door)) fail(400, "Invalid door");
  return mutateV2(base, id, version, (current) => {
    const index = specIndex(current, specId);
    const spec = current.specs[index];
    if (spec.door === door) return current;
    if (by === "agent" && door === "two-way") fail(403, "只有用户可以把单向门降为双向门");
    const decision = { at: new Date().toISOString(), kind: "door", specId, detail: `${spec.door} → ${door}`, by };
    return { ...current, specs: current.specs.map((item, at) => at === index ? { ...item, door, doorSetBy: by === "user" ? "user" : "ai" } : item), decisions: [...current.decisions, decision] };
  });
}

// The user's check commands for a confirmed task (web PATCH only): fills in missing checks or edits them.
function setChecks(base, id, version, checks) {
  return mutateV2(base, id, version, (current) => {
    if (current.status === "completed") fail(409, "任务已完成，不能再修改检查命令");
    return { ...current, checks: normalizeChecks(checks) };
  });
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

module.exports = { STATUSES, SPEC_STATUSES, FINISHED_SPEC, MAX_JOBS, MAX_CHECKS_LOG, MAX_CHECK_PATHS, KEEP_JOBS, KEEP_CHECKS, MAX_REVIEWS, MAX_ISSUES, MAX_FIX_ROUNDS, DOCUMENTS, MAX_TASKS, DOORS, TEST_KINDS, checksErrors, deriveStage, taskStatus, mutateV2, specIndex, normalize, normalizeV2, serialize, load, list, update, updateSpec, setSpecDoor, completeTask, setChecks, readSpecArtifact, listSpecArtifacts, writeReviewIssues, readDocument, writeDocument, linkSession, taskDirectory };
