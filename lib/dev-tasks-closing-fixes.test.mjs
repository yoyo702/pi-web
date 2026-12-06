import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

// Final-review fix wave: merged specs are ticked by the server (I1), review verdicts cannot be shopped
// (I2), a merged docs spec survives a dependency-only revision (I4) and the smaller closing fixes.
const require = createRequire(import.meta.url);
const core = require("../server/dev-tasks/index.cjs");
const tasksModule = require("../server/dev-tasks/tasks.cjs");

const temp = (t) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-dev-tasks-closing-"))); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const caught = (fn) => { try { fn(); } catch (error) { return error; } return null; };
const status = (fn) => caught(fn)?.status ?? null;
const session = { engine: "pi", id: "closing-main" };
const sha = (n) => String(n).repeat(40).slice(0, 40);
const CLEAN = { targetClean: true, currentBranch: "main" };

function spec(id, overrides = {}) {
  return {
    id, title: `Spec ${id}`, position: "part", goal: `goal ${id}`, scope: "scope", acceptance: ["works", "also works"], steps: ["do", "then"],
    files: [{ path: `lib/${id}.ts`, action: "create" }, { path: `lib/${id}.test.mjs`, action: "test" }],
    interfaces: { consumes: [], produces: [`${id}()`] }, constraints: [], reviewFocus: [], door: "two-way", doorReason: "why", dependsOn: [],
    testCases: [0, 1].map((n) => ({ id: `t${n + 1}`, acceptance: n, given: "a", when: "b", then: "c", kind: "unit", file: `lib/${id}.test.mjs` })),
    ...overrides,
  };
}
const CHECKS = { baseline: ["true"], test: "node --test {files}", postMerge: ["true"] };
const DOCS = [{ path: "AGENTS.md", change: "describe the feature" }];
const plan = (specs, docs = [], extra = {}) => ({ schemaVersion: 1, size: specs.length === 1 ? "small" : "full", specs, conflicts: [], docs, checks: CHECKS, ...extra });
function reviewed(cwd, draft, value) {
  draft = core.setDraftState(cwd, draft.id, draft.version, "planning");
  draft = core.setDraftState(cwd, draft.id, draft.version, "reviewing");
  writeFileSync(join(cwd, "dev-tasks", "drafts", draft.id, "plan.json"), JSON.stringify(value));
  draft = core.recordReview(cwd, draft.id, draft.version, { round: 1, verdicts: [], issues: [] });
  const ready = core.planReady(cwd, draft.id, draft.version);
  assert.deepEqual(ready.errors, []);
  return ready.draft;
}
function confirmed(cwd, value = plan([spec("alpha"), spec("beta", { door: "one-way", dependsOn: ["alpha"] })])) {
  const draft = reviewed(cwd, core.startDraft(cwd, { title: "Closing", mainSession: session }), value);
  const approvedTestCases = Object.fromEntries(value.specs.filter((item) => item.door === "one-way").map((item) => [item.id, true]));
  return core.confirmDraft(cwd, draft.id, draft.version, { doors: {}, approvedTestCases, rulings: {}, targetBranch: "main", targetPath: cwd });
}
function revise(cwd, task, value) {
  const draft = reviewed(cwd, core.startRevision(cwd, task.id, task.version), value);
  const approvedTestCases = Object.fromEntries(value.specs.filter((item) => item.door === "one-way").map((item) => [item.id, true]));
  return core.confirmRevision(cwd, draft.id, draft.version, { doors: {}, approvedTestCases, rulings: {} });
}
const specOf = (task, id) => task.specs.find((item) => item.id === id);
const wt = (cwd, specId) => ({ worktree: { path: `${cwd}-worktrees/${specId}`, branch: `dev-tasks/x/${specId}`, baseSha: sha(1) } });
const GREEN = sha(9);
const docsHead = sha(7);

