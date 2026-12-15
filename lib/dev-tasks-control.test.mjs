import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

// Phase 3 task control: autoAdvance, pause/resume, budget and usage, cancel and revert records.
const require = createRequire(import.meta.url);
const core = require("../server/dev-tasks/index.cjs");
const tasks = require("../server/dev-tasks/tasks.cjs");

const temp = (t) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-dev-tasks-control-"))); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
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
function confirmed(cwd) {
  let draft = core.startDraft(cwd, { title: "Control", mainSession: session });
  draft = core.setDraftState(cwd, draft.id, draft.version, "planning");
  draft = core.setDraftState(cwd, draft.id, draft.version, "reviewing");
  const plan = { schemaVersion: 1, size: "full", specs: [spec("alpha"), spec("beta", { door: "one-way", dependsOn: ["alpha"] })], conflicts: [], docs: [], checks: CHECKS };
  writeFileSync(join(cwd, "dev-tasks", "drafts", draft.id, "plan.json"), JSON.stringify(plan));
  draft = core.recordReview(cwd, draft.id, draft.version, { round: 1, verdicts: [], issues: [] });
  draft = core.planReady(cwd, draft.id, draft.version).draft;
  return core.confirmDraft(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: { beta: true }, rulings: {}, targetBranch: "main", targetPath: cwd });
}
const wt = (cwd, specId) => ({ worktree: { path: `${cwd}-worktrees/${specId}`, branch: `dev-tasks/x/${specId}`, baseSha: sha(1) } });
const specOf = (task, id) => task.specs.find((item) => item.id === id);
const taskFile = (cwd, id) => join(cwd, "dev-tasks", id, "task.json");
// Rewrites task.json directly (simulates records written by older versions or later tasks).
function rewrite(cwd, id, change) {
  const raw = JSON.parse(readFileSync(taskFile(cwd, id), "utf8"));
  writeFileSync(taskFile(cwd, id), JSON.stringify(change(raw), null, 2) + "\n");
  return core.show(cwd, id);
}
// alpha prepared and dispatched (tests job running).
function running(cwd) {
  let task = confirmed(cwd);
  task = core.transition(cwd, task.id, task.version, "alpha", "prepare_started");
  task = core.transition(cwd, task.id, task.version, "alpha", "prepared", wt(cwd, "alpha"));
  return core.transition(cwd, task.id, task.version, "alpha", "dispatched", { role: "implementer", phase: "tests", jobId: "alpha-tests" });
}

test("config defaults autoAdvance and budget, validates them and keeps them across role writes", (t) => {
  const cwd = temp(t);
  const config = core.readConfig(cwd);
  assert.equal(config.autoAdvance, true);
  assert.deepEqual(config.budget, { maxCalls: 300, maxCost: null });
  const written = core.writeConfig(cwd, {}, config.version, { autoAdvance: false, budget: { maxCalls: 50, maxCost: 2.5 } });
  assert.equal(written.autoAdvance, false);
  assert.deepEqual(written.budget, { maxCalls: 50, maxCost: 2.5 });
  // A roles-only write keeps the stored settings.
  const roles = core.writeConfig(cwd, { author: { provider: "a", model: "b", thinkingLevel: "high" } }, written.version);
  assert.equal(roles.autoAdvance, false);
  assert.deepEqual(roles.budget, { maxCalls: 50, maxCost: 2.5 });
  for (const settings of [{ autoAdvance: "yes" }, { budget: { maxCalls: 0, maxCost: null } }, { budget: { maxCalls: 1.5, maxCost: null } }, { budget: { maxCalls: null, maxCost: -1 } }, { budget: { maxCalls: 1 } }, { bogus: 1 }]) {
    assert.equal(status(() => core.writeConfig(cwd, {}, roles.version, settings)), 400, JSON.stringify(settings));
  }
  // Unlimited budgets are allowed.
  assert.deepEqual(core.writeConfig(cwd, {}, roles.version, { budget: { maxCalls: null, maxCost: null } }).budget, { maxCalls: null, maxCost: null });
});

test("confirmation copies the project defaults into the task with zero usage", (t) => {
  const cwd = temp(t);
  core.writeConfig(cwd, {}, core.readConfig(cwd).version, { autoAdvance: false, budget: { maxCalls: 40, maxCost: 3 } });
  const task = confirmed(cwd);
  assert.equal(task.autoAdvance, false);
  assert.deepEqual(task.budget, { maxCalls: 40, maxCost: 3 });
  assert.equal(task.paused, null);
  assert.equal(task.revert, null);
  assert.equal(task.usage.calls, 0);
  assert.equal(task.usage.cost, 0);
  assert.deepEqual(Object.keys(task.usage.byRole), ["main", "author", "reviewer", "implementer", "codeReviewer", "finalReviewer"]);
  for (const role of Object.values(task.usage.byRole)) assert.deepEqual(role, { calls: 0, cost: 0 });
  assert.deepEqual(core.canProceed(task), []);
});

