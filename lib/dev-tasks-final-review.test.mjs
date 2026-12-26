import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, realpathSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { createJiti } from "jiti";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";

// Phase 4 Task 3: the whole-task final review and the completion gate.
const require = createRequire(import.meta.url);
const core = require("../server/dev-tasks/index.cjs");
const log = require("../server/notifications.cjs");
const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const { PiSubagentRuntime } = await jiti.import("./pi-subagent-runtime.ts");
const { createPiSubagentChild } = await jiti.import("./pi-subagent-extension.ts");
const { createDevTasksExtension } = await jiti.import("./dev-tasks-extension.ts");
const { parseVerdict, changedPaths, budgetTurns } = await jiti.import("./dev-tasks-pipeline-tools.ts");
const { notifyTaskChange, _resetNotifyForTests } = await jiti.import("./dev-tasks-notify.ts");
const { runningJobs, onlyJobEnds } = await jiti.import("./dev-tasks-control.ts");

const temp = (t) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-dev-tasks-final-"))); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const caught = (fn) => { try { fn(); } catch (error) { return error; } return null; };
const status = (fn) => caught(fn)?.status ?? null;
const SESSION = "final-main";
const session = { engine: "pi", id: SESSION };
const sha = (n) => String(n).repeat(40).slice(0, 40);
const at = (minute) => new Date(Date.UTC(2026, 11, 5, 9, minute)).toISOString();

function spec(id, overrides = {}) {
  return {
    id, title: `Spec ${id}`, position: "part", goal: `goal ${id}`, scope: "scope", acceptance: ["works"], steps: ["do"],
    files: [{ path: `lib/${id}.ts`, action: "create" }, { path: `lib/${id}.test.mjs`, action: "test" }],
    interfaces: { consumes: [], produces: [`${id}()`] }, constraints: [], reviewFocus: [], door: "two-way", doorReason: "why", dependsOn: [],
    testCases: [{ id: "t1", acceptance: 0, given: "a", when: "b", then: "c", kind: "unit", file: `lib/${id}.test.mjs` }],
    ...overrides,
  };
}
const CHECKS = { baseline: ["true"], test: "node {files}", postMerge: ["true"] };
const draftDir = (cwd, id) => join(cwd, "dev-tasks", "drafts", id);
function reviewed(cwd, draft, specs, extra = {}) {
  draft = core.setDraftState(cwd, draft.id, draft.version, "planning");
  draft = core.setDraftState(cwd, draft.id, draft.version, "reviewing");
  writeFileSync(join(draftDir(cwd, draft.id), "plan.json"), JSON.stringify({ schemaVersion: 1, size: specs.length === 1 ? "small" : "full", specs, conflicts: [], docs: [], checks: CHECKS, ...extra }));
  draft = core.recordReview(cwd, draft.id, draft.version, { round: 1, verdicts: [], issues: [] });
  const ready = core.planReady(cwd, draft.id, draft.version);
  assert.deepEqual(ready.errors, []);
  return ready.draft;
}
/** A confirmed pipeline task (target branch main at `cwd`); `target: false` confirms without a target. */
function confirmed(cwd, { specs = [spec("alpha"), spec("beta", { door: "one-way", dependsOn: ["alpha"] })], target = true } = {}) {
  const draft = reviewed(cwd, core.startDraft(cwd, { title: "Final", mainSession: session }), specs);
  const approvedTestCases = Object.fromEntries(specs.filter((item) => item.door === "one-way").map((item) => [item.id, true]));
  return core.confirmDraft(cwd, draft.id, draft.version, { doors: {}, approvedTestCases, rulings: {}, ...(target ? { targetBranch: "main", targetPath: cwd } : {}) });
}
const specOf = (task, id) => task.specs.find((item) => item.id === id);
const taskFile = (cwd, id) => join(cwd, "dev-tasks", id, "task.json");
function rewrite(cwd, id, change) {
  const raw = JSON.parse(readFileSync(taskFile(cwd, id), "utf8"));
  writeFileSync(taskFile(cwd, id), JSON.stringify(change(raw), null, 2) + "\n");
  return core.show(cwd, id);
}
const done = (item) => ({ ...item, steps: item.steps.map((s) => ({ ...s, status: "completed" })), checklist: item.checklist.map((c) => ({ ...c, done: true })) });
/** Every spec merged (ticked), the task in review. */
function allMerged(cwd, task, ids = task.specs.map((item) => item.id)) {
  return rewrite(cwd, task.id, (raw) => ({ ...raw, status: "review", stage: "review", specs: raw.specs.map((item, i) => ids.includes(item.id)
    ? { ...done(item), status: "merged", worktree: { path: `${cwd}-worktrees/${item.id}`, branch: `dev-tasks/x/${item.id}`, baseSha: sha(1) },
      merge: { commitSha: sha(i + 2), hiddenRef: `refs/dev-tasks/${task.id}/${item.id}`, mergedAt: new Date(Date.UTC(2020, 0, 1, 0, i)).toISOString() } } : item) }));
}
/** Dispatch → job end → record one final review round with `verdict` at target HEAD `head`. */
function round(cwd, task, verdict, head, jobId, issues = []) {
  let current = core.finalReviewDispatched(cwd, task.id, core.show(cwd, task.id).version, { jobId, headSha: head, ...CLEAN });
  current = core.finalReviewJobEnded(cwd, task.id, current.version, { jobId, status: "completed" });
  return core.recordFinalReview(cwd, task.id, current.version, { jobId, verdict, issues });
}
// The target as the tools observe it: clean, on the locked branch (like the merge gates).
const CLEAN = { targetClean: true, currentBranch: "main" };
const FIX = { title: "修复整体审查问题", reason: "整体审查 i1：集成缺失", goal: "修复跨子 Spec 的集成问题", acceptance: ["集成正确"], steps: ["修复", "提交"],
  testCases: [{ id: "t1", acceptance: 0, given: "a", when: "b", then: "c", kind: "unit", file: "lib/fix.test.mjs" }] };

