import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

// Phase 3 Task 7: revising a running task's requirements through a revision draft.
const require = createRequire(import.meta.url);
const core = require("../server/dev-tasks/index.cjs");

const temp = (t) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-dev-tasks-revision-"))); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const caught = (fn) => { try { fn(); } catch (error) { return error; } return null; };
const status = (fn) => caught(fn)?.status ?? null;
const session = { engine: "pi", id: "rev-main" };
const sha = (n) => String(n).repeat(40).slice(0, 40);
const at = (minute) => new Date(Date.UTC(2026, 11, 4, 10, minute)).toISOString();

function spec(id, overrides = {}) {
  return {
    id, title: `Spec ${id}`, position: "part", goal: `goal ${id}`, scope: "scope", acceptance: ["works"], steps: ["do"],
    files: [{ path: `lib/${id}.ts`, action: "create" }, { path: `lib/${id}.test.mjs`, action: "test" }],
    interfaces: { consumes: [], produces: [`${id}()`] }, constraints: [], reviewFocus: [], door: "two-way", doorReason: "why", dependsOn: [],
    testCases: [{ id: "t1", acceptance: 0, given: "a", when: "b", then: "c", kind: "unit", file: `lib/${id}.test.mjs` }],
    ...overrides,
  };
}
const CHECKS = { baseline: ["npm run lint"], test: "node --test {files}", postMerge: ["npm test"] };
const draftDir = (cwd, id) => join(cwd, "dev-tasks", "drafts", id);
/** Moves a draft through planning and one review round to awaiting_confirmation with `specs`. */
function reviewed(cwd, draft, specs, extra = {}) {
  draft = core.setDraftState(cwd, draft.id, draft.version, "planning");
  draft = core.setDraftState(cwd, draft.id, draft.version, "reviewing");
  writeFileSync(join(draftDir(cwd, draft.id), "plan.json"), JSON.stringify({ schemaVersion: 1, size: specs.length === 1 ? "small" : "full", specs, conflicts: [], docs: [], checks: CHECKS, ...extra }));
  draft = core.recordReview(cwd, draft.id, draft.version, { round: 1, verdicts: [], issues: [] });
  return core.planReady(cwd, draft.id, draft.version).draft;
}
const INITIAL = ["alpha", "beta", "gamma", "delta"];
function confirmed(cwd) {
  const draft = reviewed(cwd, core.startDraft(cwd, { title: "Control", mainSession: session }), INITIAL.map((id) => spec(id)));
  writeFileSync(join(draftDir(cwd, draft.id), "draft.md"), "# 决策\n\n原始需求\n");
  return core.confirmDraft(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: {}, rulings: {}, targetBranch: "main", targetPath: cwd });
}
const taskFile = (cwd, id) => join(cwd, "dev-tasks", id, "task.json");
function rewrite(cwd, id, change) {
  const raw = JSON.parse(readFileSync(taskFile(cwd, id), "utf8"));
  writeFileSync(taskFile(cwd, id), JSON.stringify(change(raw), null, 2) + "\n");
  return core.show(cwd, id);
}
const specOf = (task, id) => task.specs.find((item) => item.id === id);
const done = (item) => ({ ...item, steps: item.steps.map((s) => ({ ...s, status: "completed" })), checklist: item.checklist.map((c) => ({ ...c, done: true })) });
const merge = (task, n, minute) => ({ commitSha: sha(n), hiddenRef: `refs/dev-tasks/${task.id}/x${n}`, mergedAt: at(minute) });
const worktree = (cwd, id) => ({ path: `${cwd}-worktrees/${id}`, branch: `dev-tasks/x/${id}`, baseSha: sha(1) });
/** alpha and gamma merged; beta under code review with a running reviewer job; delta pending. */
function inFlight(cwd) {
  const task = confirmed(cwd);
  return rewrite(cwd, task.id, (raw) => ({ ...raw, status: "in_progress", specs: raw.specs.map((item) => {
    if (item.id === "alpha") return { ...done(item), status: "merged", worktree: worktree(cwd, "alpha"), merge: merge(task, 3, 1) };
    if (item.id === "gamma") return { ...done(item), status: "merged", worktree: worktree(cwd, "gamma"), merge: merge(task, 4, 2) };
    if (item.id === "beta") return { ...item, status: "reviewing", worktree: worktree(cwd, "beta"), fixRounds: 1,
      testGate: { redSha: sha(5), redExit: 1, redLog: "specs/beta/checks/001.log", redAt: at(3), reviewPassed: true },
      green: { sha: sha(6), log: "specs/beta/checks/002.log", at: at(4) },
      reviews: [{ round: 1, jobId: "beta-cr1", reviewedSha: sha(6), specAxis: "fail", standardsAxis: "pass", issues: [], at: at(5) }],
      testReview: { passed: true, issues: [], at: at(3) },
      jobs: [{ role: "codeReviewer", phase: "code_review", jobId: "beta-cr2", status: "running", startedAt: at(6), headSha: sha(6) }] };
    return item;
  }) }));
}