/** One spec through its gates with real transitions (code: tests, red, test review, implement, green; docs: implement), then review it. */
function stepper(cwd, holder, specId) {
  return (event, data) => { holder.task = core.transition(cwd, holder.task.id, holder.task.version, specId, event, data); return holder.task; };
}
function toReviewing(cwd, holder, specId, reviewJob = `${specId}-cr1`) {
  const step = stepper(cwd, holder, specId);
  const docs = specOf(holder.task, specId).kind === "docs";
  step("prepare_started");
  step("prepared", holder.task.size === "small" ? { baseSha: sha(1) } : wt(cwd, specId));
  if (!docs) {
    step("dispatched", { role: "implementer", phase: "tests", jobId: `${specId}-tests` }); step("job_ended", { jobId: `${specId}-tests` });
    step("red_verified", { redSha: sha(2), redExit: 1, redLog: "checks/1-test.log" });
    step("dispatched", { role: "codeReviewer", phase: "test_review", jobId: `${specId}-tr` }); step("job_ended", { jobId: `${specId}-tr` });
    step("test_review_recorded", { passed: true });
  }
  step("dispatched", { role: "implementer", phase: "implement", jobId: `${specId}-impl` }); step("job_ended", { jobId: `${specId}-impl` });
  if (!docs) step("green_verified", { greenSha: GREEN, greenLog: "checks/9-green.log", exit: 0 });
  step("dispatched", { role: "codeReviewer", phase: "code_review", jobId: reviewJob, ...(docs ? { headSha: docsHead, changedFiles: specOf(holder.task, specId).files.map((file) => file.path) } : { headSha: GREEN }) });
  step("job_ended", { jobId: reviewJob });
  return holder.task;
}
/** Review (passing), approval for one-way doors and the merge, all through the real transitions. */
function throughMerge(cwd, holder, specId, commit) {
  const step = stepper(cwd, holder, specId);
  const docs = specOf(holder.task, specId).kind === "docs";
  toReviewing(cwd, holder, specId);
  step("code_review_recorded", { jobId: `${specId}-cr1`, specAxis: "pass", standardsAxis: "pass", issues: [] });
  if (specOf(holder.task, specId).status === "awaiting_approval") holder.task = core.approveSpec(cwd, holder.task.id, holder.task.version, specId);
  step("merge_started", { ...CLEAN, headSha: docs ? docsHead : GREEN, ...(docs ? { changedFiles: specOf(holder.task, specId).files.map((file) => file.path) } : {}) });
  return step("merged", { commitSha: sha(commit), hiddenRef: `refs/dev-tasks/${holder.task.id}/${specId}` });
}
const ticked = (item) => item.steps.every((s) => s.status === "completed") && item.checklist.every((c) => c.done);

// ---- I1: the merge ticks the spec ----

test("I1: the merged event ticks every step and acceptance item; the task reaches review without manual ticks", (t) => {
  const cwd = temp(t);
  const holder = { task: confirmed(cwd) };
  toReviewing(cwd, holder, "alpha");
  assert.equal(ticked(specOf(holder.task, "alpha")), false, "nothing is ticked before the merge");
  holder.task = core.show(cwd, holder.task.id);
  // (toReviewing left alpha reviewing: finish it the same way throughMerge does.)
  const step = stepper(cwd, holder, "alpha");
  step("code_review_recorded", { jobId: "alpha-cr1", specAxis: "pass", standardsAxis: "pass", issues: [] });
  step("merge_started", { ...CLEAN, headSha: GREEN });
  step("merged", { commitSha: sha(3), hiddenRef: `refs/dev-tasks/${holder.task.id}/alpha` });
  const alpha = specOf(holder.task, "alpha");
  assert.equal(alpha.status, "merged");
  assert.equal(ticked(alpha), true, JSON.stringify(alpha));
  assert.equal(holder.task.status, "in_progress", "beta is still open");
  throughMerge(cwd, holder, "beta", 4);
  assert.equal(ticked(specOf(holder.task, "beta")), true);
  assert.deepEqual([holder.task.status, holder.task.stage], ["review", "review"]);
  // A merged spec's confirmed items cannot be unticked by an agent, nor its steps reopened.
  let task = holder.task;
  const untick = alpha.checklist.map((item) => ({ ...item, done: false }));
  const refused = caught(() => core.updateSpec(cwd, task.id, task.version, "alpha", { checklist: untick }, "agent"));
  assert.equal(refused?.status, 409);
  assert.match(refused.message, /已合并/);
  assert.equal(status(() => core.updateSpec(cwd, task.id, task.version, "alpha", { steps: alpha.steps.map((item) => ({ ...item, status: "pending" })) }, "agent")), 409);
  // Text edits stay refused as before.
  assert.equal(status(() => core.updateSpec(cwd, task.id, task.version, "alpha", { checklist: alpha.checklist.map((item) => ({ ...item, text: "other" })) }, "agent")), 403);
  // Sending the ticked state again is harmless.
  task = core.updateSpec(cwd, task.id, task.version, "alpha", { checklist: alpha.checklist }, "agent");
  assert.equal(task.status, "review");
});