// ---- Roles ----

test("finalReviewer is a role: old configs, drafts and tasks without it read as null (follow the main chat)", (t) => {
  const cwd = temp(t);
  assert.ok(core.ROLES.includes("finalReviewer"));
  let config = core.readConfig(cwd);
  assert.equal(config.roles.finalReviewer, null);
  // An older config.json without the key.
  mkdirSync(join(cwd, "dev-tasks"), { recursive: true });
  writeFileSync(join(cwd, "dev-tasks", "config.json"), JSON.stringify({ schemaVersion: 1, roles: { author: null, reviewer: null, implementer: null, codeReviewer: null } }));
  config = core.readConfig(cwd);
  assert.equal(config.roles.finalReviewer, null);
  const strongest = { provider: "p", model: "big", thinkingLevel: "high" };
  config = core.writeConfig(cwd, { ...config.roles, finalReviewer: strongest }, config.version);
  assert.deepEqual(config.roles.finalReviewer, strongest);
  let draft = core.startDraft(cwd, { title: "Roles", mainSession: session });
  assert.deepEqual(draft.roles.finalReviewer, strongest, "new drafts copy the project default");
  draft = core.setDraftRoles(cwd, draft.id, draft.version, { finalReviewer: null });
  assert.equal(draft.roles.finalReviewer, null);
  // A draft written before the role existed.
  const file = join(draftDir(cwd, draft.id), "draft.json");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  delete raw.roles.finalReviewer;
  writeFileSync(file, JSON.stringify(raw));
  assert.equal(core.loadDraft(cwd, draft.id).roles.finalReviewer, null);
});

// ---- Core: record and gates ----

test("a confirmed pipeline task carries an empty final review record; tasks without a target do not", (t) => {
  const cwd = temp(t);
  const task = confirmed(cwd);
  assert.deepEqual(task.finalReview, { cycleStart: 1, rounds: [], job: null });
  assert.equal(task.roles.finalReviewer, null);
  const loose = confirmed(cwd, { target: false });
  assert.equal(loose.finalReview, undefined);
});

test("final review dispatch needs every spec merged, no running job, an open task and a final review record", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  assert.equal(status(() => core.finalReviewCheck(task, { headSha: sha(9), ...CLEAN })), 409, "specs not merged");
  assert.match(caught(() => core.finalReviewCheck(task, { headSha: sha(9), ...CLEAN })).message, /alpha/);
  task = allMerged(cwd, task, ["alpha"]);
  assert.equal(status(() => core.finalReviewCheck(task, { headSha: sha(9), ...CLEAN })), 409, "beta not merged");
  task = allMerged(cwd, task);
  assert.equal(status(() => core.finalReviewCheck(task, {})), 400, "head required");
  core.finalReviewCheck(task, { headSha: sha(9), ...CLEAN });
  // A running job anywhere refuses.
  const busy = rewrite(cwd, task.id, (raw) => ({ ...raw, specs: raw.specs.map((item, i) => i ? item : { ...item, jobs: [{ role: "implementer", phase: "implement", jobId: "job-x", status: "running", startedAt: at(20) }] }) }));
  assert.equal(status(() => core.finalReviewCheck(busy, { headSha: sha(9), ...CLEAN })), 409);
  task = rewrite(cwd, task.id, (raw) => ({ ...raw, specs: raw.specs.map((item) => ({ ...item, jobs: [] })) }));
  // A paused task starts no new work.
  const paused = rewrite(cwd, task.id, (raw) => ({ ...raw, paused: { reason: "user", at: at(30) } }));
  assert.equal(status(() => core.finalReviewCheck(paused, { headSha: sha(9), ...CLEAN })), 409);
  task = rewrite(cwd, task.id, (raw) => ({ ...raw, paused: null }));
  // Tasks confirmed before the final review existed have no record: no final review, no gate.
  const old = rewrite(cwd, task.id, (raw) => { const next = { ...raw }; delete next.finalReview; return next; });
  assert.equal(status(() => core.finalReviewCheck(old, { headSha: sha(9), ...CLEAN })), 409);
  assert.match(caught(() => core.finalReviewCheck(old, { headSha: sha(9), ...CLEAN })).message, /整体审查之前/);
  task = rewrite(cwd, task.id, (raw) => ({ ...raw, finalReview: { cycleStart: 1, rounds: [], job: null } }));

  task = core.finalReviewDispatched(cwd, task.id, task.version, { jobId: "final-1", headSha: sha(9), ...CLEAN });
  assert.deepEqual({ ...task.finalReview.job, startedAt: "x" }, { role: "finalReviewer", phase: "final_review", jobId: "final-1", status: "running", startedAt: "x", headSha: sha(9) });
  assert.equal(status(() => core.finalReviewDispatched(cwd, task.id, task.version, { jobId: "final-2", headSha: sha(9), ...CLEAN })), 409, "already running");
  assert.equal(status(() => core.recordFinalReview(cwd, task.id, task.version, { jobId: "final-1", verdict: "can_complete", issues: [] })), 409, "job still running");
  task = core.finalReviewJobEnded(cwd, task.id, task.version, { jobId: "final-1", status: "failed" });
  assert.equal(task.finalReview.job.status, "failed");
  assert.equal(status(() => core.recordFinalReview(cwd, task.id, task.version, { jobId: "final-1", verdict: "can_complete", issues: [] })), 409, "failed job has no verdict");
});

