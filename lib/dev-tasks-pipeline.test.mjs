import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";

const require = createRequire(import.meta.url);
const core = require("../server/dev-tasks/index.cjs");

const temp = (t) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-dev-tasks-pipeline-"))); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const caught = (fn) => { try { fn(); } catch (error) { return error; } return null; };
const status = (fn) => caught(fn)?.status ?? null;
const session = { engine: "pi", id: "abc-123" };
const sha = (n) => String(n).repeat(40).slice(0, 40);

function spec(id, overrides = {}) {
  return {
    id, title: `Spec ${id}`, position: "part", goal: "goal", scope: "scope", acceptance: ["works"], steps: ["do"],
    files: [{ path: `lib/${id}.ts`, action: "create" }, { path: `lib/${id}.test.mjs`, action: "test" }],
    interfaces: { consumes: [], produces: [`${id}()`] }, constraints: [], reviewFocus: [], door: "two-way", doorReason: "why", dependsOn: [],
    testCases: [{ id: "t1", acceptance: 0, given: "a", when: "b", then: "c", kind: "unit", file: `lib/${id}.test.mjs` }],
    ...overrides,
  };
}
const CHECKS = { baseline: ["npm run lint"], test: "node --test {files}", postMerge: ["npm test"] };
// alpha (two-way), beta (one-way, depends on alpha), confirmed against branch main.
function confirmed(cwd, { target = true, checks = true } = {}) {
  let draft = core.startDraft(cwd, { title: "Pipeline", mainSession: session });
  draft = core.setDraftState(cwd, draft.id, draft.version, "planning");
  draft = core.setDraftState(cwd, draft.id, draft.version, "reviewing");
  const plan = { schemaVersion: 1, size: "full", specs: [spec("alpha"), spec("beta", { door: "one-way", dependsOn: ["alpha"] })], conflicts: [], docs: [], ...(checks ? { checks: CHECKS } : {}) };
  writeFileSync(join(cwd, "dev-tasks", "drafts", draft.id, "plan.json"), JSON.stringify(plan));
  draft = core.recordReview(cwd, draft.id, draft.version, { round: 1, verdicts: [], issues: [] });
  draft = core.planReady(cwd, draft.id, draft.version).draft;
  return core.confirmDraft(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: { beta: true }, rulings: {}, ...(target ? { targetBranch: "main", targetPath: cwd } : {}) });
}
const wt = (cwd, specId) => ({ worktree: { path: `${cwd}-worktrees/${specId}`, branch: `dev-tasks/x/${specId}`, baseSha: sha(1) } });
const specOf = (task, id) => task.specs.find((item) => item.id === id);
const pass = { specAxis: "pass", standardsAxis: "pass", issues: [] };
// The commit the green check passed on and the code reviews reviewed (test shorthand).
const GREEN = sha(9);
const green = { greenSha: GREEN, greenLog: "checks/9-green.log", exit: 0 };
/**
 * core.transition, except that a code review dispatched without `headSha` first records a green
 * check on GREEN (when the spec has none) and reviews that commit.
 */
function transition(cwd, id, version, specId, event, data) {
  if (event === "dispatched" && data?.phase === "code_review" && data.headSha === undefined) {
    const current = core.show(cwd, id);
    const ready = current.version === version && !specOf(current, specId).green ? core.transition(cwd, id, version, specId, "green_verified", green).version : version;
    return core.transition(cwd, id, ready, specId, event, { ...data, headSha: GREEN });
  }
  return core.transition(cwd, id, version, specId, event, data);
}

// Drives one spec from pending to the end of its first passing code review.
function throughReview(cwd, task, specId) {
  const step = (event, data) => { task = transition(cwd, task.id, task.version, specId, event, data); return task; };
  step("prepare_started");
  step("prepared", wt(cwd, specId));
  step("dispatched", { role: "implementer", phase: "tests", jobId: `${specId}-tests` });
  step("job_ended", { jobId: `${specId}-tests`, status: "completed" });
  step("red_verified", { redSha: sha(2), redExit: 1, redLog: "checks/1-test.log" });
  step("dispatched", { role: "codeReviewer", phase: "test_review", jobId: `${specId}-tr` });
  step("job_ended", { jobId: `${specId}-tr`, status: "completed" });
  step("test_review_recorded", { passed: true });
  step("dispatched", { role: "implementer", phase: "implement", jobId: `${specId}-impl` });
  step("job_ended", { jobId: `${specId}-impl`, status: "completed" });
  step("dispatched", { role: "codeReviewer", phase: "code_review", jobId: `${specId}-cr` });
  step("job_ended", { jobId: `${specId}-cr`, status: "completed" });
  return step("code_review_recorded", { jobId: `${specId}-cr`, ...pass });
}

test("confirm records the target branch/path and new spec fields default", (t) => {
  const cwd = temp(t);
  const task = confirmed(cwd);
  assert.equal(task.targetBranch, "main");
  assert.equal(task.targetPath, cwd);
  assert.deepEqual(task.checks, { baseline: ["npm run lint"], test: "node --test {files}", postMerge: ["npm test"] });
  const alpha = specOf(task, "alpha");
  assert.equal(alpha.status, "pending");
  assert.deepEqual([alpha.worktree, alpha.jobs, alpha.testGate, alpha.reviews, alpha.fixRounds, alpha.merge, alpha.checksLog], [null, [], null, [], 0, null, []]);
});

test("illegal transitions are 400", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  for (const [event, data] of [["prepared", {}], ["red_verified", { redSha: sha(2), redExit: 1, redLog: "x" }], ["merge_started", { targetClean: true, currentBranch: "main", headSha: GREEN }], ["merged", { commitSha: sha(3), hiddenRef: "refs/dev-tasks/x/alpha" }], ["code_review_recorded", pass], ["bogus", {}]]) {
    assert.equal(status(() => transition(cwd, task.id, task.version, "alpha", event, data)), 400, event);
  }
  // Implementation cannot be dispatched before the test gate, nor with the wrong role.
  task = transition(cwd, task.id, task.version, "alpha", "prepare_started");
  assert.equal(status(() => transition(cwd, task.id, task.version, "alpha", "prepared", { worktree: null })), 400, "a full-size spec needs a worktree");
  task = transition(cwd, task.id, task.version, "alpha", "prepared", wt(cwd, "alpha"));
  assert.equal(status(() => transition(cwd, task.id, task.version, "alpha", "dispatched", { role: "implementer", phase: "implement", jobId: "j1" })), 400);
  assert.equal(status(() => transition(cwd, task.id, task.version, "alpha", "dispatched", { role: "codeReviewer", phase: "tests", jobId: "j1" })), 400);
  // A red check that exited 0 is not red.
  task = transition(cwd, task.id, task.version, "alpha", "dispatched", { role: "implementer", phase: "tests", jobId: "j1" });
  assert.equal(status(() => transition(cwd, task.id, task.version, "alpha", "red_verified", { redSha: sha(2), redExit: 0, redLog: "x" })), 400);
  // Users' decisions are not transition events.
  assert.equal(status(() => transition(cwd, task.id, task.version, "alpha", "approved", {})), 403);
  assert.equal(status(() => transition(cwd, task.id, task.version, "alpha", "rejected", { reason: "no" })), 403);
  // Stale versions conflict; the stored task is unchanged.
  assert.equal(status(() => transition(cwd, task.id, "0".repeat(64), "alpha", "interrupted", {})), 409);
  task = transition(cwd, task.id, task.version, "alpha", "interrupted", {});
  assert.equal(specOf(task, "alpha").status, "interrupted");
  assert.equal(specOf(task, "alpha").jobs[0].status, "interrupted");
  assert.equal(specOf(task, "alpha").interruptedFrom, "writing_tests");
});