test("startRevision opens a revision draft from the task and pauses the task", (t) => {
  const cwd = temp(t);
  const task = confirmed(cwd);
  assert.equal(status(() => core.startRevision(cwd, task.id, "stale")), 409);
  const draft = core.startRevision(cwd, task.id, task.version);
  assert.equal(draft.revisionOf, task.id);
  assert.equal(draft.title, "Revision · Control");
  assert.equal(draft.state, "aligning");
  assert.deepEqual(draft.mainSession, task.mainSession);
  assert.deepEqual(draft.roles, task.roles);
  assert.equal(readFileSync(join(draftDir(cwd, draft.id), "draft.md"), "utf8"), "# 决策\n\n原始需求\n");
  assert.equal(core.loadDraft(cwd, draft.id).revisionOf, task.id, "revisionOf survives a reload");
  const paused = core.show(cwd, task.id);
  assert.equal(paused.paused.reason, "revision");
  assert.equal(paused.paused.draftId, draft.id);
  assert.equal(paused.decisions.at(-1).kind, "revise");
  assert.equal(paused.decisions.at(-1).by, "user");
  assert.match(core.canProceed(paused).join(), /需求修订中/);
  // One open revision at a time; resume waits for it.
  assert.equal(status(() => core.startRevision(cwd, task.id, paused.version)), 409);
  assert.equal(status(() => core.resumeTask(cwd, task.id, paused.version)), 409);
  assert.equal(status(() => core.transition(cwd, task.id, paused.version, "alpha", "prepare_started")), 409);
});

test("startRevision is refused on completed, cancelled and reverted tasks", (t) => {
  const cwd = temp(t);
  const task = confirmed(cwd);
  for (const ended of ["completed", "cancelled", "reverted"]) {
    const closed = rewrite(cwd, task.id, (raw) => ({ ...raw, status: ended }));
    assert.equal(status(() => core.startRevision(cwd, task.id, closed.version)), 409, ended);
  }
  assert.deepEqual(core.listDrafts(cwd).filter((item) => item.revisionOf), [], "no draft was left behind");
});