test("can_complete records a round summary with the reviewed head and an issues file; completion needs that head", (t) => {
  const cwd = temp(t);
  let task = allMerged(cwd, confirmed(cwd));
  task = round(cwd, task, "can_complete", sha(9), "final-1", [{ id: "n1", severity: "minor", text: "nit", file: "a.ts", line: 3, specId: "alpha" }]);
  const [summary] = task.finalReview.rounds;
  assert.deepEqual({ ...summary, at: "x" }, { round: 1, verdict: "can_complete", reviewedHead: sha(9), jobId: "final-1", counts: { critical: 0, important: 0, minor: 1 }, issuesFile: "final-review/round-1.json", at: "x" });
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, "dev-tasks", task.id, "final-review", "round-1.json"), "utf8")).issues, [{ id: "n1", severity: "minor", text: "nit", file: "a.ts", line: 3, specId: "alpha" }]);
  assert.deepEqual(core.readFinalReviewIssues(cwd, task.id, 1).issues[0].specId, "alpha");
  assert.equal(status(() => core.readFinalReviewIssues(cwd, task.id, "../x")), 400);
  assert.equal(status(() => core.readFinalReviewIssues(cwd, task.id, 2)), 404);
  assert.equal(task.status, "review");
  // The same job is never recorded twice.
  assert.equal(status(() => core.recordFinalReview(cwd, task.id, task.version, { jobId: "final-1", verdict: "can_complete", issues: [] })), 409);
  // Re-reviewing an unchanged head is pointless.
  assert.equal(status(() => core.finalReviewCheck(task, { headSha: sha(9), ...CLEAN })), 409);
  // Completion: the user's gate needs the current target HEAD to be the reviewed one.
  assert.equal(status(() => core.completeTask(cwd, task.id, task.version)), 409, "no head given");
  assert.match(caught(() => core.completeTask(cwd, task.id, task.version, { targetHead: sha(8) })).message, /新提交/);
  task = core.completeTask(cwd, task.id, task.version, { targetHead: sha(9) });
  assert.equal(task.status, "completed");
});

test("completion needs a passing final review; old tasks and tasks without a target are unaffected", (t) => {
  const cwd = temp(t);
  let task = allMerged(cwd, confirmed(cwd));
  assert.match(caught(() => core.completeTask(cwd, task.id, task.version, { targetHead: sha(9) })).message, /整体审查/);
  assert.equal(status(() => core.completeTask(cwd, task.id, task.version, { targetHead: sha(9) })), 409);
  // fix_then_complete is not a pass either.
  task = round(cwd, task, "fix_then_complete", sha(9), "final-1");
  assert.equal(status(() => core.completeTask(cwd, task.id, task.version, { targetHead: sha(9) })), 409);
  // A task confirmed before the final review existed completes as before.
  const old = rewrite(cwd, task.id, (raw) => { const next = { ...raw }; delete next.finalReview; return next; });
  assert.equal(core.completeTask(cwd, old.id, old.version).status, "completed");
  const loose = allMerged(cwd, confirmed(cwd, { target: false }));
  assert.equal(core.completeTask(cwd, loose.id, loose.version).status, "completed");
});

test("cannot_complete blocks the task at once; a blocked task takes no review, fix spec or completion", (t) => {
  const cwd = temp(t);
  let task = allMerged(cwd, confirmed(cwd));
  task = round(cwd, task, "cannot_complete", sha(9), "final-1", [{ id: "c1", severity: "critical", text: "missing feature" }]);
  assert.equal(task.status, "blocked");
  assert.match(task.finalReview.blockedReason, /不可完成/);
  assert.equal(task.stage, "review");
  assert.equal(status(() => core.finalReviewCheck(task, { headSha: sha(10), ...CLEAN })), 409);
  assert.equal(status(() => core.addFixSpec(cwd, task.id, task.version, FIX)), 409);
  assert.equal(status(() => core.completeTask(cwd, task.id, task.version, { targetHead: sha(9) })), 400);
  // Blocked stays blocked across other saves.
  task = core.setChecks(cwd, task.id, task.version, { ...CHECKS, baseline: ["false"] });
  assert.equal(task.status, "blocked");
});

test("fix_then_complete allows one fix spec (kind fix, depends on all, highest door, full gates), then a second failure blocks", (t) => {
  const cwd = temp(t);
  let task = allMerged(cwd, confirmed(cwd));
  assert.equal(status(() => core.addFixSpec(cwd, task.id, task.version, FIX)), 409, "no fix_then_complete verdict yet");
  task = round(cwd, task, "fix_then_complete", sha(9), "final-1", [{ id: "i1", severity: "important", text: "glue missing" }]);
  assert.equal(task.status, "review");
  // Validated like a plan spec.
  for (const bad of [{ ...FIX, reason: "" }, { ...FIX, reason: "x".repeat(501) }, { ...FIX, acceptance: [] }, { ...FIX, testCases: [] }, { ...FIX, title: "" }, { ...FIX, testCases: [{ ...FIX.testCases[0], acceptance: 3 }] }, { ...FIX, extra: 1 }]) {
    assert.equal(status(() => core.addFixSpec(cwd, task.id, task.version, bad)), 400, JSON.stringify(bad));
  }
  assert.equal(status(() => core.addFixSpec(cwd, task.id, "stale", FIX)), 409);
  task = core.addFixSpec(cwd, task.id, task.version, FIX);
  const fix = specOf(task, "final-fix");
  assert.equal(fix.kind, "fix");
  assert.equal(fix.status, "pending");
  assert.deepEqual(fix.dependsOn, ["alpha", "beta"]);
  assert.equal(fix.door, "one-way", "beta is one-way");
  assert.equal(fix.doorSetBy, "ai");
  assert.deepEqual(fix.checklist.map((item) => item.text), ["集成正确"]);
  assert.equal(fix.testCases.length, 1);
  assert.equal(task.finalReview.fixSpecId, "final-fix");
  assert.equal(task.status, "in_progress");
  // A user-visible decision names the fix spec and why.
  const decision = task.decisions.at(-1);
  assert.deepEqual([decision.kind, decision.by, decision.specId], ["fix-spec", "agent", "final-fix"]);
  assert.match(decision.detail, /修复整体审查问题/);
  assert.match(decision.detail, /集成缺失/);
  assert.ok(existsSync(join(cwd, "dev-tasks", task.id, "specs", "final-fix", "spec.md")));
  assert.match(readFileSync(join(cwd, "dev-tasks", task.id, "specs", "final-fix", "spec.md"), "utf8"), /修复跨子 Spec 的集成问题/);
  // Full gates: a fix spec still needs its test gate before merging.
  assert.ok(core.canMerge(task, "final-fix", { targetClean: true, currentBranch: "main", headSha: sha(5) }).some((item) => item.includes("测试关卡")));
  // Only one fix spec.
  assert.equal(status(() => core.addFixSpec(cwd, task.id, task.version, FIX)), 409);
  // The second review waits for the fix spec to merge.
  assert.equal(status(() => core.finalReviewCheck(task, { headSha: sha(10), ...CLEAN })), 409);
  task = allMerged(cwd, task);
  assert.equal(status(() => core.finalReviewCheck(task, { headSha: sha(9), ...CLEAN })), 409, "no new commit since the last review");
  task = round(cwd, task, "fix_then_complete", sha(10), "final-2");
  assert.equal(task.status, "blocked");
  assert.match(task.finalReview.blockedReason, /第二次/);
  assert.deepEqual(task.finalReview.rounds.map((item) => item.round), [1, 2]);
});