test("I1: small-task and docs specs are ticked at their merge too", (t) => {
  const cwd = temp(t);
  const small = { task: confirmed(cwd, plan([spec("only")])) };
  throughMerge(cwd, small, "only", 3);
  assert.equal(ticked(specOf(small.task, "only")), true);
  assert.equal(small.task.status, "review");

  const full = { task: confirmed(cwd, plan([spec("alpha"), spec("beta", { dependsOn: ["alpha"] })], DOCS)) };
  throughMerge(cwd, full, "alpha", 3);
  throughMerge(cwd, full, "beta", 4);
  assert.equal(full.task.status, "in_progress", "the docs spec is still open");
  throughMerge(cwd, full, "docs", 5);
  assert.equal(ticked(specOf(full.task, "docs")), true);
  assert.equal(full.task.status, "review");
  // Every spec merged: the final review may start.
  core.finalReviewCheck(full.task, { headSha: sha(6), ...CLEAN });
});

// ---- I2: verdict shopping ----

test("I2: a completed code review must be recorded before another is dispatched; an unusable one may be re-run, three block the spec", (t) => {
  const cwd = temp(t);
  const holder = { task: confirmed(cwd) };
  const step = stepper(cwd, holder, "alpha");
  toReviewing(cwd, holder, "alpha");
  const again = (jobId) => caught(() => step("dispatched", { role: "codeReviewer", phase: "code_review", jobId, headSha: GREEN }));
  const refused = again("alpha-cr2");
  assert.equal(refused?.status, 409);
  assert.match(refused.message, /上一次代码审查的结果还没有记录/);
  assert.match(refused.message, /dev_task_spec_review_record/);
  // Only a completed, unrecorded job of this phase may be marked unusable.
  assert.equal(status(() => step("review_unusable", { jobId: "alpha-impl" })), 400);
  assert.equal(status(() => step("review_unusable", { jobId: "nope" })), 400);
  step("review_unusable", { jobId: "alpha-cr1" });
  let alpha = specOf(holder.task, "alpha");
  assert.equal(alpha.status, "reviewing");
  assert.equal(alpha.jobs.find((job) => job.jobId === "alpha-cr1").unusable, true);
  assert.equal(status(() => step("review_unusable", { jobId: "alpha-cr1" })), 409, "already unusable");
  assert.equal(status(() => step("code_review_recorded", { jobId: "alpha-cr1", specAxis: "pass", standardsAxis: "pass", issues: [] })), 409, "an unusable job records nothing");
  step("dispatched", { role: "codeReviewer", phase: "code_review", jobId: "alpha-cr2", headSha: GREEN }); step("job_ended", { jobId: "alpha-cr2" });
  step("review_unusable", { jobId: "alpha-cr2" });
  step("dispatched", { role: "codeReviewer", phase: "code_review", jobId: "alpha-cr3", headSha: GREEN }); step("job_ended", { jobId: "alpha-cr3" });
  step("review_unusable", { jobId: "alpha-cr3" });
  alpha = specOf(holder.task, "alpha");
  assert.equal(alpha.status, "blocked", "the third unusable output stops the spec for the user");
  assert.match(alpha.blockedReason, /3 次/);
  assert.equal(status(() => step("dispatched", { role: "codeReviewer", phase: "code_review", jobId: "alpha-cr4", headSha: GREEN })), 409);
  assert.equal(alpha.blockedBy, "unusable_reviews");
  // A stop for the user: the agent cannot resume it with a fix round itself.
  const agentFix = caught(() => step("dispatched", { role: "implementer", phase: "fix", jobId: "alpha-fix0" }));
  assert.equal(agentFix?.status, 409);
  assert.match(agentFix.message, /驳回/);
  // The user's way on: reject the spec (spec-reject), then a fix round (new work resets the count).
  holder.task = core.rejectSpec(cwd, holder.task.id, holder.task.version, "alpha", "审查输出一直无法解析，按问题修一轮");
  assert.deepEqual([specOf(holder.task, "alpha").status, specOf(holder.task, "alpha").blockedBy], ["rejected", undefined]);
  step("dispatched", { role: "implementer", phase: "fix", jobId: "alpha-fix" }); step("job_ended", { jobId: "alpha-fix" });
  assert.equal(specOf(holder.task, "alpha").unusableReviews, undefined);
  step("green_verified", { greenSha: sha(8), greenLog: "g.log", exit: 0 });
  step("dispatched", { role: "codeReviewer", phase: "code_review", jobId: "alpha-cr5", headSha: sha(8) }); step("job_ended", { jobId: "alpha-cr5" });
  // A parsable failing verdict cannot be discarded by re-dispatching: it must be recorded.
  assert.equal(again("alpha-cr6")?.status, 409);
  step("code_review_recorded", { jobId: "alpha-cr5", specAxis: "fail", standardsAxis: "pass", issues: [{ id: "i1", severity: "important", text: "bug" }] });
  assert.equal(specOf(holder.task, "alpha").status, "fixing");
});