test("tasks written before phase 3 load with control defaults", (t) => {
  const cwd = temp(t);
  const task = confirmed(cwd);
  const old = rewrite(cwd, task.id, (raw) => { for (const key of ["autoAdvance", "paused", "budget", "usage", "revert"]) delete raw[key]; return raw; });
  assert.equal(old.autoAdvance, true);
  assert.deepEqual(old.budget, { maxCalls: 300, maxCost: null });
  assert.equal(old.usage.calls, 0);
  assert.equal(old.paused, null);
  assert.equal(old.revert, null);
  // Malformed control fields are rejected rather than silently dropped.
  assert.equal(status(() => rewrite(cwd, task.id, (raw) => ({ ...raw, paused: { reason: "nap", at: raw.createdAt } }))), 400);
  assert.match(core.list(cwd).warnings.join("\n"), /pause/i);
});

test("pause and resume are user decisions; a paused task refuses new work but settles running work", (t) => {
  const cwd = temp(t);
  let task = running(cwd);
  assert.equal(status(() => core.pauseTask(cwd, task.id, "stale")), 409);
  task = core.pauseTask(cwd, task.id, task.version);
  assert.equal(task.paused.reason, "user");
  assert.deepEqual(task.decisions.at(-1).kind, "pause");
  assert.equal(task.decisions.at(-1).by, "user");
  assert.deepEqual(core.canProceed(task), ["任务已暂停"]);
  // Running work settles while paused.
  task = core.transition(cwd, task.id, task.version, "alpha", "job_ended", { jobId: "alpha-tests", status: "completed" });
  task = core.transition(cwd, task.id, task.version, "alpha", "red_verified", { redSha: sha(2), redExit: 1, redLog: "checks/1.log" });
  // New work is refused with the reasons.
  const refused = caught(() => core.transition(cwd, task.id, task.version, "alpha", "dispatched", { role: "codeReviewer", phase: "test_review", jobId: "alpha-tr" }));
  assert.equal(refused.status, 409);
  assert.match(refused.message, /任务已暂停/);
  assert.equal(status(() => core.transition(cwd, task.id, task.version, "beta", "prepare_started")), 409);
  assert.equal(status(() => core.checkTransition(task, "alpha", "dispatched", { role: "codeReviewer", phase: "test_review", jobId: "alpha-tr" })), 409);
  task = core.resumeTask(cwd, task.id, task.version);
  assert.equal(task.paused, null);
  assert.equal(task.decisions.at(-1).kind, "resume");
  task = core.transition(cwd, task.id, task.version, "alpha", "dispatched", { role: "codeReviewer", phase: "test_review", jobId: "alpha-tr" });
  assert.equal(specOf(task, "alpha").status, "test_review");
});

test("merge_started is refused while paused", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  task = core.pauseTask(cwd, task.id, task.version);
  const error = caught(() => core.transition(cwd, task.id, task.version, "alpha", "merge_started", { targetClean: true, currentBranch: "main", headSha: sha(9) }));
  assert.equal(error.status, 409);
  assert.match(error.message, /任务已暂停/);
});

test("usage accumulates per role without a version and pauses the task once at the budget", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  task = core.setBudget(cwd, task.id, task.version, { maxCalls: 3, maxCost: null });
  assert.equal(task.decisions.at(-1).kind, "budget");
  const decisions = task.decisions.length;
  task = core.addUsage(cwd, task.id, { calls: 1, cost: 0.25, role: "main" });
  task = core.addUsage(cwd, task.id, { calls: 1, role: "implementer" });
  assert.equal(task.usage.calls, 2);
  assert.equal(task.usage.cost, 0.25);
  assert.deepEqual(task.usage.byRole.main, { calls: 1, cost: 0.25 });
  assert.deepEqual(task.usage.byRole.implementer, { calls: 1, cost: 0 });
  assert.equal(task.paused, null);
  task = core.addUsage(cwd, task.id, { calls: 1, cost: 0.1, role: "codeReviewer" });
  assert.equal(task.paused.reason, "budget");
  const at = task.paused.at;
  // Idempotent: further usage keeps the first budget pause and records no decision.
  task = core.addUsage(cwd, task.id, { calls: 1, role: "reviewer" });
  assert.equal(task.paused.at, at);
  assert.equal(task.usage.calls, 4);
  assert.equal(task.decisions.length, decisions);
  assert.match(core.canProceed(task).join("；"), /预算/);
  assert.equal(status(() => core.addUsage(cwd, task.id, { calls: 1, role: "boss" })), 400);
  assert.equal(status(() => core.addUsage(cwd, task.id, { calls: -1, role: "main" })), 400);
  assert.equal(status(() => core.addUsage(cwd, task.id, { calls: 1, cost: -2, role: "main" })), 400);
  // Resume is refused while over budget; a larger budget clears the budget pause.
  assert.equal(status(() => core.resumeTask(cwd, task.id, task.version)), 409);
  task = core.setBudget(cwd, task.id, task.version, { maxCalls: 10, maxCost: null });
  assert.equal(task.paused, null);
  assert.deepEqual(core.canProceed(task), []);
});