test("a passing second review after the fix lets the user complete at that head", (t) => {
  const cwd = temp(t);
  let task = round(cwd, allMerged(cwd, confirmed(cwd)), "fix_then_complete", sha(9), "final-1");
  task = allMerged(cwd, core.addFixSpec(cwd, task.id, task.version, FIX));
  task = round(cwd, task, "can_complete", sha(10), "final-2");
  assert.equal(task.status, "review");
  assert.equal(core.completeTask(cwd, task.id, task.version, { targetHead: sha(10) }).status, "completed");
});

test("plan specs cannot take the fix spec ids", () => {
  const plan = (specs) => ({ schemaVersion: 1, size: "full", specs, conflicts: [], docs: [], checks: CHECKS });
  for (const id of ["final-fix", "final-fix-2"]) assert.ok(core.validatePlan(plan([spec("alpha"), spec(id)])).some((item) => item.includes(id) && item.includes("保留")), id);
  assert.deepEqual(core.validatePlan(plan([spec("alpha"), spec("fix"), spec("final-fixes")])), []);
});

test("a lost final review job is marked interrupted; a running one counts against the budget and is stopped by cancel", (t) => {
  const cwd = temp(t);
  let task = allMerged(cwd, confirmed(cwd));
  task = core.finalReviewDispatched(cwd, task.id, task.version, { jobId: "final-1", headSha: sha(9), ...CLEAN });
  assert.deepEqual(runningJobs(task), ["final-1"]);
  assert.equal(budgetTurns({ ...task, budget: { maxCalls: 10, maxCost: null }, usage: { calls: 0 } }), 5);
  const ended = core.finalReviewJobEnded(cwd, task.id, task.version, { jobId: "final-1", status: "completed" });
  assert.equal(onlyJobEnds(task, ended), true, "a final review job's end is a job end");
  task = rewrite(cwd, task.id, (raw) => ({ ...raw, finalReview: { ...raw.finalReview, job: { ...raw.finalReview.job, status: "running" } } }));
  assert.equal(core.markInterrupted(cwd, task.id, ["final-1"]).finalReview.job.status, "running");
  task = core.markInterrupted(cwd, task.id, []);
  assert.equal(task.finalReview.job.status, "interrupted");
  // A job that was running when the task was cancelled still settles.
  task = rewrite(cwd, task.id, (raw) => ({ ...raw, finalReview: { ...raw.finalReview, job: { ...raw.finalReview.job, status: "running" } } }));
  task = core.cancelTask(cwd, task.id, task.version);
  task = core.finalReviewJobEnded(cwd, task.id, task.version, { jobId: "final-1", status: "cancelled" });
  assert.equal(task.finalReview.job.status, "cancelled");
});

test("a confirmed revision starts a new review cycle: a blocked task unblocks, a merged fix spec stays, an unmerged one is dropped", (t) => {
  const cwd = temp(t);
  const specs = [spec("alpha"), spec("beta", { dependsOn: ["alpha"] })];
  let task = round(cwd, allMerged(cwd, confirmed(cwd, { specs })), "fix_then_complete", sha(9), "final-1");
  task = allMerged(cwd, core.addFixSpec(cwd, task.id, task.version, FIX));
  task = round(cwd, task, "cannot_complete", sha(10), "final-2");
  assert.equal(task.status, "blocked");
  let draft = core.startRevision(cwd, task.id, task.version);
  draft = reviewed(cwd, draft, [...specs, spec("gamma", { dependsOn: ["beta"] })]);
  ({ task } = core.confirmRevision(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: {}, rulings: {} }));
  assert.equal(task.status, "in_progress");
  assert.equal(specOf(task, "final-fix").status, "merged", "the merged fix spec stays part of the task");
  assert.equal(specOf(task, "final-fix").kind, "fix");
  assert.equal(task.finalReview.cycleStart, 3);
  assert.equal(task.finalReview.blockedReason, undefined);
  assert.equal(task.finalReview.fixSpecId, undefined);
  assert.equal(task.finalReview.rounds.length, 2, "earlier rounds stay as history");
  // The new cycle allows its own review rounds and fix spec.
  task = allMerged(cwd, task);
  task = round(cwd, task, "fix_then_complete", sha(11), "final-3");
  assert.equal(task.status, "review");
  task = core.addFixSpec(cwd, task.id, task.version, FIX);
  assert.equal(task.finalReview.fixSpecId, "final-fix-2");
  // An unmerged fix spec does not survive a revision.
  draft = core.startRevision(cwd, task.id, task.version);
  draft = reviewed(cwd, draft, [...specs, spec("gamma", { dependsOn: ["beta"] })]);
  ({ task } = core.confirmRevision(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: {}, rulings: {} }));
  assert.equal(specOf(task, "final-fix-2").status, "dropped");
});