test("a failing code review counts fix rounds and stops at review_failed", (t) => {
  const cwd = temp(t);
  let task = throughReview(cwd, confirmed(cwd), "alpha");
  assert.equal(specOf(task, "alpha").status, "ready_to_merge");
  // Reset to a failing loop on beta instead (alpha already passed).
  let beta = (event, data) => { task = transition(cwd, task.id, task.version, "beta", event, data); return specOf(task, "beta"); };
  beta("prepare_started"); beta("prepared", wt(cwd, "beta"));
  beta("dispatched", { role: "implementer", phase: "tests", jobId: "bt" }); beta("job_ended", { jobId: "bt", status: "completed" });
  beta("red_verified", { redSha: sha(2), redExit: 1, redLog: "l" });
  beta("dispatched", { role: "codeReviewer", phase: "test_review", jobId: "btr" }); beta("job_ended", { jobId: "btr", status: "completed" });
  beta("test_review_recorded", { passed: true });
  beta("dispatched", { role: "implementer", phase: "implement", jobId: "bi" }); beta("job_ended", { jobId: "bi", status: "completed" });
  const fail = { specAxis: "fail", standardsAxis: "pass", issues: [{ id: "c1", severity: "important", text: "missing case", file: "lib/beta.ts", line: 3 }] };
  for (let round = 1; round <= 5; round++) {
    beta("dispatched", { role: "codeReviewer", phase: "code_review", jobId: `r${round}` }); beta("job_ended", { jobId: `r${round}`, status: "completed" });
    const state = beta("code_review_recorded", { jobId: `r${round}`, ...fail });
    assert.deepEqual([state.status, state.fixRounds, state.reviews.at(-1).round], ["fixing", round, round]);
    beta("dispatched", { role: "implementer", phase: "fix", jobId: `f${round}` }); beta("job_ended", { jobId: `f${round}`, status: "completed" });
  }
  beta("dispatched", { role: "codeReviewer", phase: "code_review", jobId: "r6" }); beta("job_ended", { jobId: "r6", status: "completed" });
  const last = beta("code_review_recorded", { jobId: "r6", specAxis: "unknown", standardsAxis: "pass", issues: [] });
  assert.deepEqual([last.status, last.fixRounds, last.reviews.length], ["review_failed", 5, 6]);
});

test("canMerge lists every missing gate", (t) => {
  const cwd = temp(t);
  const fresh = confirmed(cwd);
  const ok = { targetClean: true, currentBranch: "main", headSha: GREEN };
  const missing = (task, specId, target = ok) => core.canMerge(task, specId, target);
  // Nothing done yet: no red test, no passing review, one-way door not approved, dependency unmerged.
  const beta = missing(fresh, "beta", { targetClean: false, currentBranch: "feature" });
  for (const pattern of [/红灯/, /代码审查/, /单向门/, /alpha/, /不干净|未提交/, /feature/]) assert.ok(beta.some((item) => pattern.test(item)), `${pattern} in ${beta.join(" | ")}`);
  assert.equal(beta.length, 6);
  // A red test without a passing test review is still a missing test gate.
  let task = fresh;
  const step = (specId, event, data) => { task = transition(cwd, task.id, task.version, specId, event, data); return task; };
  step("alpha", "prepare_started"); step("alpha", "prepared", wt(cwd, "alpha"));
  step("alpha", "dispatched", { role: "implementer", phase: "tests", jobId: "a1" }); step("alpha", "job_ended", { jobId: "a1", status: "completed" });
  step("alpha", "red_verified", { redSha: sha(2), redExit: 1, redLog: "l" });
  assert.ok(missing(task, "alpha").some((item) => /测试/.test(item)));
  step("alpha", "dispatched", { role: "codeReviewer", phase: "test_review", jobId: "atr" }); step("alpha", "job_ended", { jobId: "atr", status: "completed" });
  step("alpha", "test_review_recorded", { passed: true });
  assert.deepEqual(missing(task, "alpha").length, 1, "only the code review is missing");
  step("alpha", "dispatched", { role: "implementer", phase: "implement", jobId: "a2" }); step("alpha", "job_ended", { jobId: "a2", status: "completed" });
  step("alpha", "dispatched", { role: "codeReviewer", phase: "code_review", jobId: "a3" }); step("alpha", "job_ended", { jobId: "a3", status: "completed" });
  step("alpha", "code_review_recorded", { jobId: "a3", specAxis: "pass", standardsAxis: "fail", issues: [{ id: "s1", severity: "minor", text: "naming" }] });
  assert.ok(missing(task, "alpha").some((item) => /代码审查/.test(item)), "standards axis fail blocks");
  step("alpha", "dispatched", { role: "implementer", phase: "fix", jobId: "a4" }); step("alpha", "job_ended", { jobId: "a4", status: "completed" });
  step("alpha", "dispatched", { role: "codeReviewer", phase: "code_review", jobId: "a5" }); step("alpha", "job_ended", { jobId: "a5", status: "completed" });
  step("alpha", "code_review_recorded", { jobId: "a5", ...pass });
  assert.deepEqual(missing(task, "alpha"), []);
  assert.ok(missing(task, "alpha", { targetClean: true, currentBranch: "main2" }).some((item) => /main2/.test(item)));
  // merge_started enforces the gates (409 with the missing list) before entering merging.
  const refused = caught(() => transition(cwd, task.id, task.version, "alpha", "merge_started", { targetClean: false, currentBranch: "main", headSha: GREEN }));
  assert.equal(refused.status, 409);
  assert.match(refused.message, /未提交|不干净/);
  step("alpha", "merge_started", ok);
  assert.equal(specOf(task, "alpha").status, "merging");
  assert.equal(task.stage, "implementation", "beta has not reached review yet");
  step("alpha", "merged", { commitSha: sha(3), hiddenRef: `refs/dev-tasks/${task.id}/alpha` });
  assert.equal(specOf(task, "alpha").merge.commitSha, sha(3));
  // beta: dependency merged now; door approval still missing after a passing review.
  task = throughReview(cwd, task, "beta");
  assert.equal(specOf(task, "beta").status, "awaiting_approval");
  assert.deepEqual(missing(task, "beta").length, 1);
  assert.match(missing(task, "beta")[0], /单向门/);
});