test("confirming a revision keeps unchanged specs, resets changed ones, adds new ones and drops removed ones", (t) => {
  const cwd = temp(t);
  const task = inFlight(cwd);
  const before = readFileSync(join(cwd, "dev-tasks", task.id, "plan-review.md"), "utf8");
  let draft = core.startRevision(cwd, task.id, task.version);
  writeFileSync(join(draftDir(cwd, draft.id), "draft.md"), "# 决策\n\n修订后的需求\n");
  // alpha unchanged, beta's goal changed, gamma and delta removed, epsilon new.
  draft = reviewed(cwd, draft, [spec("alpha"), spec("beta", { goal: "a different goal" }), spec("epsilon")]);
  const { task: revised, revision } = core.confirmRevision(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: {}, rulings: {} });
  assert.deepEqual(revision, { kept: ["alpha"], changed: ["beta"], added: ["epsilon"], dropped: ["gamma", "delta"], droppedMerged: ["gamma"], stopJobs: ["beta-cr2"] });
  const alpha = specOf(revised, "alpha");
  assert.equal(alpha.status, "merged");
  assert.deepEqual(alpha.merge, specOf(task, "alpha").merge);
  const beta = specOf(revised, "beta");
  assert.equal(beta.status, "pending");
  assert.equal(beta.testGate, null);
  assert.equal(beta.green, null);
  assert.deepEqual(beta.reviews, []);
  assert.equal(beta.testReview, undefined);
  assert.equal(beta.fixRounds, 0);
  assert.deepEqual(beta.worktree, specOf(task, "beta").worktree, "the worktree is kept");
  // Without a live runtime the running reviewer is recorded interrupted.
  assert.equal(beta.jobs.find((job) => job.jobId === "beta-cr2").status, "interrupted");
  const gamma = specOf(revised, "gamma");
  assert.equal(gamma.status, "dropped");
  assert.deepEqual(gamma.merge, specOf(task, "gamma").merge, "a merged spec keeps its merge record when dropped");
  assert.equal(specOf(revised, "delta").status, "dropped");
  assert.equal(specOf(revised, "epsilon").status, "pending");
  assert.deepEqual(revised.specs.map((item) => item.id), ["alpha", "beta", "epsilon", "gamma", "delta"]);
  assert.equal(revised.status, "in_progress");
  assert.equal(revised.paused, null);
  assert.deepEqual(core.canProceed(revised), []);
  const decision = revised.decisions.at(-1);
  assert.equal(decision.kind, "revise");
  assert.equal(decision.by, "user");
  assert.match(decision.detail, /beta/);
  assert.match(decision.detail, /epsilon/);
  assert.match(decision.detail, /gamma/);
  // Documents: requirements replaced, spec.md written, plan-review appended.
  const folder = join(cwd, "dev-tasks", task.id);
  assert.equal(readFileSync(join(folder, "requirements.md"), "utf8"), "# 决策\n\n修订后的需求\n");
  assert.match(readFileSync(join(folder, "specs", "beta", "spec.md"), "utf8"), /a different goal/);
  assert.ok(existsSync(join(folder, "specs", "epsilon", "spec.md")));
  const review = readFileSync(join(folder, "plan-review.md"), "utf8");
  assert.ok(review.startsWith(before), "the original plan review is kept");
  assert.match(review.slice(before.length), /需求修订/);
  const closed = core.loadDraft(cwd, draft.id);
  assert.equal(closed.state, "confirmed");
  assert.equal(closed.taskId, task.id);
  // A confirmed revision cannot be confirmed twice.
  assert.equal(status(() => core.confirmRevision(cwd, draft.id, closed.version, { doors: {}, approvedTestCases: {}, rulings: {} })), 409);
});

test("jobs the runtime stopped are recorded cancelled; a dry run writes nothing", (t) => {
  const cwd = temp(t);
  const task = inFlight(cwd);
  let draft = core.startRevision(cwd, task.id, task.version);
  draft = reviewed(cwd, draft, [spec("alpha"), spec("beta", { acceptance: ["works better"] }), spec("gamma"), spec("delta")]);
  const paused = core.show(cwd, task.id);
  const dry = core.confirmRevision(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: {}, rulings: {} }, { dryRun: true });
  assert.deepEqual(dry.revision.changed, ["beta"]);
  assert.deepEqual(dry.revision.stopJobs, ["beta-cr2"]);
  assert.equal(core.show(cwd, task.id).version, paused.version, "a dry run changes no task");
  assert.equal(core.loadDraft(cwd, draft.id).version, draft.version, "nor the draft");
  const { task: revised, revision } = core.confirmRevision(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: {}, rulings: {} }, { cancelledJobs: ["beta-cr2"] });
  assert.deepEqual(revision.kept, ["alpha", "gamma", "delta"]);
  assert.equal(specOf(revised, "beta").jobs.find((job) => job.jobId === "beta-cr2").status, "cancelled");
  assert.deepEqual(specOf(revised, "beta").checklist.map((item) => [item.text, item.done]), [["works better", false]]);
  assert.equal(specOf(revised, "gamma").status, "merged");
});