test("a docs code review with no changed paths is refused", (t) => {
  const cwd = temp(t);
  const draft = reviewed(cwd, core.startDraft(cwd, { title: "Docs", mainSession: session }), [spec("alpha"), spec("beta")], { docs: [{ path: "docs/a.md", change: "x" }] });
  let task = core.confirmDraft(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: {}, rulings: {}, targetBranch: "main", targetPath: cwd });
  task = rewrite(cwd, task.id, (raw) => ({ ...raw, specs: raw.specs.map((item) => item.id === "docs"
    ? { ...item, status: "implementing", worktree: { path: `${cwd}-wt`, branch: "dev-tasks/x/docs", baseSha: sha(1) }, jobs: [{ role: "implementer", phase: "implement", jobId: "impl-1", status: "completed", startedAt: at(1), endedAt: at(2) }] }
    : { ...done(item), status: "merged", merge: { commitSha: sha(3), hiddenRef: `refs/dev-tasks/${raw.id}/${item.id}`, mergedAt: at(1) } }) }));
  const error = caught(() => core.checkTransition(task, "docs", "dispatched", { role: "codeReviewer", phase: "code_review", jobId: "r", headSha: sha(4), changedFiles: [] }));
  assert.equal(error?.status, 409);
  assert.match(error.message, /没有任何改动/);
});

test("final review notices: cannot_complete / blocked → failed; the completed notice waits for a passing review", (t) => {
  const cwd = temp(t);
  rmSync(process.env.PI_WEB_NOTIFICATIONS_FILE, { force: true }); log._resetForTests(); _resetNotifyForTests();
  const mine = () => log.list().filter((entry) => entry.targetId === SESSION);
  const before = confirmed(cwd);
  let task = allMerged(cwd, before);
  notifyTaskChange(before, task, { cwd });
  assert.equal(mine().length, 0, "in review without a passing final review: no completed notice yet");
  const passed = round(cwd, task, "can_complete", sha(9), "final-1");
  notifyTaskChange(task, passed, { cwd });
  assert.deepEqual(mine().map((entry) => entry.event), ["completed"]);
  task = allMerged(cwd, confirmed(cwd));
  const blocked = round(cwd, task, "cannot_complete", sha(9), "final-2");
  notifyTaskChange(task, blocked, { cwd });
  const failed = mine().filter((entry) => entry.event === "failed");
  assert.equal(failed.length, 1);
  assert.match(failed[0].detail, /Final review/);
});

// ---- Tools ----

test("parseVerdict reads the final verdict from the last outermost object only", () => {
  const out = `先看 {"verdict":"can_complete","issues":[]} 再说\n{"verdict":"fix_then_complete","issues":[{"id":"a","severity":"important","text":"x","specId":"beta","nested":{"verdict":"can_complete"}}]}`;
  const verdict = parseVerdict(out, "final");
  assert.equal(verdict.verdict, "fix_then_complete");
  assert.deepEqual(verdict.issues, [{ id: "a", severity: "important", text: "x", specId: "beta" }]);
  assert.equal(parseVerdict(`{"verdict":"maybe","issues":[]}`, "final"), null);
  assert.equal(parseVerdict(`{"specAxis":"pass","standardsAxis":"pass"}`, "final"), null);
});

test("changedPaths keeps file names exactly (no trimming)", (t) => {
  const repo = temp(t);
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  git("init", "-q", "-b", "main"); git("config", "user.email", "d@e.f"); git("config", "user.name", "D"); git("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "a.txt"), "a\n"); git("add", "-A"); git("commit", "-qm", "a");
  const base = git("rev-parse", "HEAD").trim();
  writeFileSync(join(repo, " AGENTS.md"), "x\n"); git("add", "-A"); git("commit", "-qm", "b");
  assert.deepEqual(changedPaths(repo, base, "HEAD"), [" AGENTS.md"]);
});

const PROVIDER = "dev-tasks-final-fixture";
const TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"];
async function harness(t, { big = false } = {}) {
  const dir = temp(t);
  const agentDir = join(dir, "agent"), repo = join(dir, "repo");
  mkdirSync(agentDir); mkdirSync(repo);
  const previous = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; });
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q", "-b", "main"); git("config", "user.email", "d@e.f"); git("config", "user.name", "D"); git("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "AGENTS.md"), "rules\n");
  git("add", "-A"); git("commit", "-qm", "init");
  const base = git("rev-parse", "HEAD");
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ provider: PROVIDER, models: [{ id: "main-model", contextWindow: 100000, maxTokens: 4096, reasoning: true }, { id: "strong", contextWindow: 100000, maxTokens: 4096, reasoning: true }] });
  modelRuntime.registerNativeProvider(faux.provider);
  const replies = [];
  faux.setResponses(Array.from({ length: 50 }, () => () => (replies.shift() ?? (() => fauxAssistantMessage("done")))()));
  const ctx = { cwd: repo, model: faux.getModel("main-model"), thinkingLevel: "low", ui: {}, mode: "rpc",
    modelRegistry: { find: (provider, id) => provider === PROVIDER ? faux.getModel(id) : undefined } };
  const run = new PiSubagentRuntime(SESSION, { allowedTools: () => TOOLS, createChild: (options) => createPiSubagentChild(options, { modelRuntime }) });
  t.after(() => run.dispose());
  const tools = new Map();
  createDevTasksExtension(run, () => SESSION).factory({ on() {}, registerTool: (tool) => tools.set(tool.name, tool) });
  const call = async (name, input) => (await tools.get(name).execute("call", input, undefined, () => {}, ctx)).details;
  // A small task whose spec landed one commit on main.
  let task = confirmed(repo, { specs: [spec("alpha")] });
  writeFileSync(join(repo, "alpha.txt"), big ? "alpha line of a large change\n".repeat(200000) : "alpha\n");
  git("add", "alpha.txt"); git("commit", "-qm", `feat: alpha\n\nDev-Task: ${task.id}/alpha`);
  const head = git("rev-parse", "HEAD");
  // The spec is left merging (nothing ticked by hand); the real `merged` transition ticks it and moves
  // the task to review.
  task = rewrite(repo, task.id, (raw) => ({ ...raw, roles: { ...raw.roles, finalReviewer: { provider: PROVIDER, model: "strong", thinkingLevel: "high" } },
    specs: raw.specs.map((item) => ({ ...item, status: "merging", baseSha: base })) }));
  assert.equal(task.specs[0].checklist.some((item) => item.done), false);
  task = core.transition(repo, task.id, task.version, "alpha", "merged", { commitSha: head, hiddenRef: `refs/dev-tasks/${task.id}/alpha` });
  assert.deepEqual([task.status, task.stage, task.specs[0].checklist.every((item) => item.done)], ["review", "review", true]);
  return { repo, git, run, call, task, head, base, replies };
}