test("a cost limit pauses too; a too-small new budget keeps the pause", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  task = core.setBudget(cwd, task.id, task.version, { maxCalls: null, maxCost: 1 });
  task = core.addUsage(cwd, task.id, { calls: 1, cost: 1.2, role: "author" });
  assert.equal(task.paused.reason, "budget");
  task = core.setBudget(cwd, task.id, task.version, { maxCalls: null, maxCost: 1.1 });
  assert.equal(task.paused.reason, "budget");
  assert.equal(status(() => core.setBudget(cwd, task.id, task.version, { maxCalls: 0, maxCost: null })), 400);
  // Over budget without a pause record still blocks new work.
  const raw = rewrite(cwd, task.id, (value) => ({ ...value, paused: null }));
  assert.equal(core.canProceed(raw).length, 1);
  assert.equal(status(() => core.transition(cwd, raw.id, raw.version, "alpha", "prepare_started")), 409);
});

test("budget usage never un-pauses a user pause, and a revision pause needs the revision flow", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  task = core.pauseTask(cwd, task.id, task.version);
  task = core.setBudget(cwd, task.id, task.version, { maxCalls: 1, maxCost: null });
  task = core.addUsage(cwd, task.id, { calls: 1, role: "main" });
  assert.equal(task.paused.reason, "user");
  task = rewrite(cwd, task.id, (raw) => ({ ...raw, paused: null, budget: { maxCalls: null, maxCost: null } }));
  const draft = core.startRevision(cwd, task.id, task.version);
  task = core.show(cwd, task.id);
  assert.equal(task.paused.draftId, draft.id);
  assert.match(core.canProceed(task).join(), /修订/);
  assert.equal(status(() => core.resumeTask(cwd, task.id, task.version)), 409);
});

test("autoAdvance is a recorded user setting", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  task = core.setAutoAdvance(cwd, task.id, task.version, false);
  assert.equal(task.autoAdvance, false);
  assert.equal(task.decisions.at(-1).by, "user");
  assert.equal(status(() => core.setAutoAdvance(cwd, task.id, task.version, "no")), 400);
  assert.equal(status(() => core.setAutoAdvance(cwd, task.id, "stale", true)), 409);
});

test("roles can be changed after confirmation and are recorded as a user decision", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  const roles = { ...task.roles, implementer: { provider: "p", model: "m", thinkingLevel: "high" } };
  task = core.setTaskRoles(cwd, task.id, task.version, roles);
  assert.equal(task.roles.implementer.model, "m");
  assert.equal(task.decisions.at(-1).by, "user");
  assert.equal(task.decisions.at(-1).kind, "roles");
  const before = task.decisions.length;
  task = core.setTaskRoles(cwd, task.id, task.version, roles);
  assert.equal(task.decisions.length, before);
  assert.equal(status(() => core.setTaskRoles(cwd, task.id, "stale", roles)), 409);
});

test("cancel stops further pipeline work but lets running jobs settle", (t) => {
  const cwd = temp(t);
  let task = running(cwd);
  task = core.cancelTask(cwd, task.id, task.version, "不做了");
  assert.equal(task.status, "cancelled");
  assert.equal(task.decisions.at(-1).kind, "cancel");
  assert.equal(task.decisions.at(-1).detail, "不做了");
  const alpha = specOf(task, "alpha");
  assert.equal(alpha.status, "cancelled");
  assert.ok(alpha.worktree, "the worktree record is kept");
  assert.equal(specOf(task, "beta").status, "cancelled");
  assert.ok(core.canProceed(task).includes("任务已取消"));
  // The running job may still end; nothing else moves.
  task = core.transition(cwd, task.id, task.version, "alpha", "job_ended", { jobId: "alpha-tests", status: "cancelled" });
  assert.equal(specOf(task, "alpha").jobs.at(-1).status, "cancelled");
  assert.equal(task.status, "cancelled");
  assert.equal(status(() => core.transition(cwd, task.id, task.version, "alpha", "red_verified", { redSha: sha(2), redExit: 1, redLog: "x" })), 409);
  assert.equal(status(() => core.transition(cwd, task.id, task.version, "beta", "prepare_started")), 409);
  assert.equal(status(() => core.approveSpec(cwd, task.id, task.version, "beta")), 409);
  assert.equal(status(() => core.setSpecDoor(cwd, task.id, task.version, "beta", "two-way", "user")), 409);
  assert.equal(status(() => core.setChecks(cwd, task.id, task.version, CHECKS)), 409);
  assert.equal(status(() => core.pauseTask(cwd, task.id, task.version)), 409);
  assert.equal(status(() => core.cancelTask(cwd, task.id, task.version)), 409);
});