test("approve/reject only via user functions record decisions", (t) => {
  const cwd = temp(t);
  let task = throughReview(cwd, confirmed(cwd), "alpha");
  task = transition(cwd, task.id, task.version, "alpha", "merge_started", { targetClean: true, currentBranch: "main", headSha: GREEN });
  task = transition(cwd, task.id, task.version, "alpha", "merged", { commitSha: sha(3), hiddenRef: "refs/dev-tasks/x/alpha" });
  task = throughReview(cwd, task, "beta");
  assert.equal(status(() => core.approveSpec(cwd, task.id, task.version, "alpha")), 400, "only a spec awaiting approval");
  assert.equal(status(() => core.rejectSpec(cwd, task.id, task.version, "beta", "  ")), 400, "a reason is required");
  const approved = core.approveSpec(cwd, task.id, task.version, "beta");
  assert.equal(specOf(approved, "beta").status, "ready_to_merge");
  const decision = approved.decisions.at(-1);
  assert.deepEqual([decision.kind, decision.specId, decision.by], ["approve", "beta", "user"]);
  assert.deepEqual(core.canMerge(approved, "beta", { targetClean: true, currentBranch: "main", headSha: GREEN }), []);
  const rejected = core.rejectSpec(cwd, approved.id, approved.version, "beta", "API shape is wrong");
  assert.equal(specOf(rejected, "beta").status, "rejected");
  const last = rejected.decisions.at(-1);
  assert.deepEqual([last.kind, last.specId, last.by, last.detail], ["reject", "beta", "user", "API shape is wrong"]);
  // The pipeline's own API cannot approve, and the CLI/extension surface has no approve.
  assert.equal(status(() => transition(cwd, rejected.id, rejected.version, "beta", "approved", {})), 403);
  // Agent spec updates cannot jump into pipeline statuses.
  assert.equal(status(() => core.updateSpec(cwd, rejected.id, rejected.version, "alpha", { status: "merged" }, "agent")), 400);
});

test("deriveStage follows spec statuses", () => {
  const task = (statuses, extra = {}) => ({ status: "in_progress", specs: statuses.map((value, i) => ({ id: `s${i}`, status: value, reviews: [] })), ...extra });
  assert.equal(core.deriveStage(task(["pending", "reviewing"])), "implementation");
  assert.equal(core.deriveStage(task(["implementing", "merged"])), "implementation");
  assert.equal(core.deriveStage(task(["reviewing", "ready_to_merge"])), "review");
  assert.equal(core.deriveStage(task(["fixing", "merged"])), "review");
  assert.equal(core.deriveStage(task(["awaiting_approval", "ready_to_merge"])), "merge");
  assert.equal(core.deriveStage(task(["merging", "merged"])), "merge");
  assert.equal(core.deriveStage(task(["merged", "completed"])), "review");
  assert.equal(core.deriveStage(task(["merged"], { status: "completed" })), "done");
  assert.equal(core.deriveStage(task(["in_progress", "completed"])), "implementation");
  assert.equal(core.deriveStage(task(["completed", "completed"])), "review");
});

test("phase-1 tasks without new fields still load", (t) => {
  const cwd = temp(t);
  const id = "2026-11-01-legacy-abcd1234";
  mkdirSync(join(cwd, "dev-tasks", id), { recursive: true });
  const now = new Date().toISOString();
  const legacy = {
    schemaVersion: 2, id, title: "Legacy", status: "in_progress", stage: "implementation", mainSession: session, size: "small",
    roles: { author: null, reviewer: null, implementer: null, codeReviewer: null },
    specs: [{ id: "only", title: "Only", door: "two-way", doorSetBy: "ai", dependsOn: [], status: "in_progress", steps: [{ id: "step-1", text: "do", status: "completed" }], checklist: [{ id: "acceptance-1", text: "works", done: false }], testCases: [] }],
    decisions: [{ at: now, kind: "confirm", detail: "用户确认方案", by: "user" }], createdAt: now, updatedAt: now,
  };
  writeFileSync(join(cwd, "dev-tasks", id, "task.json"), JSON.stringify(legacy, null, 2));
  writeFileSync(join(cwd, "dev-tasks", "SKILL.md"), "x");
  const loaded = core.show(cwd, id);
  assert.equal(loaded.targetBranch, undefined);
  assert.equal(loaded.checks, undefined);
  assert.equal(loaded.specs[0].status, "in_progress");
  assert.deepEqual(core.list(cwd).warnings, []);
  // Phase-1 flows keep working, and the saved stage is the derived one.
  const ticked = core.updateSpec(cwd, id, loaded.version, "only", { status: "completed", checklist: [{ id: "acceptance-1", text: "works", done: true }] }, "agent");
  assert.deepEqual([ticked.status, ticked.stage], ["review", "review"]);
  const done = core.completeTask(cwd, id, ticked.version);
  assert.deepEqual([done.status, done.stage], ["completed", "done"]);
  assert.equal(JSON.parse(readFileSync(join(cwd, "dev-tasks", id, "task.json"), "utf8")).stage, "done");
});

test("pipeline steps that need Git or checks refuse without them", (t) => {
  const cwd = temp(t);
  const plain = confirmed(cwd, { target: false });
  assert.equal(plain.targetBranch, undefined);
  const noGit = caught(() => transition(cwd, plain.id, plain.version, "alpha", "prepare_started"));
  assert.equal(noGit.status, 409);
  assert.match(noGit.message, /需要 Git 仓库/);
  assert.ok(core.canMerge(plain, "alpha", { targetClean: true, currentBranch: "main", headSha: GREEN }).some((item) => /需要 Git 仓库/.test(item)));
  const bare = confirmed(cwd, { checks: false });
  const noChecks = caught(() => transition(cwd, bare.id, bare.version, "alpha", "prepare_started"));
  assert.equal(noChecks.status, 409);
  assert.match(noChecks.message, /缺少检查命令/);
});