test("dev_task_final_review runs the final reviewer read-only on the target with the inputs as files; the record comes from its own output", async (t) => {
  const h = await harness(t);
  const started = await h.call("dev_task_final_review", { taskId: h.task.id });
  assert.ok(started.job?.id, JSON.stringify(started));
  const child = h.run.get(started.job.id);
  assert.equal(child.cwd, h.repo);
  assert.equal(child.model, "strong");
  assert.ok(child.tools.every((tool) => ["read", "grep", "find", "ls", "dev_task_submit_review"].includes(tool)), JSON.stringify(child.tools));
  assert.match(child.task, /requirements\.md/);
  assert.match(child.task, /specs\/alpha\/spec\.md/);
  assert.match(child.task, /AGENTS\.md/);
  assert.match(child.task, /can_complete/);
  assert.ok(existsSync(started.diff));
  assert.match(readFileSync(started.diff, "utf8"), /alpha\.txt/);
  assert.equal(core.show(h.repo, h.task.id).finalReview.job.headSha, h.head);
  // Reviewer answers; the main agent's result is ignored.
  h.replies.push(() => fauxAssistantMessage(`看完了。\n{"verdict":"can_complete","issues":[{"id":"m1","severity":"minor","text":"typo","specId":"alpha"}]}`));
  await h.run.result(started.job.id, 30);
  const recorded = await h.call("dev_task_final_review_record", { taskId: h.task.id, version: core.show(h.repo, h.task.id).version, result: { verdict: "cannot_complete" } });
  assert.equal(recorded.verdict.verdict, "can_complete");
  assert.ok(recorded.ignoredResult);
  const task = core.show(h.repo, h.task.id);
  assert.equal(task.finalReview.rounds[0].reviewedHead, h.head);
  assert.equal(task.finalReview.rounds[0].counts.minor, 1);
  assert.equal(task.usage.byRole.finalReviewer.calls >= 1, true);
  // A later commit on the target needs a new review before completion.
  assert.equal(core.completeTask(h.repo, task.id, task.version, { targetHead: h.head }).status, "completed");
});

test("an unparsable or truncated final review output is refused (409) and asks for a re-run", async (t) => {
  const h = await harness(t);
  let started = await h.call("dev_task_final_review", { taskId: h.task.id });
  h.replies.push(() => fauxAssistantMessage("I think it is fine."));
  await h.run.result(started.job.id, 30);
  await assert.rejects(h.call("dev_task_final_review_record", { taskId: h.task.id, version: core.show(h.repo, h.task.id).version }), /409[\s\S]*dev_task_final_review/);
  started = await h.call("dev_task_final_review", { taskId: h.task.id });
  h.replies.push(() => fauxAssistantMessage(`{"verdict":"can_complete","issues":[]}\n${"x".repeat(40000)}`));
  assert.equal((await h.run.result(started.job.id, 30)).truncated, true);
  await assert.rejects(h.call("dev_task_final_review_record", { taskId: h.task.id, version: core.show(h.repo, h.task.id).version }), /409[\s\S]*截断/);
  assert.deepEqual(core.show(h.repo, h.task.id).finalReview.rounds, []);
});

test("I2: a parsable verdict cannot be discarded by dispatching the final review again; an unusable output may be re-run", async (t) => {
  const h = await harness(t);
  let started = await h.call("dev_task_final_review", { taskId: h.task.id });
  h.replies.push(() => fauxAssistantMessage(`{"verdict":"cannot_complete","issues":[{"id":"c1","severity":"critical","text":"broken"}]}`));
  await h.run.result(started.job.id, 30);
  // The main agent read the failing verdict and tries to run the reviewer again instead of recording it.
  await assert.rejects(h.call("dev_task_final_review", { taskId: h.task.id }), /409[\s\S]*上一次整体审查的结果还没有记录/);
  const status = await h.call("dev_task_status", { taskId: h.task.id });
  assert.match(status.final, /dev_task_final_review_record/);
  const recorded = await h.call("dev_task_final_review_record", { taskId: h.task.id, version: core.show(h.repo, h.task.id).version });
  assert.equal(recorded.verdict.verdict, "cannot_complete");
  assert.equal(core.show(h.repo, h.task.id).status, "blocked");

  const other = await harness(t);
  started = await other.call("dev_task_final_review", { taskId: other.task.id });
  other.replies.push(() => fauxAssistantMessage("No JSON here."));
  await other.run.result(started.job.id, 30);
  await assert.rejects(other.call("dev_task_final_review_record", { taskId: other.task.id, version: core.show(other.repo, other.task.id).version }), /409[\s\S]*标记为无法使用/);
  let task = core.show(other.repo, other.task.id);
  assert.deepEqual([task.finalReview.job.unusable, task.finalReview.unusable], [true, 1]);
  assert.match((await other.call("dev_task_status", { taskId: other.task.id })).final, /重新 dev_task_final_review/);
  started = await other.call("dev_task_final_review", { taskId: other.task.id });
  other.replies.push(() => fauxAssistantMessage(`{"verdict":"can_complete","issues":[]}`));
  await other.run.result(started.job.id, 30);
  task = core.show(other.repo, other.task.id);
  const done = await other.call("dev_task_final_review_record", { taskId: other.task.id, version: task.version });
  assert.equal(done.verdict.verdict, "can_complete");
});