test("a cancelled spec's lost job is interrupted without leaving the cancelled status", (t) => {
  const cwd = temp(t);
  let task = running(cwd);
  task = core.cancelTask(cwd, task.id, task.version);
  task = core.markInterrupted(cwd, task.id, []);
  const alpha = specOf(task, "alpha");
  assert.equal(alpha.status, "cancelled");
  assert.equal(alpha.jobs.at(-1).status, "interrupted");
  assert.equal(task.status, "cancelled");
});

test("cancel is refused while a merge is in flight and keeps merged specs", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  const merged = { commitSha: sha(3), hiddenRef: `refs/dev-tasks/${task.id}/alpha`, mergedAt: task.createdAt };
  task = rewrite(cwd, task.id, (raw) => ({ ...raw, status: "in_progress", specs: raw.specs.map((item) => item.id === "alpha" ? { ...item, status: "merging" } : item) }));
  assert.equal(status(() => core.cancelTask(cwd, task.id, task.version)), 409);
  task = rewrite(cwd, task.id, (raw) => ({ ...raw, specs: raw.specs.map((item) => item.id === "alpha" ? { ...item, status: "merged", merge: merged } : item) }));
  task = core.cancelTask(cwd, task.id, task.version);
  assert.equal(specOf(task, "alpha").status, "merged");
  assert.equal(specOf(task, "beta").status, "cancelled");
});

test("revert records results; all reverted marks the task reverted", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  const merge = (n) => ({ commitSha: sha(n), hiddenRef: `refs/dev-tasks/${task.id}/x`, mergedAt: task.createdAt });
  task = rewrite(cwd, task.id, (raw) => ({ ...raw, status: "review", specs: raw.specs.map((item, i) => ({ ...item, status: "merged", merge: merge(3 + i), steps: item.steps.map((s) => ({ ...s, status: "completed" })), checklist: item.checklist.map((c) => ({ ...c, done: true })) })) }));
  // Wrong commit or spec: 400.
  assert.equal(status(() => core.recordRevert(cwd, task.id, task.version, { commits: [{ specId: "alpha", sha: sha(7) }] })), 400);
  assert.equal(status(() => core.recordRevert(cwd, task.id, task.version, { commits: [{ specId: "nope", sha: sha(3) }] })), 404);
  // Reverse merge order: beta reverted, alpha conflicted.
  task = core.recordRevert(cwd, task.id, task.version, { commits: [{ specId: "beta", sha: sha(4), revertSha: sha(5) }, { specId: "alpha", sha: sha(3) }] });
  assert.equal(task.revert.partial, true);
  assert.equal(task.status, "review");
  assert.equal(task.decisions.at(-1).kind, "revert");
  // A partial revert blocks completion until the rest is reverted.
  assert.match(core.canProceed(task).join(), /部分撤回/);
  assert.equal(status(() => core.completeTask(cwd, task.id, task.version)), 409);
  task = core.recordRevert(cwd, task.id, task.version, { commits: [{ specId: "alpha", sha: sha(3), revertSha: sha(6) }] });
  assert.equal(task.revert.partial, false);
  assert.deepEqual(task.revert.commits.map((item) => [item.specId, item.revertSha]), [["beta", sha(5)], ["alpha", sha(6)]]);
  assert.equal(task.status, "reverted");
  assert.ok(core.canProceed(task).includes("任务已整体撤回"));
  assert.equal(status(() => core.completeTask(cwd, task.id, task.version)), 400);
  assert.equal(status(() => core.recordRevert(cwd, task.id, task.version, { commits: [{ specId: "alpha", sha: sha(3), revertSha: sha(6) }] })), 409);
});