test("agents cannot set spec status on pipeline tasks, and dependencies must be merged", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  const alpha = specOf(task, "alpha");
  for (const value of ["completed", "in_progress", "pending"]) {
    const error = caught(() => core.updateSpec(cwd, task.id, task.version, "alpha", { status: value }, "agent"));
    assert.equal(error.status, 409, value);
    assert.match(error.message, /流水线/);
  }
  task = core.updateSpec(cwd, task.id, task.version, "alpha", { steps: alpha.steps.map((item) => ({ ...item, status: "completed" })), checklist: alpha.checklist.map((item) => ({ ...item, done: true })) }, "agent");
  assert.equal(specOf(task, "alpha").checklist[0].done, true, "ticks stay allowed");
  // The dependency gate: a pipeline task only accepts merged; a phase-1 task (no target branch) keeps completed.
  const withDep = (target, depStatus) => ({ ...task, ...(target ? {} : { targetBranch: undefined }), specs: task.specs.map((item) => item.id === "alpha" ? { ...item, status: depStatus } : item) });
  const depMissing = (value) => value.some((item) => /依赖的子 Spec alpha/.test(item));
  assert.ok(depMissing(core.canMerge(withDep(true, "completed"), "beta", { targetClean: true, currentBranch: "main", headSha: GREEN })));
  assert.ok(!depMissing(core.canMerge(withDep(true, "merged"), "beta", { targetClean: true, currentBranch: "main", headSha: GREEN })));
  assert.ok(!depMissing(core.canMerge(withDep(false, "completed"), "beta", { targetClean: true, currentBranch: "main", headSha: GREEN })));
  // Phase-1 tasks still let the agent set status.
  const phase1 = confirmed(cwd, { target: false });
  assert.equal(specOf(core.updateSpec(cwd, phase1.id, phase1.version, "alpha", { status: "in_progress" }, "agent"), "alpha").status, "in_progress");
});

test("an interrupted spec resumes only the step it was interrupted in", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  const step = (event, data) => { task = transition(cwd, task.id, task.version, "alpha", event, data); return specOf(task, "alpha"); };
  const refused = (event, data) => status(() => transition(cwd, task.id, task.version, "alpha", event, data));
  step("prepare_started");
  assert.equal(step("interrupted").interruptedFrom, "preparing");
  assert.equal(refused("dispatched", { role: "implementer", phase: "tests", jobId: "x0" }), 400, "no dispatch before preparation finished");
  step("prepare_started"); step("prepared", wt(cwd, "alpha"));
  step("dispatched", { role: "implementer", phase: "tests", jobId: "t1" });
  step("interrupted");
  assert.equal(refused("prepare_started"), 400);
  assert.equal(refused("dispatched", { role: "codeReviewer", phase: "test_review", jobId: "x1" }), 400);
  assert.equal(step("dispatched", { role: "implementer", phase: "tests", jobId: "t2" }).status, "writing_tests");
  step("job_ended", { jobId: "t2" });
  step("red_verified", { redSha: sha(2), redExit: 1, redLog: "l" });
  step("dispatched", { role: "codeReviewer", phase: "test_review", jobId: "r1" }); step("job_ended", { jobId: "r1" });
  step("test_review_recorded", { passed: true });
  step("dispatched", { role: "implementer", phase: "implement", jobId: "i1" });
  assert.equal(step("interrupted").interruptedFrom, "implementing");
  assert.equal(refused("dispatched", { role: "codeReviewer", phase: "code_review", jobId: "x2" }), 400, "an interrupted implementation is not reviewed");
  assert.equal(refused("dispatched", { role: "implementer", phase: "fix", jobId: "x3" }), 400);
  step("dispatched", { role: "implementer", phase: "implement", jobId: "i2" }); step("job_ended", { jobId: "i2" });
  step("dispatched", { role: "codeReviewer", phase: "code_review", jobId: "c1" }); step("job_ended", { jobId: "c1" });
  step("code_review_recorded", { jobId: "c1", ...pass });
  step("merge_started", { targetClean: true, currentBranch: "main", headSha: GREEN });
  const merging = step("interrupted");
  assert.deepEqual([merging.status, merging.interruptedFrom], ["interrupted", "merging"]);
  assert.equal(refused("dispatched", { role: "implementer", phase: "fix", jobId: "x4" }), 400);
  // Resuming the merge re-evaluates every gate.
  assert.equal(refused("merge_started", { targetClean: false, currentBranch: "main", headSha: GREEN }), 409);
  assert.equal(step("merge_started", { targetClean: true, currentBranch: "main", headSha: GREEN }).status, "merging");
});

test("a full-size spec without a prepared worktree gets no dispatch", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  task = transition(cwd, task.id, task.version, "alpha", "prepare_started");
  task = transition(cwd, task.id, task.version, "alpha", "prepared", wt(cwd, "alpha"));
  const file = join(cwd, "dev-tasks", task.id, "task.json");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  raw.specs[0].worktree = null;
  writeFileSync(file, JSON.stringify(raw, null, 2));
  task = core.show(cwd, task.id);
  const error = caught(() => transition(cwd, task.id, task.version, "alpha", "dispatched", { role: "implementer", phase: "tests", jobId: "t1" }));
  assert.equal(error.status, 400);
  assert.match(error.message, /worktree/);
});

test("review results need a matching completed reviewer job", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  const step = (event, data) => { task = transition(cwd, task.id, task.version, "alpha", event, data); return specOf(task, "alpha"); };
  const refused = (event, data) => status(() => transition(cwd, task.id, task.version, "alpha", event, data));
  step("prepare_started"); step("prepared", wt(cwd, "alpha"));
  step("dispatched", { role: "implementer", phase: "tests", jobId: "t1" }); step("job_ended", { jobId: "t1" });
  assert.ok(step("red_verified", { redSha: sha(2), redExit: 1, redLog: "l" }).testGate.redAt);
  assert.equal(refused("test_review_recorded", { passed: true }), 409, "no test reviewer ran");
  step("dispatched", { role: "codeReviewer", phase: "test_review", jobId: "r1" });
  step("job_ended", { jobId: "r1", status: "failed" });
  assert.equal(refused("test_review_recorded", { passed: true }), 409, "the reviewer did not complete");
  step("dispatched", { role: "codeReviewer", phase: "test_review", jobId: "r2" }); step("job_ended", { jobId: "r2" });
  step("test_review_recorded", { passed: false });
  // New tests need a new red run and a reviewer started after it; the old reviewer does not count.
  step("dispatched", { role: "implementer", phase: "tests", jobId: "t2" }); step("job_ended", { jobId: "t2" });
  step("red_verified", { redSha: sha(4), redExit: 1, redLog: "l2" });
  assert.equal(refused("test_review_recorded", { passed: true }), 409);
  step("dispatched", { role: "codeReviewer", phase: "test_review", jobId: "r3" }); step("job_ended", { jobId: "r3" });
  step("test_review_recorded", { passed: true });
  step("dispatched", { role: "implementer", phase: "implement", jobId: "i1" }); step("job_ended", { jobId: "i1" });
  step("dispatched", { role: "codeReviewer", phase: "code_review", jobId: "c1" }); step("job_ended", { jobId: "c1" });
  assert.equal(refused("code_review_recorded", { jobId: "i1", ...pass }), 409, "an implement job is not a review");
  assert.equal(refused("code_review_recorded", { jobId: "r3", ...pass }), 409, "a test review is not a code review");
  const fail = { specAxis: "fail", standardsAxis: "pass", issues: [{ id: "x", severity: "important", text: "bug" }] };
  step("code_review_recorded", { jobId: "c1", ...fail });
  step("dispatched", { role: "implementer", phase: "fix", jobId: "f1" }); step("job_ended", { jobId: "f1" });
  step("dispatched", { role: "codeReviewer", phase: "code_review", jobId: "c2" }); step("job_ended", { jobId: "c2" });
  assert.equal(refused("code_review_recorded", { jobId: "c1", ...pass }), 409, "a review from before the fix does not count");
  assert.equal(step("code_review_recorded", { jobId: "c2", ...pass }).status, "ready_to_merge");
});