test("dev_task_add_fix_spec adds the fix spec after fix_then_complete", async (t) => {
  const h = await harness(t);
  const started = await h.call("dev_task_final_review", { taskId: h.task.id });
  h.replies.push(() => fauxAssistantMessage(`{"verdict":"fix_then_complete","issues":[{"id":"i1","severity":"important","text":"glue"}]}`));
  await h.run.result(started.job.id, 30);
  const recorded = await h.call("dev_task_final_review_record", { taskId: h.task.id, version: core.show(h.repo, h.task.id).version });
  assert.match(recorded.next, /dev_task_add_fix_spec/);
  const added = await h.call("dev_task_add_fix_spec", { taskId: h.task.id, version: core.show(h.repo, h.task.id).version, ...FIX });
  assert.equal(added.task.specs.find((item) => item.id === "final-fix").status, "pending");
  assert.match(added.next, /dev_task_spec_prepare/);
});

// ---- Fix round 1 ----

test("C1: the block lives in finalReview: re-ticking a merged spec (agent or user) never lifts it", (t) => {
  const cwd = temp(t);
  let task = round(cwd, allMerged(cwd, confirmed(cwd)), "cannot_complete", sha(9), "final-1");
  assert.equal(task.status, "blocked");
  const alpha = specOf(task, "alpha");
  const untick = alpha.checklist.map((item) => ({ ...item, done: false }));
  // An agent cannot untick a merged spec at all (the server ticked it at the merge).
  assert.equal(status(() => core.updateSpec(cwd, task.id, task.version, "alpha", { checklist: untick }, "agent")), 409);
  task = core.updateSpec(cwd, task.id, task.version, "alpha", { checklist: alpha.checklist }, "agent");
  assert.equal(task.status, "blocked", "agent re-tick");
  task = core.updateSpec(cwd, task.id, task.version, "alpha", { checklist: untick }, "user");
  assert.equal(task.status, "blocked", "user untick");
  task = core.updateSpec(cwd, task.id, task.version, "alpha", { checklist: alpha.checklist }, "user");
  assert.equal(task.status, "blocked", "user re-tick");
  // Even a status forced back to review by hand keeps refusing every agent path and completion.
  task = rewrite(cwd, task.id, (raw) => ({ ...raw, status: "review" }));
  assert.equal(status(() => core.finalReviewCheck(task, { headSha: sha(10), ...CLEAN })), 409);
  assert.equal(status(() => core.finalReviewDispatched(cwd, task.id, task.version, { jobId: "final-2", headSha: sha(10), ...CLEAN })), 409);
  assert.equal(status(() => core.addFixSpec(cwd, task.id, task.version, FIX)), 409);
  assert.equal(status(() => core.completeTask(cwd, task.id, task.version, { targetHead: sha(9) })), 409);
  assert.equal(status(() => core.completeTask(cwd, task.id, task.version, { targetHead: sha(10) })), 409);
  assert.equal(core.finalReviewGate(task, sha(9)).length > 0, true);
});

test("I2: the final review needs a clean target on the locked branch", (t) => {
  const cwd = temp(t);
  const task = allMerged(cwd, confirmed(cwd));
  assert.match(caught(() => core.finalReviewCheck(task, { headSha: sha(9), targetClean: false, currentBranch: "main", dirty: ["a.txt"] })).message, /未提交[\s\S]*a\.txt/);
  assert.equal(status(() => core.finalReviewCheck(task, { headSha: sha(9), targetClean: false, currentBranch: "main" })), 409);
  assert.match(caught(() => core.finalReviewCheck(task, { headSha: sha(9), targetClean: true, currentBranch: "feature" })).message, /feature/);
  assert.equal(status(() => core.finalReviewDispatched(cwd, task.id, task.version, { jobId: "f", headSha: sha(9) })), 409, "unobserved target");
});