test("a spec whose merge landed no commit counts as reverted with nothing to revert", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  const merge = (n) => ({ commitSha: sha(n), hiddenRef: `refs/dev-tasks/${task.id}/x`, mergedAt: task.createdAt });
  task = rewrite(cwd, task.id, (raw) => ({ ...raw, status: "review", specs: raw.specs.map((item, i) => ({ ...item, status: "merged", merge: merge(3 + i), steps: item.steps.map((s) => ({ ...s, status: "completed" })), checklist: item.checklist.map((c) => ({ ...c, done: true })) })) }));
  assert.equal(status(() => core.recordRevert(cwd, task.id, task.version, { commits: [{ specId: "beta", sha: sha(4), revertSha: sha(5), empty: true }] })), 400);
  assert.equal(status(() => core.recordRevert(cwd, task.id, task.version, { commits: [{ specId: "beta", sha: sha(4), empty: "yes" }] })), 400);
  task = core.recordRevert(cwd, task.id, task.version, { commits: [{ specId: "beta", sha: sha(4), revertSha: sha(5) }, { specId: "alpha", sha: sha(3), empty: true }] });
  assert.equal(task.revert.partial, false);
  assert.equal(task.status, "reverted");
  assert.deepEqual(task.revert.commits.find((item) => item.specId === "alpha"), { specId: "alpha", sha: sha(3), empty: true });
  assert.equal(core.show(cwd, task.id).revert.commits[1].empty, true, "the flag survives a reload");
});

test("dropped specs do not hold a task back", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  const merged = { commitSha: sha(3), hiddenRef: `refs/dev-tasks/${task.id}/alpha`, mergedAt: task.createdAt };
  task = rewrite(cwd, task.id, (raw) => ({ ...raw, status: "in_progress", specs: raw.specs.map((item) => item.id === "alpha"
    ? { ...item, status: "merged", merge: merged, steps: item.steps.map((s) => ({ ...s, status: "completed" })), checklist: item.checklist.map((c) => ({ ...c, done: true })) }
    : { ...item, status: "dropped" }) }));
  // alpha merged + beta dropped → review; cancelled/reverted tasks keep their status.
  assert.equal(tasks.taskStatus("in_progress", task.specs), "review");
  assert.equal(tasks.taskStatus("cancelled", task.specs), "cancelled");
  assert.equal(tasks.taskStatus("reverted", task.specs), "reverted");
  assert.equal(core.deriveStage(task), "review");
  // A task confirmed before the final review (no record) completes without that gate.
  task = rewrite(cwd, task.id, (raw) => { const next = { ...raw, status: "review" }; delete next.finalReview; return next; });
  task = core.completeTask(cwd, task.id, task.version);
  assert.equal(task.status, "completed");
  assert.ok(core.canProceed(task).includes("任务已完成"));
});

test("usage lives in usage.json and never changes the task version below the budget", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  const version = task.version;
  for (let i = 0; i < 5; i++) task = core.addUsage(cwd, task.id, { calls: 1, cost: 0.01, role: "main" });
  assert.equal(task.version, version);
  assert.equal(task.usage.calls, 5);
  assert.equal(core.show(cwd, task.id).usage.calls, 5);
  assert.equal(JSON.parse(readFileSync(taskFile(cwd, task.id), "utf8")).usage, undefined);
  const file = JSON.parse(readFileSync(join(cwd, "dev-tasks", task.id, "usage.json"), "utf8"));
  assert.equal(file.calls, 5);
  assert.ok(file.updatedAt);
  // A user action with the version read before the usage still applies.
  task = core.pauseTask(cwd, task.id, version);
  task = core.resumeTask(cwd, task.id, task.version);
  // Crossing the limit changes the version exactly once.
  task = core.setBudget(cwd, task.id, task.version, { maxCalls: 7, maxCost: null });
  const before = task.version;
  task = core.addUsage(cwd, task.id, { calls: 1, role: "main" });
  assert.equal(task.version, before);
  task = core.addUsage(cwd, task.id, { calls: 1, role: "main" });
  assert.notEqual(task.version, before);
  assert.equal(task.paused.reason, "budget");
  const paused = task.version;
  task = core.addUsage(cwd, task.id, { calls: 1, role: "main" });
  assert.equal(task.version, paused);
  assert.equal(task.usage.calls, 8);
});

test("inline usage from older records is migrated to usage.json on the next save", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  task = rewrite(cwd, task.id, (raw) => ({ ...raw, usage: { calls: 4, cost: 1, byRole: { main: { calls: 4, cost: 1 } } } }));
  assert.equal(task.usage.calls, 4);
  task = core.pauseTask(cwd, task.id, task.version);
  assert.equal(JSON.parse(readFileSync(taskFile(cwd, task.id), "utf8")).usage, undefined);
  assert.equal(task.usage.calls, 4);
  assert.equal(core.addUsage(cwd, task.id, { calls: 1, role: "main" }).usage.calls, 5);
});