test("review issues beyond 20 are trimmed by severity and the record notes it", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  const step = (event, data) => { task = transition(cwd, task.id, task.version, "alpha", event, data); return specOf(task, "alpha"); };
  step("prepare_started"); step("prepared", wt(cwd, "alpha"));
  step("dispatched", { role: "implementer", phase: "tests", jobId: "t1" }); step("job_ended", { jobId: "t1" });
  step("red_verified", { redSha: sha(2), redExit: 1, redLog: "l" });
  step("dispatched", { role: "codeReviewer", phase: "test_review", jobId: "r1" }); step("job_ended", { jobId: "r1" });
  step("test_review_recorded", { passed: true });
  step("dispatched", { role: "implementer", phase: "implement", jobId: "i1" }); step("job_ended", { jobId: "i1" });
  step("dispatched", { role: "codeReviewer", phase: "code_review", jobId: "c1" }); step("job_ended", { jobId: "c1" });
  const severities = [...Array(10).fill("minor"), ...Array(8).fill("important"), ...Array(7).fill("critical")];
  const issues = severities.map((severity, i) => ({ id: `i${i}`, severity, text: `issue ${i}` }));
  const summary = step("code_review_recorded", { jobId: "c1", specAxis: "fail", standardsAxis: "fail", issues }).reviews.at(-1);
  // task.json keeps counts of every reported issue and the issues file; the file keeps the trimmed list.
  assert.equal(summary.issues, undefined);
  assert.deepEqual(summary.counts, { critical: 7, important: 8, minor: 10 });
  assert.equal(summary.issuesFile, "specs/alpha/reviews/round-1.json");
  assert.equal(summary.reviewedSha, GREEN);
  assert.equal(summary.issuesTruncated, 5);
  const review = core.readSpecArtifact(cwd, task.id, "alpha", "review", "1");
  assert.equal(review.issues.length, 20);
  assert.equal(review.issuesTruncated, 5);
  assert.deepEqual(review.issues.slice(0, 7).map((item) => item.severity), Array(7).fill("critical"));
  assert.equal(review.issues.filter((item) => item.severity === "important").length, 8);
  assert.equal(review.issues.filter((item) => item.severity === "minor").length, 5);
});

// Phase 2 Task 5 core helpers: interruption marking, check logs, timed-out jobs, small-task base, merge notes.
function smallConfirmed(cwd) {
  let draft = core.startDraft(cwd, { title: "Small", mainSession: session });
  draft = core.setDraftState(cwd, draft.id, draft.version, "planning");
  draft = core.setDraftState(cwd, draft.id, draft.version, "reviewing");
  writeFileSync(join(cwd, "dev-tasks", "drafts", draft.id, "plan.json"), JSON.stringify({ schemaVersion: 1, size: "small", specs: [spec("solo")], conflicts: [], docs: [], checks: CHECKS }));
  draft = core.recordReview(cwd, draft.id, draft.version, { round: 1, verdicts: [], issues: [] });
  draft = core.planReady(cwd, draft.id, draft.version).draft;
  return core.confirmDraft(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: {}, rulings: {}, targetBranch: "main", targetPath: cwd });
}

test("markInterrupted marks specs whose running jobs are gone, and lost prepare/merge operations", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  task = transition(cwd, task.id, task.version, "alpha", "prepare_started");
  task = transition(cwd, task.id, task.version, "alpha", "prepared", wt(cwd, "alpha"));
  task = transition(cwd, task.id, task.version, "alpha", "dispatched", { role: "implementer", phase: "tests", jobId: "job-a" });
  // A live job keeps the spec as it is (same version: nothing written).
  const same = core.markInterrupted(cwd, task.id, ["job-a"]);
  assert.equal(same.version, task.version);
  task = core.markInterrupted(cwd, task.id, []);
  const alpha = specOf(task, "alpha");
  assert.deepEqual([alpha.status, alpha.interruptedFrom, alpha.jobs[0].status], ["interrupted", "writing_tests", "interrupted"]);
  // Without the operation list, a spec in preparing without jobs is left alone; with it, it is interrupted.
  const other = confirmed(cwd);
  transition(cwd, other.id, other.version, "alpha", "prepare_started");
  assert.equal(specOf(core.markInterrupted(cwd, other.id, []), "alpha").status, "preparing");
  assert.equal(specOf(core.markInterrupted(cwd, other.id, [], ["alpha"]), "alpha").status, "preparing");
  const next = core.markInterrupted(cwd, other.id, [], []);
  assert.deepEqual([specOf(next, "alpha").status, specOf(next, "alpha").interruptedFrom], ["interrupted", "preparing"]);
});

test("recordCheck appends bounded check logs; jobs may end timed_out", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  for (let i = 0; i < 55; i++) task = core.recordCheck(cwd, task.id, "alpha", { kind: "baseline", file: `specs/alpha/checks/${i}-baseline.log`, exit: i === 3 ? null : 0 });
  const log = specOf(task, "alpha").checksLog;
  assert.equal(log.length, 20, "new writes keep the newest 20 check runs");
  assert.equal(log.at(-1).file, "specs/alpha/checks/54-baseline.log");
  assert.equal(log[0].file, "specs/alpha/checks/35-baseline.log");
  assert.equal(status(() => core.recordCheck(cwd, task.id, "alpha", { kind: "", file: "x", exit: 0 })), 400);
  task = transition(cwd, task.id, task.version, "alpha", "prepare_started");
  task = transition(cwd, task.id, task.version, "alpha", "prepared", wt(cwd, "alpha"));
  task = transition(cwd, task.id, task.version, "alpha", "dispatched", { role: "implementer", phase: "tests", jobId: "slow" });
  task = transition(cwd, task.id, task.version, "alpha", "job_ended", { jobId: "slow", status: "timed_out" });
  assert.equal(specOf(task, "alpha").jobs[0].status, "timed_out");
});