test("I2: a completed test review must be recorded before another is dispatched; an unusable one may be re-run", (t) => {
  const cwd = temp(t);
  const holder = { task: confirmed(cwd) };
  const step = stepper(cwd, holder, "alpha");
  step("prepare_started"); step("prepared", wt(cwd, "alpha"));
  step("dispatched", { role: "implementer", phase: "tests", jobId: "t1" }); step("job_ended", { jobId: "t1" });
  step("red_verified", { redSha: sha(2), redExit: 1, redLog: "r.log" });
  step("dispatched", { role: "codeReviewer", phase: "test_review", jobId: "tr1" }); step("job_ended", { jobId: "tr1" });
  const refused = caught(() => step("dispatched", { role: "codeReviewer", phase: "test_review", jobId: "tr2" }));
  assert.equal(refused?.status, 409);
  assert.match(refused.message, /上一次测试审查的结果还没有记录/);
  step("review_unusable", { jobId: "tr1" });
  step("dispatched", { role: "codeReviewer", phase: "test_review", jobId: "tr2" }); step("job_ended", { jobId: "tr2" });
  step("review_unusable", { jobId: "tr2" });
  step("dispatched", { role: "codeReviewer", phase: "test_review", jobId: "tr3" }); step("job_ended", { jobId: "tr3" });
  step("review_unusable", { jobId: "tr3" });
  const alpha = specOf(holder.task, "alpha");
  assert.deepEqual([alpha.status, alpha.blockedBy, alpha.blockedFrom], ["blocked", "unusable_reviews", undefined]);
  // The agent cannot move it on by itself: no tests rewrite, no red check, no fix.
  assert.equal(status(() => step("dispatched", { role: "implementer", phase: "tests", jobId: "t1b" })), 409);
  assert.equal(status(() => step("red_verified", { redSha: sha(3), redExit: 1, redLog: "r.log" })), 400);
  assert.equal(status(() => step("dispatched", { role: "implementer", phase: "fix", jobId: "f1" })), 409);
  // The user rejects it: the tests are written again (a new red run follows).
  holder.task = core.rejectSpec(cwd, holder.task.id, holder.task.version, "alpha", "测试审查一直无法给出结论，重写测试");
  assert.deepEqual([specOf(holder.task, "alpha").status, specOf(holder.task, "alpha").testGate, specOf(holder.task, "alpha").blockedBy], ["writing_tests", null, undefined]);
  step("dispatched", { role: "implementer", phase: "tests", jobId: "t2" });
  assert.equal(specOf(holder.task, "alpha").status, "writing_tests");
});