test("controls record decisions only on change and survive the decision cap", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  const count = task.decisions.length;
  task = core.setBudget(cwd, task.id, task.version, { maxCalls: task.budget.maxCalls, maxCost: null }); // the value it already has
  task = core.setAutoAdvance(cwd, task.id, task.version, true);
  task = core.resumeTask(cwd, task.id, task.version);
  assert.equal(task.decisions.length, count);
  // Fill the record to the 500-decision cap with old control decisions.
  task = rewrite(cwd, task.id, (raw) => ({ ...raw, decisions: [...raw.decisions, ...Array.from({ length: 500 - raw.decisions.length }, (_, i) => ({ at: raw.createdAt, kind: i % 2 ? "pause" : "resume", detail: `old ${i}`, by: "user" }))] }));
  const confirm = task.decisions.filter((item) => item.kind === "confirm").length;
  task = core.pauseTask(cwd, task.id, task.version);
  assert.equal(task.decisions.length, 500);
  assert.equal(task.decisions.at(-1).kind, "pause");
  assert.equal(task.decisions.filter((item) => item.kind === "confirm").length, confirm);
  assert.ok(!task.decisions.some((item) => item.detail === "old 0"));
});

test("at the decision cap with no control decisions the oldest non-confirm decision makes room, so cancel still works", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  task = rewrite(cwd, task.id, (raw) => ({ ...raw, decisions: [...raw.decisions, ...Array.from({ length: 500 - raw.decisions.length }, (_, i) => ({ at: raw.createdAt, kind: "ruling", detail: `ruling ${i}`, by: "user" }))] }));
  const confirms = task.decisions.filter((item) => item.kind === "confirm");
  const oldest = task.decisions.find((item) => item.kind !== "confirm");
  assert.equal(task.decisions.length, 500);
  task = core.pauseTask(cwd, task.id, task.version);
  assert.equal(task.decisions.length, 500);
  assert.equal(task.decisions.filter((item) => item.kind === oldest.kind && item.detail === oldest.detail).length, 0, "the oldest non-confirm decision is evicted");
  assert.deepEqual(task.decisions.filter((item) => item.kind === "confirm"), confirms, "confirm decisions are kept");
  task = core.cancelTask(cwd, task.id, task.version);
  assert.equal(task.status, "cancelled");
  assert.equal(task.decisions.length, 500);
  assert.equal(task.decisions.at(-1).kind, "cancel");
  // The pure helper: never above the cap.
  const only = Array.from({ length: 500 }, (_, i) => ({ at: "x", kind: i === 0 ? "confirm" : "door", detail: String(i), by: "user" }));
  const next = tasks.addDecision(only, { at: "y", kind: "revert", detail: "r", by: "user" });
  assert.equal(next.length, 500);
  assert.equal(next[0].kind, "confirm");
  assert.equal(next[1].detail, "2");
});

test("cancel is refused while a spec is preparing", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  task = core.transition(cwd, task.id, task.version, "alpha", "prepare_started");
  assert.equal(status(() => core.cancelTask(cwd, task.id, task.version)), 409);
});

test("a budget that is already exceeded pauses the task", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  task = core.addUsage(cwd, task.id, { calls: 5, role: "main" });
  task = core.setBudget(cwd, task.id, task.version, { maxCalls: 5, maxCost: null });
  assert.equal(task.paused.reason, "budget");
});

test("a finished task can be archived and restored; an open task cannot", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  assert.equal(status(() => core.archiveTask(cwd, task.id, task.version, true)), 409, "an open task stays in the list");
  assert.equal(status(() => core.archiveTask(cwd, task.id, task.version, "yes")), 400);
  task = core.cancelTask(cwd, task.id, task.version, "不做了");
  const archived = core.archiveTask(cwd, task.id, task.version, true);
  assert.ok(Date.parse(archived.archivedAt) > 0);
  assert.equal(archived.status, "cancelled", "nothing else about the record changes");
  assert.equal(core.list(cwd).tasks.find((item) => item.id === task.id).archivedAt, archived.archivedAt, "the list carries it");
  assert.equal(core.archiveTask(cwd, task.id, archived.version, true).version, archived.version, "archiving twice changes nothing");
  assert.equal(status(() => core.archiveTask(cwd, task.id, task.version, false)), 409, "a stale version is refused");
  const restored = core.archiveTask(cwd, task.id, archived.version, false);
  assert.equal(restored.archivedAt, undefined);
});