test("a small spec records its base commit, and a merge may carry a note", (t) => {
  const cwd = temp(t);
  let task = smallConfirmed(cwd);
  const step = (event, data) => { task = transition(cwd, task.id, task.version, "solo", event, data); return task; };
  step("prepare_started");
  assert.equal(status(() => transition(cwd, task.id, task.version, "solo", "prepared", {})), 400, "a small spec needs its base commit");
  step("prepared", { baseSha: sha(4) });
  assert.deepEqual([specOf(task, "solo").status, specOf(task, "solo").baseSha, specOf(task, "solo").worktree], ["ready", sha(4), null]);
  step("dispatched", { role: "implementer", phase: "tests", jobId: "t" });
  step("job_ended", { jobId: "t" });
  step("red_verified", { redSha: sha(2), redExit: 1, redLog: "x" });
  step("dispatched", { role: "codeReviewer", phase: "test_review", jobId: "tr" });
  step("job_ended", { jobId: "tr" });
  step("test_review_recorded", { passed: true });
  step("dispatched", { role: "implementer", phase: "implement", jobId: "i" });
  step("job_ended", { jobId: "i" });
  step("dispatched", { role: "codeReviewer", phase: "code_review", jobId: "cr" });
  step("job_ended", { jobId: "cr" });
  step("code_review_recorded", { jobId: "cr", ...pass });
  step("merge_started", { targetClean: true, currentBranch: "main", headSha: GREEN });
  step("merged", { commitSha: sha(5), hiddenRef: `refs/dev-tasks/${task.id}/solo`, note: "kept original commits" });
  assert.equal(specOf(task, "solo").merge.note, "kept original commits");
  assert.equal(specOf(task, "solo").baseSha, sha(4));
});

test("test review issues persist; merge_target is its own phase; checkTransition writes nothing", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  const step = (event, data) => { task = transition(cwd, task.id, task.version, "alpha", event, data); return task; };
  step("prepare_started");
  step("prepared", wt(cwd, "alpha"));
  step("dispatched", { role: "implementer", phase: "tests", jobId: "t" });
  step("job_ended", { jobId: "t" });
  step("red_verified", { redSha: sha(2), redExit: 1, redLog: "x" });
  step("dispatched", { role: "codeReviewer", phase: "test_review", jobId: "tr" });
  step("job_ended", { jobId: "tr" });
  step("test_review_recorded", { passed: false, issues: [{ id: "x1", severity: "important", text: "Covers only the happy path" }] });
  const review = specOf(task, "alpha").testReview;
  assert.deepEqual([review.passed, review.counts, review.issuesFile], [false, { critical: 0, important: 1, minor: 0 }, "specs/alpha/reviews/test-review.json"]);
  assert.deepEqual(core.readSpecArtifact(cwd, task.id, "alpha", "review", "tests").issues.map((item) => item.id), ["x1"]);
  assert.equal(specOf(task, "alpha").status, "writing_tests");
  // checkTransition throws for illegal steps and never changes the record.
  const before = task.version;
  assert.equal(status(() => core.checkTransition(task, "alpha", "dispatched", { role: "implementer", phase: "implement", jobId: "p" })), 400);
  core.checkTransition(task, "alpha", "dispatched", { role: "implementer", phase: "tests", jobId: "p" });
  assert.equal(core.show(cwd, task.id).version, before);
  // merge_target is only legal after a conflict.
  assert.equal(status(() => core.checkTransition(task, "alpha", "dispatched", { role: "implementer", phase: "merge_target", jobId: "m" })), 400);
});

test("after a conflict only merge_target starts, and fix and merge_target never resume each other", (t) => {
  const cwd = temp(t);
  let task = throughReview(cwd, confirmed(cwd), "alpha");
  const step = (event, data) => { task = transition(cwd, task.id, task.version, "alpha", event, data); return task; };
  step("merge_started", { targetClean: true, currentBranch: "main", headSha: GREEN });
  step("merge_conflict", { reason: "conflict in impl.cjs" });
  const fix = { role: "implementer", phase: "fix", jobId: "f1" }, target = { role: "implementer", phase: "merge_target", jobId: "m1" };
  assert.equal(status(() => core.checkTransition(task, "alpha", "dispatched", fix)), 400, "fix does not start from conflict");
  step("dispatched", target);
  task = core.markInterrupted(cwd, task.id, []);
  assert.deepEqual([specOf(task, "alpha").status, specOf(task, "alpha").interruptedFrom], ["interrupted", "merge_target"]);
  assert.equal(status(() => core.checkTransition(task, "alpha", "dispatched", { ...fix, jobId: "f2" })), 400, "fix cannot resume an interrupted merge_target");
  step("dispatched", { ...target, jobId: "m2" });
  step("job_ended", { jobId: "m2" });
  step("dispatched", { role: "codeReviewer", phase: "code_review", jobId: "cr2" });
  step("job_ended", { jobId: "cr2" });
  step("code_review_recorded", { jobId: "cr2", specAxis: "fail", standardsAxis: "pass", issues: [] });
  step("dispatched", { ...fix, jobId: "f3" });
  task = core.markInterrupted(cwd, task.id, []);
  assert.equal(specOf(task, "alpha").interruptedFrom, "fixing");
  assert.equal(status(() => core.checkTransition(task, "alpha", "dispatched", { ...target, jobId: "m3" })), 400, "merge_target cannot resume an interrupted fix");
  step("dispatched", { ...fix, jobId: "f4" });
  assert.equal(specOf(task, "alpha").status, "fixing");
});