test("I3: the user may accept a blocked final review at the current target HEAD; a later commit needs a new acceptance", (t) => {
  const cwd = temp(t);
  let task = allMerged(cwd, confirmed(cwd));
  assert.equal(status(() => core.acceptFinalReview(cwd, task.id, task.version, { reason: "ok", targetHead: sha(9) })), 409, "not blocked");
  task = round(cwd, task, "cannot_complete", sha(9), "final-1");
  for (const reason of [undefined, "", " ", "x".repeat(501)]) assert.equal(status(() => core.acceptFinalReview(cwd, task.id, task.version, { reason, targetHead: sha(9) })), 400, String(reason));
  assert.equal(status(() => core.acceptFinalReview(cwd, task.id, task.version, { reason: "known limitation", targetHead: "nope" })), 400);
  task = core.acceptFinalReview(cwd, task.id, task.version, { reason: "known limitation", targetHead: sha(9) });
  assert.equal(task.status, "review");
  assert.equal(task.finalReview.blockedReason, undefined);
  assert.deepEqual([task.finalReview.acceptedBy, task.finalReview.acceptedHead], ["user", sha(9)]);
  const decision = task.decisions.at(-1);
  assert.deepEqual([decision.kind, decision.by], ["accept", "user"]);
  assert.match(decision.detail, /known limitation/);
  // Agents cannot review or add fixes over the user's acceptance.
  assert.equal(status(() => core.finalReviewCheck(task, { headSha: sha(10), ...CLEAN })), 409);
  assert.equal(status(() => core.completeTask(cwd, task.id, task.version, { targetHead: sha(10) })), 409, "a commit after acceptance");
  task = core.acceptFinalReview(cwd, task.id, task.version, { reason: "still fine", targetHead: sha(10) });
  assert.equal(core.completeTask(cwd, task.id, task.version, { targetHead: sha(10) }).status, "completed");
});

test("I3: a revision's new cycle clears an acceptance too", (t) => {
  const cwd = temp(t);
  const specs = [spec("alpha"), spec("beta", { dependsOn: ["alpha"] })];
  let task = round(cwd, allMerged(cwd, confirmed(cwd, { specs })), "cannot_complete", sha(9), "final-1");
  task = core.acceptFinalReview(cwd, task.id, task.version, { reason: "fine", targetHead: sha(9) });
  let draft = core.startRevision(cwd, task.id, task.version);
  draft = reviewed(cwd, draft, specs);
  ({ task } = core.confirmRevision(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: {}, rulings: {} }));
  assert.equal(task.finalReview.acceptedHead, undefined);
  assert.equal(status(() => core.completeTask(cwd, task.id, task.version, { targetHead: sha(9) })), 409);
});

test("(a) completion reads the target HEAD inside the task lock (a callback), once", (t) => {
  const cwd = temp(t);
  let task = round(cwd, allMerged(cwd, confirmed(cwd)), "can_complete", sha(9), "final-1");
  let calls = 0;
  // HEAD moved between the caller's first look and the locked step: refused.
  assert.equal(status(() => core.completeTask(cwd, task.id, task.version, { targetHead: () => { calls++; return sha(10); } })), 409);
  assert.equal(calls, 1);
  task = core.completeTask(cwd, task.id, task.version, { targetHead: () => { calls++; return sha(9); } });
  assert.equal(task.status, "completed");
  assert.equal(calls, 2);
});

test("(b) a fix spec whose merge landed no commit may be reviewed again at the same HEAD", (t) => {
  const cwd = temp(t);
  let task = round(cwd, allMerged(cwd, confirmed(cwd)), "fix_then_complete", sha(9), "final-1");
  task = core.addFixSpec(cwd, task.id, task.version, FIX);
  task = rewrite(cwd, task.id, (raw) => ({ ...raw, status: "review", specs: raw.specs.map((item) => item.id === "final-fix"
    ? { ...done(item), status: "merged", merge: { commitSha: sha(9), hiddenRef: `refs/dev-tasks/${raw.id}/final-fix`, mergedAt: new Date(Date.now() + 1000).toISOString(), note: "子 Spec 没有需要合并的改动" } } : item) }));
  core.finalReviewCheck(task, { headSha: sha(9), ...CLEAN });
});

test("(e) spec jobs never take the final review role or phase", (t) => {
  const cwd = temp(t);
  const task = confirmed(cwd);
  for (const job of [{ role: "finalReviewer", phase: "code_review" }, { role: "codeReviewer", phase: "final_review" }]) {
    const raw = JSON.parse(readFileSync(taskFile(cwd, task.id), "utf8"));
    raw.specs[0].jobs = [{ ...job, jobId: "j", status: "completed", startedAt: at(1) }];
    writeFileSync(taskFile(cwd, task.id), JSON.stringify(raw));
    assert.equal(status(() => core.show(cwd, task.id)), 400, JSON.stringify(job));
  }
});

test("I3: accept-final-review is the user's alone: not in the Pi tools or the CLI", () => {
  const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8");
  for (const file of ["./dev-tasks-pipeline-tools.ts", "./dev-tasks-extension.ts", "../server/dev-tasks/cli.cjs"]) {
    assert.doesNotMatch(read(file), /acceptFinalReview|accept-final-review/, file);
  }
});

test("I2: the tool refuses a dirty target or another branch (409) before spawning", async (t) => {
  const h = await harness(t);
  writeFileSync(join(h.repo, "AGENTS.md"), "edited\n");
  await assert.rejects(h.call("dev_task_final_review", { taskId: h.task.id }), /409[\s\S]*AGENTS\.md/);
  h.git("checkout", "-q", "--", "AGENTS.md");
  h.git("checkout", "-q", "-b", "elsewhere");
  await assert.rejects(h.call("dev_task_final_review", { taskId: h.task.id }), /elsewhere/);
  assert.equal(core.show(h.repo, h.task.id).finalReview.job, null, "nothing spawned");
});

test("(d) a truncated whole-task diff package tells the reviewer to read commit by commit", async (t) => {
  const h = await harness(t, { big: true });
  const started = await h.call("dev_task_final_review", { taskId: h.task.id });
  assert.equal(started.diffTruncated, true);
  assert.match(h.run.get(started.job.id).task, /截断[\s\S]*逐个提交/);
});

test("a can_complete verdict with a critical issue counts as fix_then_complete", (t) => {
  const cwd = temp(t);
  const task = allMerged(cwd, confirmed(cwd));
  const recorded = round(cwd, task, "can_complete", sha(9), "final-1", [{ id: "c1", severity: "critical", text: "broken", file: "a.ts", line: 1 }]);
  assert.equal(recorded.finalReview.rounds.at(-1).verdict, "fix_then_complete");
});