test("deleting a finished task removes its records; open tasks and leftover worktrees are refused", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  assert.equal(status(() => core.deleteTask(cwd, task.id, task.version)), 409, "an open task is not deleted");
  task = core.cancelTask(cwd, task.id, task.version, "不做了");
  const folder = join(cwd, "dev-tasks", task.id);
  // A spec worktree that still exists on disk would lose work with the records.
  const leftover = join(cwd, "leftover-worktree");
  mkdirSync(leftover);
  task = rewrite(cwd, task.id, (raw) => { raw.specs[0].worktree = { path: leftover, branch: "dev-tasks/x/alpha", baseSha: sha(1) }; return raw; });
  const refused = caught(() => core.deleteTask(cwd, task.id, task.version));
  assert.equal(refused?.status, 409);
  assert.match(refused.message, /leftover-worktree/);
  assert.ok(existsSync(folder));
  assert.equal(status(() => core.deleteTask(cwd, task.id, "stale")), 409);
  rmSync(leftover, { recursive: true });
  const deleted = core.deleteTask(cwd, task.id, task.version);
  assert.equal(deleted.id, task.id);
  assert.equal(existsSync(folder), false);
  assert.equal(core.list(cwd).tasks.some((item) => item.id === task.id), false);
});

// A task confirmed without a Git target (no pipeline): the main agent works in the main workspace.
function confirmedWithoutTarget(cwd) {
  let draft = core.startDraft(cwd, { title: "No Target", mainSession: session });
  draft = core.setDraftState(cwd, draft.id, draft.version, "planning");
  draft = core.setDraftState(cwd, draft.id, draft.version, "reviewing");
  const plan = { schemaVersion: 1, size: "full", specs: [spec("alpha"), spec("beta", { dependsOn: ["alpha"] })], conflicts: [], docs: [], checks: CHECKS };
  writeFileSync(join(cwd, "dev-tasks", "drafts", draft.id, "plan.json"), JSON.stringify(plan));
  draft = core.recordReview(cwd, draft.id, draft.version, { round: 1, verdicts: [], issues: [] });
  draft = core.planReady(cwd, draft.id, draft.version).draft;
  return core.confirmDraft(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: {}, rulings: {} });
}
const finishAll = (item) => ({ steps: item.steps.map((step) => ({ ...step, status: "completed" })), checklist: item.checklist.map((check) => ({ ...check, done: true })) });

test("without a pipeline the server holds a spec back until its dependencies are finished", (t) => {
  const cwd = temp(t);
  let task = confirmedWithoutTarget(cwd);
  assert.equal(task.targetBranch, undefined);
  const beta = () => specOf(task, "beta"), alpha = () => specOf(task, "alpha");
  const update = (specId, patch, by = "agent") => { task = core.updateSpec(cwd, task.id, task.version, specId, patch, by); return task; };
  // beta cannot start, tick a step or an acceptance item, or complete while alpha is open.
  const refused = caught(() => update("beta", { status: "in_progress" }));
  assert.equal(refused?.status, 409);
  assert.match(refused.message, /beta 依赖 alpha/);
  assert.equal(status(() => update("beta", { steps: beta().steps.map((step, index) => index ? step : { ...step, status: "completed" }) })), 409);
  assert.equal(status(() => update("beta", { checklist: beta().checklist.map((check, index) => index ? check : { ...check, done: true }) })), 409);
  assert.equal(status(() => update("beta", finishAll(beta()))), 409);
  assert.equal(beta().status, "pending", "nothing was recorded");
  // alpha has no dependencies; a half-finished alpha still holds beta back.
  update("alpha", { status: "in_progress", steps: alpha().steps.map((step, index) => index ? step : { ...step, status: "completed" }) });
  assert.equal(status(() => update("beta", { status: "in_progress" })), 409);
  // The user's own edits are not held back by the order.
  assert.equal(update("beta", { status: "in_progress" }, "user").specs[1].status, "in_progress");
  update("beta", { status: "pending" }, "user");
  // Finishing alpha (every step and acceptance item) releases beta.
  update("alpha", { ...finishAll(alpha()), status: "completed" });
  update("beta", { status: "in_progress", steps: beta().steps.map((step, index) => index ? step : { ...step, status: "completed" }) });
  assert.equal(beta().status, "in_progress");
  // Undoing progress is always allowed, even when alpha is reopened.
  update("alpha", { checklist: alpha().checklist.map((check, index) => index ? check : { ...check, done: false }) });
  update("beta", { steps: beta().steps.map((step) => ({ ...step, status: "pending" })) });
  assert.equal(beta().steps.every((step) => step.status === "pending"), true);
});