// Final review wave: green gate (I7), reviewed-commit binding (I4), review issue files (I5).
test("I7: a code review needs a green check on the reviewed commit; new work clears it", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  const raw = (event, data) => { task = core.transition(cwd, task.id, task.version, "alpha", event, data); return specOf(task, "alpha"); };
  const refused = (event, data) => caught(() => core.transition(cwd, task.id, task.version, "alpha", event, data));
  raw("prepare_started"); raw("prepared", wt(cwd, "alpha"));
  raw("dispatched", { role: "implementer", phase: "tests", jobId: "t" }); raw("job_ended", { jobId: "t" });
  raw("red_verified", { redSha: sha(2), redExit: 1, redLog: "l" });
  raw("dispatched", { role: "codeReviewer", phase: "test_review", jobId: "tr" }); raw("job_ended", { jobId: "tr" });
  raw("test_review_recorded", { passed: true });
  raw("dispatched", { role: "implementer", phase: "implement", jobId: "i" });
  assert.equal(refused("green_verified", green).status, 409, "the implementer is still running");
  raw("job_ended", { jobId: "i" });
  assert.equal(refused("dispatched", { role: "codeReviewer", phase: "code_review", jobId: "c", headSha: sha(5) }).status, 409, "no green check yet");
  assert.equal(refused("green_verified", { ...green, exit: 1 }).status, 400, "green needs exit 0");
  assert.equal(raw("green_verified", green).green.sha, GREEN);
  const moved = refused("dispatched", { role: "codeReviewer", phase: "code_review", jobId: "c", headSha: sha(5) });
  assert.equal(moved.status, 409);
  assert.match(moved.message, /绿灯验证之后有新提交/);
  assert.equal(raw("dispatched", { role: "codeReviewer", phase: "code_review", jobId: "c", headSha: GREEN }).jobs.at(-1).headSha, GREEN);
  raw("job_ended", { jobId: "c" });
  raw("code_review_recorded", { jobId: "c", specAxis: "fail", standardsAxis: "pass", issues: [{ id: "x", severity: "important", text: "bug" }] });
  // A fix round needs a new green run before the next review.
  assert.equal(raw("dispatched", { role: "implementer", phase: "fix", jobId: "f" }).green, null);
  raw("job_ended", { jobId: "f" });
  assert.equal(refused("dispatched", { role: "codeReviewer", phase: "code_review", jobId: "c2", headSha: GREEN }).status, 409);
  raw("green_verified", { ...green, greenSha: sha(6) });
  raw("dispatched", { role: "codeReviewer", phase: "code_review", jobId: "c2", headSha: sha(6) }); raw("job_ended", { jobId: "c2" });
  assert.equal(raw("code_review_recorded", { jobId: "c2", ...pass }).reviews.at(-1).reviewedSha, sha(6));
});

test("I4: merges need the reviewed commit, and a one-way approval is bound to it", (t) => {
  const cwd = temp(t);
  let task = throughReview(cwd, confirmed(cwd), "alpha");
  const target = (headSha) => ({ targetClean: true, currentBranch: "main", headSha });
  assert.deepEqual(core.canMerge(task, "alpha", target(GREEN)), []);
  for (const head of [sha(7), undefined]) assert.deepEqual(core.canMerge(task, "alpha", target(head)), ["评审后分支有新提交：由用户在卡片中驳回 → 修复 → 转绿 → 重新审查"]);
  const moved = caught(() => core.transition(cwd, task.id, task.version, "alpha", "merge_started", target(sha(7))));
  assert.equal(moved.status, 409);
  assert.match(moved.message, /重新审查/);
  task = core.transition(cwd, task.id, task.version, "alpha", "merge_started", target(GREEN));
  task = core.transition(cwd, task.id, task.version, "alpha", "merged", { commitSha: sha(3), hiddenRef: `refs/dev-tasks/${task.id}/alpha` });
  task = throughReview(cwd, task, "beta");
  const approved = core.approveSpec(cwd, task.id, task.version, "beta");
  assert.equal(approved.decisions.at(-1).sha, GREEN);
  assert.deepEqual(core.canMerge(approved, "beta", target(GREEN)), []);
  assert.ok(core.canMerge(approved, "beta", target(sha(7))).includes("评审后分支有新提交：由用户在卡片中驳回 → 修复 → 转绿 → 重新审查"));
  // An approval that names another commit (or none, from before this rule) does not count.
  for (const shaValue of [sha(8), undefined]) {
    const other = { ...approved, decisions: approved.decisions.map((item, index) => index === approved.decisions.length - 1 ? { ...item, sha: shaValue } : item) };
    assert.ok(core.canMerge(other, "beta", target(GREEN)).some((item) => /单向门/.test(item)));
  }
});

test("I5: review issues live in files; inline issues of older records still load", (t) => {
  const cwd = temp(t);
  const task = throughReview(cwd, confirmed(cwd), "alpha");
  const file = join(cwd, "dev-tasks", task.id, "task.json");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  const alpha = raw.specs.find((item) => item.id === "alpha");
  assert.deepEqual(Object.keys(alpha.reviews[0]).sort(), ["at", "counts", "issuesFile", "jobId", "reviewedSha", "round", "specAxis", "standardsAxis"]);
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, "dev-tasks", task.id, alpha.reviews[0].issuesFile), "utf8")), { issues: [] });
  // An older record with inline issues.
  alpha.reviews[0] = { round: 1, jobId: "alpha-cr", specAxis: "fail", standardsAxis: "pass", issues: [{ id: "old", severity: "minor", text: "inline" }], at: alpha.reviews[0].at };
  alpha.testReview = { passed: true, issues: [], at: alpha.reviews[0].at };
  writeFileSync(file, JSON.stringify(raw, null, 2));
  const loaded = specOf(core.show(cwd, task.id), "alpha");
  assert.deepEqual(loaded.reviews[0].issues.map((item) => item.id), ["old"]);
  assert.deepEqual(loaded.testReview.issues, []);
  // Review reads stay inside specs/<specId>/reviews and refuse bad names and links.
  for (const name of ["0", "../1", "tests/../1", "x"]) assert.equal(status(() => core.readSpecArtifact(cwd, task.id, "alpha", "review", name)), 400, name);
  assert.equal(status(() => core.readSpecArtifact(cwd, task.id, "alpha", "review", "9")), 404);
  assert.equal(status(() => core.readSpecArtifact(cwd, task.id, "beta", "review", "1")), 404);
  writeFileSync(join(cwd, "outside.json"), JSON.stringify({ issues: [] }));
  symlinkSync(join(cwd, "outside.json"), join(cwd, "dev-tasks", task.id, "specs", "alpha", "reviews", "round-2.json"));
  assert.equal(status(() => core.readSpecArtifact(cwd, task.id, "alpha", "review", "2")), 400);
});