test("a changed door, title, step, file, test case or dependency marks a spec changed", (t) => {
  const cwd = temp(t);
  const variants = [
    ["door", { door: "one-way" }],
    ["title", { title: "Renamed" }],
    ["steps", { steps: ["do", "more"] }],
    ["files", { files: [{ path: "lib/other.ts", action: "create" }, { path: "lib/beta.test.mjs", action: "test" }] }],
    ["testCases", { testCases: [{ id: "t1", acceptance: 0, given: "a", when: "b", then: "different", kind: "unit", file: "lib/beta.test.mjs" }] }],
    ["scope", { scope: "wider" }],
    ["dependsOn", { dependsOn: ["alpha"] }],
  ];
  for (const [name, change] of variants) {
    const task = confirmed(cwd);
    let draft = core.startRevision(cwd, task.id, task.version);
    draft = reviewed(cwd, draft, INITIAL.map((id) => id === "beta" ? spec(id, change) : spec(id)));
    const approvals = change.door === "one-way" ? { beta: true } : {};
    const { revision } = core.confirmRevision(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: approvals, rulings: {} });
    assert.deepEqual(revision.changed, ["beta"], name);
    assert.deepEqual(revision.kept, ["alpha", "gamma", "delta"], name);
  }
  // Text outside the compared fields (position, constraints…) keeps the spec unchanged.
  const task = confirmed(cwd);
  let draft = core.startRevision(cwd, task.id, task.version);
  draft = reviewed(cwd, draft, INITIAL.map((id) => spec(id, { position: "moved", constraints: ["new"] })));
  assert.deepEqual(core.confirmRevision(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: {}, rulings: {} }).revision.changed, []);
});

test("revision confirmation keeps the version pins, approval and ruling rules", (t) => {
  const cwd = temp(t);
  const task = confirmed(cwd);
  let draft = core.startRevision(cwd, task.id, task.version);
  draft = reviewed(cwd, draft, [...INITIAL.map((id) => spec(id)), spec("epsilon", { door: "one-way" })]);
  const input = { doors: {}, approvedTestCases: {}, rulings: {} };
  assert.equal(status(() => core.confirmRevision(cwd, draft.id, "stale", input)), 409);
  // One-way specs need their test cases approved.
  assert.equal(status(() => core.confirmRevision(cwd, draft.id, draft.version, input)), 400);
  // The plan pinned at plan_ready: an edit afterwards is a 409.
  const file = join(draftDir(cwd, draft.id), "plan.json");
  const plan = readFileSync(file, "utf8");
  writeFileSync(file, plan.replace("goal epsilon", "goal edited"));
  assert.equal(status(() => core.confirmRevision(cwd, draft.id, draft.version, { ...input, approvedTestCases: { epsilon: true } })), 409);
  writeFileSync(file, plan);
  // confirmDraft on a revision draft goes through the same path and updates the task in place.
  const revised = core.confirmDraft(cwd, draft.id, draft.version, { ...input, approvedTestCases: { epsilon: true } });
  assert.equal(revised.id, task.id);
  assert.equal(specOf(revised, "epsilon").status, "pending");
  assert.equal(core.list(cwd).tasks.length, 1, "no new task was created");
  assert.ok(revised.decisions.some((item) => item.kind === "tests" && item.specId === "epsilon"));
});