test("I2: a completed final review must be recorded before another is dispatched; unusable outputs may be re-run, three block the task", (t) => {
  const cwd = temp(t);
  const holder = { task: confirmed(cwd) };
  throughMerge(cwd, holder, "alpha", 3);
  throughMerge(cwd, holder, "beta", 4);
  let task = holder.task;
  const dispatch = (jobId) => core.finalReviewDispatched(cwd, task.id, core.show(cwd, task.id).version, { jobId, headSha: sha(6), ...CLEAN });
  const end = (jobId) => core.finalReviewJobEnded(cwd, task.id, core.show(cwd, task.id).version, { jobId, status: "completed" });
  const unusable = (jobId) => core.finalReviewUnusable(cwd, task.id, core.show(cwd, task.id).version, { jobId });
  dispatch("final-1"); task = end("final-1");
  const refused = caught(() => core.finalReviewCheck(task, { headSha: sha(6), ...CLEAN }));
  assert.equal(refused?.status, 409);
  assert.equal(refused.message, "上一次整体审查的结果还没有记录：请先调用 dev_task_final_review_record");
  assert.equal(status(() => dispatch("final-2")), 409);
  assert.equal(status(() => unusable("final-x")), 409, "only the latest job");
  task = unusable("final-1");
  assert.equal(task.finalReview.job.unusable, true);
  assert.equal(task.finalReview.unusable, 1);
  assert.equal(status(() => core.recordFinalReview(cwd, task.id, task.version, { jobId: "final-1", verdict: "can_complete", issues: [] })), 409, "an unusable job records nothing");
  assert.equal(status(() => unusable("final-1")), 409, "already unusable");
  dispatch("final-2"); end("final-2"); unusable("final-2");
  dispatch("final-3"); end("final-3"); task = unusable("final-3");
  assert.equal(task.status, "blocked");
  assert.match(task.finalReview.blockedReason, /3 次/);
  assert.equal(status(() => dispatch("final-4")), 409);
  // A revision's new cycle starts the count again.
  const result = revise(cwd, task, plan([spec("alpha"), spec("beta", { door: "one-way", dependsOn: ["alpha"] })]));
  assert.equal(result.task.finalReview.unusable, undefined);
  assert.equal(result.task.finalReview.blockedReason, undefined);
});

test("I2: a running or never-completed final review job can always be replaced as before", (t) => {
  const cwd = temp(t);
  const holder = { task: confirmed(cwd) };
  throughMerge(cwd, holder, "alpha", 3);
  throughMerge(cwd, holder, "beta", 4);
  let task = core.finalReviewDispatched(cwd, holder.task.id, holder.task.version, { jobId: "final-1", headSha: sha(6), ...CLEAN });
  task = core.finalReviewJobEnded(cwd, task.id, task.version, { jobId: "final-1", status: "failed" });
  core.finalReviewCheck(task, { headSha: sha(6), ...CLEAN });
  assert.equal(status(() => core.finalReviewUnusable(cwd, task.id, task.version, { jobId: "final-1" })), 409, "a failed job has no output to mark");
});

// ---- I4: a merged docs spec and a dependency-only change ----