test("I5: 20 specs × 6 review rounds × 20 issues of 300 characters keep task.json under 128 KiB", (t) => {
  const cwd = temp(t);
  let draft = core.startDraft(cwd, { title: "Large", mainSession: session });
  draft = core.setDraftState(cwd, draft.id, draft.version, "planning");
  draft = core.setDraftState(cwd, draft.id, draft.version, "reviewing");
  const ids = Array.from({ length: 20 }, (_, i) => `spec-${String(i + 1).padStart(2, "0")}`);
  writeFileSync(join(cwd, "dev-tasks", "drafts", draft.id, "plan.json"), JSON.stringify({ schemaVersion: 1, size: "full", specs: ids.map((id) => spec(id)), conflicts: [], docs: [], checks: CHECKS }));
  draft = core.recordReview(cwd, draft.id, draft.version, { round: 1, verdicts: [], issues: [] });
  draft = core.planReady(cwd, draft.id, draft.version).draft;
  let task = core.confirmDraft(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: {}, rulings: {}, targetBranch: "main", targetPath: cwd });
  const issues = Array.from({ length: 20 }, (_, i) => ({ id: `issue-${i}`, severity: ["critical", "important", "minor"][i % 3], text: "x".repeat(300), file: "lib/some/long/path/file.ts", line: i + 1 }));
  for (const id of ids) {
    const step = (event, data) => { task = core.transition(cwd, task.id, task.version, id, event, data); };
    const check = (kind, n) => { task = core.recordCheck(cwd, task.id, id, { kind, file: `specs/${id}/checks/${String(n).padStart(3, "0")}-${kind}.log`, exit: kind === "test" ? 1 : 0 }); };
    // Sub-agent job IDs are UUIDs, as the runtime assigns them; every job runs and ends like a real one.
    const job = (role, phase, extra = {}) => { const jobId = randomUUID(); step("dispatched", { role, phase, jobId, ...extra }); step("job_ended", { jobId }); return jobId; };
    step("prepare_started"); check("baseline", 1); step("prepared", wt(cwd, id));
    job("implementer", "tests");
    check("test", 2); step("red_verified", { redSha: sha(2), redExit: 1, redLog: `specs/${id}/checks/002-test.log` });
    job("codeReviewer", "test_review");
    step("test_review_recorded", { passed: true, issues: issues.filter((issue) => issue.severity !== "critical") });
    for (let round = 1; round <= 6; round++) {
      job("implementer", round === 1 ? "implement" : "fix");
      check("green", round + 2); step("green_verified", { ...green, greenLog: `specs/${id}/checks/${String(round + 2).padStart(3, "0")}-green.log` });
      const reviewer = job("codeReviewer", "code_review", { headSha: GREEN });
      step("code_review_recorded", { jobId: reviewer, specAxis: "fail", standardsAxis: "fail", issues });
    }
    const done = specOf(task, id);
    assert.equal(done.status, "review_failed");
    // Older rounds' jobs are dropped on write; the latest job of every phase stays.
    assert.equal(done.jobs.length, 8);
    assert.deepEqual([...new Set(done.jobs.map((item) => item.phase))].sort(), ["code_review", "fix", "implement", "test_review", "tests"]);
  }
  const size = statSync(join(cwd, "dev-tasks", task.id, "task.json")).size;
  assert.ok(size < 128 * 1024, `task.json is ${size} bytes`);
  assert.equal(core.readSpecArtifact(cwd, task.id, "spec-20", "review", "6").issues.length, 20);
});

test("check_blocked stops a spec at its red/green check; only that check resumes it", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  const step = (event, data) => { task = core.transition(cwd, task.id, task.version, "alpha", event, data); return specOf(task, "alpha"); };
  const refused = (event, data) => status(() => core.transition(cwd, task.id, task.version, "alpha", event, data));
  step("prepare_started"); step("prepared", wt(cwd, "alpha"));
  assert.equal(refused("check_blocked", { reason: "x" }), 400, "only from writing_tests/implementing/fixing");
  step("dispatched", { role: "implementer", phase: "tests", jobId: "t" }); step("job_ended", { jobId: "t" });
  const blocked = step("check_blocked", { reason: "检查运行期间这些已跟踪文件被改动：README.md，请确认后重新运行" });
  assert.deepEqual([blocked.status, blocked.blockedFrom], ["blocked", "writing_tests"]);
  assert.equal(refused("prepare_started"), 400, "a spec blocked at a check is not prepared again");
  assert.equal(refused("dispatched", { role: "implementer", phase: "implement", jobId: "i" }), 400);
  // red_failed returns to writing_tests; a red run moves on to the test review.
  assert.deepEqual([step("red_failed").status, specOf(task, "alpha").blockedFrom], ["writing_tests", undefined]);
  step("check_blocked", { reason: "again" });
  assert.equal(step("red_verified", { redSha: sha(2), redExit: 1, redLog: "l" }).status, "test_review");
  step("dispatched", { role: "codeReviewer", phase: "test_review", jobId: "tr" }); step("job_ended", { jobId: "tr" });
  step("test_review_recorded", { passed: true });
  step("dispatched", { role: "implementer", phase: "implement", jobId: "i" }); step("job_ended", { jobId: "i" });
  assert.equal(step("check_blocked", { reason: "green touched files" }).blockedFrom, "implementing");
  const green = step("green_verified", { greenSha: GREEN, greenLog: "l", exit: 0 });
  assert.deepEqual([green.status, green.green.sha], ["implementing", GREEN]);
});

test("a pass verdict with a critical issue does not pass the test or code review", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  const step = (event, data) => { task = transition(cwd, task.id, task.version, "alpha", event, data); return specOf(task, "alpha"); };
  const critical = [{ id: "c1", severity: "critical", text: "data loss", file: "lib/a.ts", line: 1 }];
  step("prepare_started"); step("prepared", wt(cwd, "alpha"));
  step("dispatched", { role: "implementer", phase: "tests", jobId: "t" }); step("job_ended", { jobId: "t", status: "completed" });
  step("red_verified", { redSha: sha(2), redExit: 1, redLog: "l" });
  step("dispatched", { role: "codeReviewer", phase: "test_review", jobId: "tr" }); step("job_ended", { jobId: "tr", status: "completed" });
  assert.equal(step("test_review_recorded", { passed: true, issues: critical }).status, "writing_tests");
  step("dispatched", { role: "implementer", phase: "tests", jobId: "t2" }); step("job_ended", { jobId: "t2", status: "completed" });
  step("red_verified", { redSha: sha(2), redExit: 1, redLog: "l" });
  step("dispatched", { role: "codeReviewer", phase: "test_review", jobId: "tr2" }); step("job_ended", { jobId: "tr2", status: "completed" });
  step("test_review_recorded", { passed: true, issues: [] });
  step("dispatched", { role: "implementer", phase: "implement", jobId: "i" }); step("job_ended", { jobId: "i", status: "completed" });
  step("dispatched", { role: "codeReviewer", phase: "code_review", jobId: "cr" }); step("job_ended", { jobId: "cr", status: "completed" });
  assert.equal(step("code_review_recorded", { jobId: "cr", ...pass, issues: critical }).status, "fixing");
});