test("a revision cannot reset a spec that is preparing or merging", (t) => {
  const cwd = temp(t);
  const task = rewrite(cwd, confirmed(cwd).id, (raw) => ({ ...raw, status: "in_progress", specs: raw.specs.map((item) => item.id === "beta" ? { ...item, status: "merging" } : item) }));
  let draft = core.startRevision(cwd, task.id, task.version);
  draft = reviewed(cwd, draft, [spec("alpha"), spec("gamma"), spec("delta")]);
  const error = caught(() => core.confirmRevision(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: {}, rulings: {} }));
  assert.equal(error?.status, 409);
  assert.match(error.message, /beta/);
  assert.equal(core.show(cwd, task.id).paused.reason, "revision", "nothing changed");
});

test("an exceeded budget pauses the task again once the revision is confirmed", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  task = core.setBudget(cwd, task.id, task.version, { maxCalls: 5, maxCost: null });
  let draft = core.startRevision(cwd, task.id, task.version);
  core.addUsage(cwd, task.id, { calls: 5, role: "main" });
  draft = reviewed(cwd, draft, INITIAL.map((id) => spec(id)));
  const { task: revised } = core.confirmRevision(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: {}, rulings: {} });
  assert.equal(revised.paused.reason, "budget");
});

test("abandoning a revision draft clears the revision pause; agents cannot abandon it", (t) => {
  const cwd = temp(t);
  const task = confirmed(cwd);
  const draft = core.startRevision(cwd, task.id, task.version);
  // The agent's draft-state path (extension and CLI) may not abandon a revision: that is the user's call.
  assert.equal(status(() => core.setDraftState(cwd, draft.id, draft.version, "abandoned")), 403);
  core.abandonDraft(cwd, draft.id, draft.version);
  const resumed = core.show(cwd, task.id);
  assert.equal(resumed.paused, null);
  assert.equal(resumed.decisions.at(-1).kind, "revise");
  assert.match(resumed.decisions.at(-1).detail, /放弃/);
  assert.equal(existsSync(draftDir(cwd, draft.id)), false);
  // A new revision may start again.
  assert.equal(core.startRevision(cwd, task.id, resumed.version).revisionOf, task.id);
});

test("abandoning a revision keeps another pause reason (a cancelled task stays cancelled)", (t) => {
  const cwd = temp(t);
  const task = confirmed(cwd);
  const draft = core.startRevision(cwd, task.id, task.version);
  const cancelled = core.cancelTask(cwd, task.id, core.show(cwd, task.id).version);
  core.abandonDraft(cwd, draft.id, draft.version);
  assert.equal(core.show(cwd, task.id).version, cancelled.version, "a closed task is not touched");
});

test("a whole-task revert also reverts merged specs that a revision dropped", (t) => {
  const cwd = temp(t);
  const task = confirmed(cwd);
  const merged = rewrite(cwd, task.id, (raw) => ({ ...raw, status: "review", specs: raw.specs.map((item) => {
    if (item.id === "alpha") return { ...done(item), status: "merged", merge: merge(task, 3, 1) };
    if (item.id === "beta") return { ...done(item), status: "dropped", merge: merge(task, 4, 2) };
    return { ...item, status: "dropped" };
  }) }));
  let reverted = core.recordRevert(cwd, task.id, merged.version, { commits: [{ specId: "alpha", sha: sha(3), revertSha: sha(5) }] });
  assert.equal(reverted.revert.partial, true, "the dropped merged spec is still to revert");
  assert.match(core.canProceed(reverted).join(), /部分撤回/);
  // A dropped spec that never merged has nothing to revert.
  assert.equal(status(() => core.recordRevert(cwd, task.id, reverted.version, { commits: [{ specId: "gamma", sha: sha(7) }] })), 400);
  reverted = core.recordRevert(cwd, task.id, reverted.version, { commits: [{ specId: "beta", sha: sha(4), revertSha: sha(6) }] });
  assert.equal(reverted.revert.partial, false);
  assert.equal(reverted.status, "reverted");
});