test("I4: a revision that only adds a code spec keeps the merged docs spec; the task reaches the final review after the new spec merges", (t) => {
  const cwd = temp(t);
  const specs = [spec("alpha"), spec("beta", { dependsOn: ["alpha"] })];
  const holder = { task: confirmed(cwd, plan(specs, DOCS)) };
  throughMerge(cwd, holder, "alpha", 3);
  throughMerge(cwd, holder, "beta", 4);
  throughMerge(cwd, holder, "docs", 5);
  assert.equal(holder.task.status, "review");
  const result = revise(cwd, holder.task, plan([...specs, spec("gamma")], DOCS));
  assert.ok(result.revision.kept.includes("docs"), JSON.stringify(result.revision));
  assert.deepEqual(result.revision.added, ["gamma"]);
  assert.equal(result.task.specs.some((item) => item.id.startsWith("docs-")), false, "no docs-N for unchanged docs entries");
  assert.deepEqual(specOf(result.task, "docs").dependsOn, ["alpha", "beta"], "the merged docs spec stays as it is");
  holder.task = result.task;
  throughMerge(cwd, holder, "gamma", 6);
  assert.equal(holder.task.status, "review");
  core.finalReviewCheck(holder.task, { headSha: sha(8), ...CLEAN });
  // A docs change still adds docs-2.
  const changed = revise(cwd, holder.task, plan([...specs, spec("gamma")], [{ path: "AGENTS.md", change: "describe it again" }]));
  assert.deepEqual(changed.revision.added, ["docs-2"]);
});

// ---- Smaller fixes ----

test("deriveStage returns docs while only docs specs are unfinished", () => {
  const task = (specs, extra = {}) => ({ status: "in_progress", specs: specs.map(([value, kind], i) => ({ id: `s${i}`, status: value, reviews: [], ...(kind ? { kind } : {}) })), ...extra });
  assert.equal(core.deriveStage(task([["merged"], ["merged"], ["pending", "docs"]])), "docs");
  assert.equal(core.deriveStage(task([["merged"], ["dropped"], ["reviewing", "docs"]])), "docs");
  assert.equal(core.deriveStage(task([["merged"], ["awaiting_approval", "docs"]])), "docs");
  assert.equal(core.deriveStage(task([["reviewing"], ["pending", "docs"]])), "implementation");
  assert.equal(core.deriveStage(task([["merged"], ["merged", "docs"]])), "review");
  assert.equal(core.deriveStage(task([["merged"], ["merged", "docs"], ["pending", "fix"]])), "implementation");
});

test("the gate after a user acceptance asks only for a new acceptance", (t) => {
  const cwd = temp(t);
  const holder = { task: confirmed(cwd) };
  throughMerge(cwd, holder, "alpha", 3);
  throughMerge(cwd, holder, "beta", 4);
  let task = core.finalReviewDispatched(cwd, holder.task.id, holder.task.version, { jobId: "final-1", headSha: sha(6), ...CLEAN });
  task = core.finalReviewJobEnded(cwd, task.id, task.version, { jobId: "final-1", status: "completed" });
  task = core.recordFinalReview(cwd, task.id, task.version, { jobId: "final-1", verdict: "cannot_complete", issues: [] });
  task = core.acceptFinalReview(cwd, task.id, task.version, { reason: "known gap", targetHead: sha(6) });
  const [reason] = core.finalReviewGate(task, sha(7));
  assert.match(reason, /重新接受/);
  assert.doesNotMatch(reason, /重新整体审查/);
});