test("a task dropped dependency does not hold a spec back", (t) => {
  const cwd = temp(t);
  let task = confirmedWithoutTarget(cwd);
  task = rewrite(cwd, task.id, (raw) => { raw.specs[0].status = "dropped"; return raw; });
  const next = core.updateSpec(cwd, task.id, task.version, "beta", { status: "in_progress" }, "agent");
  assert.equal(specOf(next, "beta").status, "in_progress");
});

test("the hands-off switch: set on a draft by the user, carried to the task with its decisions; revisions are never hands-off", (t) => {
  const cwd = temp(t);
  let draft = core.startDraft(cwd, { title: "Hands Off", mainSession: session });
  assert.equal(draft.autonomy, undefined);
  assert.equal(status(() => core.setDraftAutonomy(cwd, draft.id, draft.version, "yes")), 400);
  draft = core.setDraftAutonomy(cwd, draft.id, draft.version, "hands-off");
  assert.equal(draft.autonomy, "hands-off");
  assert.equal(core.setDraftAutonomy(cwd, draft.id, draft.version, "manual").autonomy, undefined, "and back");
  draft = core.setDraftAutonomy(cwd, draft.id, core.loadDraft(cwd, draft.id).version, "hands-off");
  draft = core.setDraftState(cwd, draft.id, draft.version, "planning");
  writeFileSync(join(cwd, "dev-tasks", "drafts", draft.id, "plan.json"), JSON.stringify({ schemaVersion: 1, size: "small", specs: [spec("alpha")], conflicts: [], docs: [], checks: CHECKS }));
  draft = core.setDraftState(cwd, draft.id, draft.version, "reviewing");
  draft = core.recordReview(cwd, draft.id, draft.version, { round: 1, verdicts: [], issues: [] });
  draft = core.planReady(cwd, draft.id, draft.version).draft;
  const task = core.confirmDraft(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: {}, rulings: {} });
  assert.equal(task.autonomy, "hands-off");
  assert.deepEqual(task.decisions.filter((item) => item.kind === "autonomy" || item.kind === "confirm").map((item) => item.kind), ["confirm", "autonomy"]);
  assert.match(task.decisions.find((item) => item.kind === "confirm").detail, /无人介入/);
  // Switching a running task off and on again is recorded each time; an ended task is closed to it.
  const off = core.setTaskAutonomy(cwd, task.id, task.version, "manual");
  assert.equal(off.autonomy, undefined);
  assert.equal(core.setTaskAutonomy(cwd, task.id, off.version, "manual").version, off.version, "no change, no new record");
  const on = core.setTaskAutonomy(cwd, task.id, off.version, "hands-off");
  assert.equal(on.decisions.filter((item) => item.kind === "autonomy").length, 3);
  assert.equal(status(() => core.setTaskAutonomy(cwd, task.id, "stale", "manual")), 409);
  const cancelled = core.cancelTask(cwd, task.id, on.version, "x");
  assert.equal(status(() => core.setTaskAutonomy(cwd, task.id, cancelled.version, "manual")), 409);
});

test("a pipeline task's default budget is sized from its plan; a budget the project set, and tasks without a pipeline, keep theirs", (t) => {
  // confirmed(): two code specs with a Git target.
  const sized = confirmed(temp(t));
  assert.equal(sized.budget.maxCalls, 100 + 130 * 2, "100 for the main chat plus 130 per code spec");
  // The project's own budget wins.
  const own = temp(t);
  core.writeConfig(own, {}, core.readConfig(own).version, { budget: { maxCalls: 50, maxCost: null } });
  assert.equal(confirmed(own).budget.maxCalls, 50);
  // Without a target branch there is no pipeline: the plain default stays.
  assert.equal(confirmedWithoutTarget(temp(t)).budget.maxCalls, 300);
  // The floor is the old default: one small spec still gets 300.
  const small = temp(t);
  let draft = core.startDraft(small, { title: "Small", mainSession: session });
  draft = core.setDraftState(small, draft.id, draft.version, "planning");
  writeFileSync(join(small, "dev-tasks", "drafts", draft.id, "plan.json"), JSON.stringify({ schemaVersion: 1, size: "small", specs: [spec("only")], conflicts: [], docs: [], checks: CHECKS }));
  draft = core.setDraftState(small, draft.id, draft.version, "reviewing");
  draft = core.recordReview(small, draft.id, draft.version, { round: 1, verdicts: [], issues: [] });
  draft = core.planReady(small, draft.id, draft.version).draft;
  assert.equal(core.confirmDraft(small, draft.id, draft.version, { doors: {}, approvedTestCases: {}, rulings: {}, targetBranch: "main", targetPath: small }).budget.maxCalls, 300);
});