test("unresolved review disputes of a revision need the user's ruling", (t) => {
  const cwd = temp(t);
  const task = confirmed(cwd);
  let draft = core.startRevision(cwd, task.id, task.version);
  draft = core.setDraftState(cwd, draft.id, draft.version, "planning");
  draft = core.setDraftState(cwd, draft.id, draft.version, "reviewing");
  writeFileSync(join(draftDir(cwd, draft.id), "plan.json"), JSON.stringify({ schemaVersion: 1, size: "full", specs: INITIAL.map((id) => spec(id)), conflicts: [], docs: [], checks: CHECKS }));
  draft = core.recordReview(cwd, draft.id, draft.version, { round: 1, verdicts: [], issues: [{ id: "i1", severity: "critical", target: "plan", specId: "beta", text: "risky" }] });
  draft = core.planReady(cwd, draft.id, draft.version).draft;
  assert.equal(status(() => core.confirmRevision(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: {}, rulings: {} })), 400);
  const { task: revised } = core.confirmRevision(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: {}, rulings: { i1: "接受风险" } });
  assert.ok(revised.decisions.some((item) => item.kind === "ruling" && item.specId === "beta" && /接受风险/.test(item.detail)));
  assert.match(readFileSync(join(cwd, "dev-tasks", task.id, "plan-review.md"), "utf8"), /接受风险/);
});

const NO_CHOICES = { doors: {}, approvedTestCases: {}, rulings: {} };
test("I1: a revision never lowers a door unless the user lowers it at confirmation", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  task = core.setSpecDoor(cwd, task.id, task.version, "beta", "one-way", "user");
  // The revised plan repeats beta as two-way: it stays one-way, needs approval and is not a change.
  let draft = reviewed(cwd, core.startRevision(cwd, task.id, task.version), INITIAL.map((id) => spec(id)));
  const refused = caught(() => core.confirmRevision(cwd, draft.id, draft.version, NO_CHOICES));
  assert.equal(refused?.status, 400);
  assert.match(refused.message, /beta.*单向门/);
  const decisionsBefore = core.show(cwd, task.id).decisions.length;
  let { task: revised, revision } = core.confirmRevision(cwd, draft.id, draft.version, { ...NO_CHOICES, approvedTestCases: { beta: true } });
  assert.deepEqual(revision.changed, []);
  assert.ok(revision.kept.includes("beta"));
  assert.equal(specOf(revised, "beta").door, "one-way");
  assert.equal(specOf(revised, "beta").doorSetBy, "user");
  assert.equal(revised.decisions.slice(decisionsBefore).filter((item) => item.kind === "door").length, 0, "no door decision");
  // An explicit lowering at confirmation is the user's decision.
  draft = reviewed(cwd, core.startRevision(cwd, task.id, revised.version), INITIAL.map((id) => spec(id)));
  ({ task: revised, revision } = core.confirmRevision(cwd, draft.id, draft.version, { ...NO_CHOICES, doors: { beta: "two-way" } }));
  assert.deepEqual(revision.changed, ["beta"]);
  assert.equal(specOf(revised, "beta").door, "two-way");
  assert.equal(specOf(revised, "beta").doorSetBy, "user");
  const lowered = revised.decisions.filter((item) => item.kind === "door" && item.specId === "beta").at(-1);
  assert.equal(lowered.by, "user");
  assert.equal(lowered.detail, "one-way → two-way");
});

test("I2: a merged spec cannot be changed by a revision, only dropped", (t) => {
  const cwd = temp(t);
  const task = inFlight(cwd);
  const draft = reviewed(cwd, core.startRevision(cwd, task.id, task.version), [spec("alpha", { goal: "changed" }), spec("beta"), spec("gamma"), spec("delta")]);
  const error = caught(() => core.confirmRevision(cwd, draft.id, draft.version, NO_CHOICES));
  assert.equal(error?.status, 400);
  assert.match(error.message, /已合并的子 Spec 不能修改：请删除它并用新的 id 新增/);
  assert.equal(core.show(cwd, task.id).paused.reason, "revision", "nothing changed");
});