test("addFixSpec leaves no spec.md behind when the task cannot be saved", (t) => {
  const cwd = temp(t);
  const holder = { task: confirmed(cwd) };
  throughMerge(cwd, holder, "alpha", 3);
  throughMerge(cwd, holder, "beta", 4);
  let task = core.finalReviewDispatched(cwd, holder.task.id, holder.task.version, { jobId: "final-1", headSha: sha(6), ...CLEAN });
  task = core.finalReviewJobEnded(cwd, task.id, task.version, { jobId: "final-1", status: "completed" });
  task = core.recordFinalReview(cwd, task.id, task.version, { jobId: "final-1", verdict: "fix_then_complete", issues: [] });
  const FIX = { title: "修复", reason: "i1", goal: "修复集成", acceptance: ["集成正确"], steps: ["修复"],
    testCases: [{ id: "t1", acceptance: 0, given: "a", when: "b", then: "c", kind: "unit", file: "lib/fix.test.mjs" }] };
  const specFile = join(cwd, "dev-tasks", task.id, "specs", "final-fix", "spec.md");
  const original = tasksModule.saveV2;
  tasksModule.saveV2 = () => { throw Object.assign(new Error("disk full"), { status: 500 }); };
  try { assert.equal(status(() => core.addFixSpec(cwd, task.id, task.version, FIX)), 500); }
  finally { tasksModule.saveV2 = original; }
  assert.equal(existsSync(specFile), false, "no orphan spec.md");
  assert.equal(core.show(cwd, task.id).specs.some((item) => item.id === "final-fix"), false);
  // A stale version writes nothing either.
  assert.equal(status(() => core.addFixSpec(cwd, task.id, "0".repeat(64), FIX)), 409);
  assert.equal(existsSync(specFile), false);
  const added = core.addFixSpec(cwd, task.id, task.version, FIX);
  assert.equal(specOf(added, "final-fix").status, "pending");
  assert.match(readFileSync(specFile, "utf8"), /修复集成/);
});

// ---- Round 1 of the whole-branch fix wave ----

test("a revision supersedes a completed, unrecorded final review: the new cycle may review again and the old output is never recorded", (t) => {
  const cwd = temp(t);
  const specs = [spec("alpha"), spec("beta", { door: "one-way", dependsOn: ["alpha"] })];
  const holder = { task: confirmed(cwd) };
  throughMerge(cwd, holder, "alpha", 3);
  throughMerge(cwd, holder, "beta", 4);
  let task = core.finalReviewDispatched(cwd, holder.task.id, holder.task.version, { jobId: "final-old", headSha: sha(6), ...CLEAN });
  task = core.finalReviewJobEnded(cwd, task.id, task.version, { jobId: "final-old", status: "completed" });
  // Owed in the old cycle; the user revises the requirements before it is recorded.
  const result = revise(cwd, task, plan([...specs, spec("gamma")]));
  task = result.task;
  assert.equal(task.finalReview.job.superseded, true);
  assert.equal(status(() => core.recordFinalReview(cwd, task.id, task.version, { jobId: "final-old", verdict: "cannot_complete", issues: [] })), 409, "the stale verdict cannot enter the new cycle");
  assert.equal(status(() => core.finalReviewUnusable(cwd, task.id, task.version, { jobId: "final-old" })), 409);
  holder.task = task;
  throughMerge(cwd, holder, "gamma", 5);
  core.finalReviewCheck(holder.task, { headSha: sha(7), ...CLEAN });
  task = core.finalReviewDispatched(cwd, holder.task.id, holder.task.version, { jobId: "final-new", headSha: sha(7), ...CLEAN });
  assert.equal(task.finalReview.job.superseded, undefined);
  task = core.finalReviewJobEnded(cwd, task.id, task.version, { jobId: "final-new", status: "completed" });
  task = core.recordFinalReview(cwd, task.id, task.version, { jobId: "final-new", verdict: "can_complete", issues: [] });
  assert.equal(task.finalReview.rounds.at(-1).jobId, "final-new");
  // A recorded job is simply carried as before (nothing owed).
  const again = revise(cwd, task, plan([...specs, spec("gamma")]));
  assert.equal(again.task.finalReview.job.superseded, undefined);
});

test("only a spec stopped by unusable reviews can be rejected while blocked", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  task = core.transition(cwd, task.id, task.version, "alpha", "prepare_started");
  task = core.transition(cwd, task.id, task.version, "alpha", "prepare_failed", { reason: "baseline failed" });
  assert.equal(specOf(task, "alpha").status, "blocked");
  assert.equal(status(() => core.rejectSpec(cwd, task.id, task.version, "alpha", "no")), 400);
});