test("a dropped spec that had merged cannot come back under its old id", (t) => {
  const cwd = temp(t);
  let task = inFlight(cwd);
  let draft = reviewed(cwd, core.startRevision(cwd, task.id, task.version), [spec("beta"), spec("gamma"), spec("delta")]);
  task = core.confirmRevision(cwd, draft.id, draft.version, NO_CHOICES).task;
  assert.equal(specOf(task, "alpha").status, "dropped");
  draft = reviewed(cwd, core.startRevision(cwd, task.id, task.version), [spec("alpha"), spec("beta"), spec("gamma"), spec("delta")]);
  const error = caught(() => core.confirmRevision(cwd, draft.id, draft.version, NO_CHOICES));
  assert.equal(error?.status, 400);
  assert.match(error.message, /新的 id/);
});

test("I3: a user pause set before the revision survives abandoning or confirming it", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  task = core.pauseTask(cwd, task.id, task.version);
  let draft = core.startRevision(cwd, task.id, task.version);
  task = core.show(cwd, task.id);
  assert.equal(task.paused.reason, "revision");
  assert.equal(task.paused.prior.reason, "user");
  core.abandonDraft(cwd, draft.id, draft.version);
  task = core.show(cwd, task.id);
  assert.equal(task.paused.reason, "user");
  draft = reviewed(cwd, core.startRevision(cwd, task.id, task.version), INITIAL.map((id) => spec(id)));
  task = core.confirmRevision(cwd, draft.id, draft.version, NO_CHOICES).task;
  assert.equal(task.paused.reason, "user");
  assert.ok(core.resumeTask(cwd, task.id, task.version).paused === null, "the user resumes it as before");
});

test("I3: a budget pause set before the revision survives it while the budget is still used up", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  task = core.setBudget(cwd, task.id, task.version, { maxCalls: 2, maxCost: null });
  task = core.addUsage(cwd, task.id, { calls: 2, role: "main" });
  assert.equal(task.paused.reason, "budget");
  const draft = core.startRevision(cwd, task.id, task.version);
  assert.equal(core.show(cwd, task.id).paused.prior.reason, "budget");
  core.abandonDraft(cwd, draft.id, draft.version);
  task = core.show(cwd, task.id);
  assert.equal(task.paused.reason, "budget");
  // Budget raised during the revision: the stale budget pause is not restored.
  const again = core.startRevision(cwd, task.id, task.version);
  task = core.setBudget(cwd, task.id, core.show(cwd, task.id).version, { maxCalls: 50, maxCost: null });
  assert.equal(task.paused.reason, "revision");
  core.abandonDraft(cwd, again.id, again.version);
  assert.equal(core.show(cwd, task.id).paused, null);
});

test("abandon checks the draft version in the same lock; resume recovers a revision pause whose draft is gone", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  task = core.pauseTask(cwd, task.id, task.version);
  const draft = core.startRevision(cwd, task.id, task.version);
  assert.equal(status(() => core.abandonDraft(cwd, draft.id, "stale")), 409);
  assert.ok(existsSync(draftDir(cwd, draft.id)), "a refused abandon removes nothing");
  task = core.show(cwd, task.id);
  assert.equal(status(() => core.resumeTask(cwd, task.id, task.version)), 409, "the draft is still open");
  rmSync(draftDir(cwd, draft.id), { recursive: true, force: true });
  task = core.resumeTask(cwd, task.id, task.version);
  assert.equal(task.paused.reason, "user", "the pause the revision replaced comes back");
  assert.equal(task.decisions.at(-1).kind, "resume");
  assert.equal(core.resumeTask(cwd, task.id, task.version).paused, null);
});
