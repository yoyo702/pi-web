import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const core = require("../server/dev-tasks/index.cjs");

const temp = (t) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-dev-tasks-plan-"))); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const status = (fn) => { try { fn(); } catch (error) { return error.status; } return null; };
const session = { engine: "pi", id: "abc-123" };

function spec(id, overrides = {}) {
  return {
    id, title: `Spec ${id}`, position: "first part", goal: "do the thing", scope: "only this",
    acceptance: ["works", "is fast"], steps: ["write test", "implement"],
    files: [{ path: `lib/${id}.ts`, action: "create" }, { path: `lib/${id}.test.mjs`, action: "test" }],
    interfaces: { consumes: [], produces: [`${id}()`] }, constraints: ["no network"], reviewFocus: ["edge cases"],
    door: "two-way", doorReason: "internal only", dependsOn: [],
    testCases: [
      { id: "t1", acceptance: 0, given: "a", when: "b", then: "c", kind: "unit", file: `lib/${id}.test.mjs` },
      { id: "t2", acceptance: 1, given: "a", when: "b", then: "fast", kind: "unit", file: `lib/${id}.test.mjs` },
    ],
    ...overrides,
  };
}
function plan(overrides = {}) {
  return { schemaVersion: 1, size: "full", specs: [spec("alpha"), spec("beta", { door: "one-way", doorReason: "changes a config format" })], conflicts: [], docs: [{ path: "AGENTS.md", change: "describe alpha" }], ...overrides };
}

function reviewingDraft(cwd, value = plan()) {
  let draft = core.startDraft(cwd, { title: "Plan Flow", mainSession: session });
  draft = core.setDraftState(cwd, draft.id, draft.version, "planning");
  draft = core.setDraftState(cwd, draft.id, draft.version, "reviewing");
  writeFileSync(join(cwd, "dev-tasks", "drafts", draft.id, "plan.json"), JSON.stringify(value, null, 2));
  return draft;
}
const issue = (id, severity, text = `issue ${id}`) => ({ id, severity, target: "plan", text });

// A draft awaiting confirmation with one unresolved important issue ("i2").
function awaiting(cwd) {
  let draft = reviewingDraft(cwd);
  draft = core.recordReview(cwd, draft.id, draft.version, { round: 1, verdicts: [], issues: [issue("i1", "critical"), issue("i2", "important"), issue("i3", "minor")] });
  draft = core.recordReview(cwd, draft.id, draft.version, {
    round: 2, verdicts: [{ issueId: "i1", resolved: true }, { issueId: "i2", resolved: false }], issues: [],
    replies: [{ issueId: "i1", action: "changed", note: "fixed" }, { issueId: "i2", action: "rebutted", note: "not needed" }],
  });
  return core.planReady(cwd, draft.id, draft.version);
}

test("valid plan has no errors", () => {
  assert.deepEqual(core.validatePlan(plan()), []);
});

test("small size requires exactly one spec", () => {
  assert.ok(core.validatePlan(plan({ size: "small" })).length > 0);
  assert.deepEqual(core.validatePlan(plan({ size: "small", specs: [spec("alpha")] })), []);
  assert.ok(core.validatePlan(plan({ size: "full", specs: [spec("alpha")] })).length > 0);
});

test("uncovered acceptance is an error", () => {
  const value = plan();
  value.specs[0].testCases = value.specs[0].testCases.filter((item) => item.acceptance !== 1);
  const errors = core.validatePlan(value);
  assert.ok(errors.some((error) => error.includes("acceptance")), errors.join("\n"));
});

test("shared file without dependency is an error", () => {
  const shared = { path: "lib/a.ts", action: "modify" };
  const value = plan();
  value.specs[0].files.push(shared);
  value.specs[1].files.push(shared);
  const errors = core.validatePlan(value);
  assert.ok(errors.some((error) => error.includes("lib/a.ts")), errors.join("\n"));
  value.specs[1].dependsOn = ["alpha"];
  assert.deepEqual(core.validatePlan(value), []);
});

test("dependency cycles are errors", () => {
  const value = plan({ specs: [spec("alpha", { dependsOn: ["gamma"] }), spec("beta", { dependsOn: ["alpha"] }), spec("gamma", { dependsOn: ["beta"] })] });
  assert.ok(core.validatePlan(value).some((error) => error.includes("环")));
  assert.ok(core.validatePlan(plan({ specs: [spec("alpha", { dependsOn: ["missing"] }), spec("beta")] })).length > 0);
});

test("fourth review round is rejected", (t) => {
  const cwd = temp(t);
  let draft = reviewingDraft(cwd);
  assert.equal(status(() => core.recordReview(cwd, draft.id, draft.version, { round: 2, verdicts: [], issues: [] })), 400);
  for (const round of [1, 2, 3]) draft = core.recordReview(cwd, draft.id, draft.version, { round, verdicts: [], issues: [] });
  assert.equal(status(() => core.recordReview(cwd, draft.id, draft.version, { round: 4, verdicts: [], issues: [] })), 400);
  assert.equal(core.loadReview(cwd, draft.id).review.rounds.length, 3);
});

test("planReady keeps unresolved important issues as disputes", (t) => {
  const cwd = temp(t);
  const ready = awaiting(cwd);
  assert.deepEqual(ready.errors, []);
  assert.equal(ready.draft.state, "awaiting_confirmation");
  assert.deepEqual(ready.disputes.map((item) => item.id), ["i2"]);
  assert.equal(ready.disputes[0].severity, "important");
  assert.equal(ready.disputes[0].lastReply.note, "not needed");
  const loaded = core.loadPlan(cwd, ready.draft.id);
  assert.equal(loaded.plan.specs.length, 2);
  assert.deepEqual(loaded.disputes.map((item) => item.id), ["i2"]);
});

test("planReady with an invalid plan keeps the draft reviewing", (t) => {
  const cwd = temp(t);
  let draft = reviewingDraft(cwd, plan({ size: "small" }));
  draft = core.recordReview(cwd, draft.id, draft.version, { round: 1, verdicts: [], issues: [] });
  const ready = core.planReady(cwd, draft.id, draft.version);
  assert.ok(ready.errors.length > 0);
  assert.equal(core.loadDraft(cwd, draft.id).state, "reviewing");
  assert.equal(core.loadDraft(cwd, draft.id).version, draft.version);
});

test("confirm requires one-way test approvals and rulings", (t) => {
  const cwd = temp(t);
  const { draft } = awaiting(cwd);
  assert.equal(status(() => core.confirmDraft(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: {}, rulings: { i2: "keep it" } })), 400);
  assert.equal(status(() => core.confirmDraft(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: { beta: true }, rulings: {} })), 400);
  assert.equal(status(() => core.confirmDraft(cwd, draft.id, draft.version, { doors: { alpha: "one-way" }, approvedTestCases: { beta: true }, rulings: { i2: "keep it" } })), 400, "a door raised by the user also needs approved tests");
  const task = core.confirmDraft(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: { beta: true }, rulings: { i2: "keep it" } });
  assert.equal(task.schemaVersion, 2);
  assert.equal(task.stage, "implementation");
  assert.deepEqual(task.specs.map((item) => [item.id, item.door, item.doorSetBy]), [["alpha", "two-way", "ai"], ["beta", "one-way", "ai"], ["docs", "two-way", "ai"]]);
  assert.equal(task.specs[0].checklist.length, 2);
  assert.ok(task.decisions.some((item) => item.kind === "tests" && item.specId === "beta" && item.by === "user"));
  assert.ok(task.decisions.some((item) => item.kind === "ruling" && item.detail.includes("keep it")));
  const folder = join(cwd, "dev-tasks", task.id);
  assert.equal(JSON.parse(readFileSync(join(folder, "task.json"), "utf8")).schemaVersion, 2);
  assert.ok(readFileSync(join(folder, "specs", "alpha", "spec.md"), "utf8").includes("Spec alpha"));
  const review = readFileSync(join(folder, "plan-review.md"), "utf8");
  assert.ok(review.includes("issue i2") && review.includes("keep it"));
  for (const name of ["requirements", "research", "progress", "summary"]) assert.ok(existsSync(join(folder, `${name}.md`)));
  const confirmed = core.loadDraft(cwd, draft.id);
  assert.equal(confirmed.state, "confirmed");
  assert.equal(confirmed.taskId, task.id);
  const listed = core.list(cwd);
  assert.deepEqual(listed.tasks.map((item) => item.id), [task.id]);
  assert.deepEqual(listed.drafts.map((item) => item.id), [draft.id]);
  assert.equal(core.show(cwd, task.id).schemaVersion, 2);
});

test("user door changes are recorded at confirmation", (t) => {
  const cwd = temp(t);
  const { draft } = awaiting(cwd);
  const task = core.confirmDraft(cwd, draft.id, draft.version, { doors: { beta: "two-way" }, approvedTestCases: {}, rulings: { i2: "drop it" } });
  assert.deepEqual(task.specs.map((item) => [item.door, item.doorSetBy]), [["two-way", "ai"], ["two-way", "user"], ["two-way", "ai"]]);
  assert.ok(task.decisions.some((item) => item.kind === "door" && item.specId === "beta" && item.by === "user"));
});

test("confirm with a stale draft version is 409", (t) => {
  const cwd = temp(t);
  const { draft } = awaiting(cwd);
  const input = { doors: {}, approvedTestCases: { beta: true }, rulings: { i2: "ok" } };
  assert.equal(status(() => core.confirmDraft(cwd, draft.id, "0".repeat(64), input)), 409);
  const reviewing = reviewingDraft(cwd);
  assert.equal(status(() => core.confirmDraft(cwd, reviewing.id, reviewing.version, input)), 409);
  core.confirmDraft(cwd, draft.id, draft.version, input);
  assert.equal(status(() => core.confirmDraft(cwd, draft.id, draft.version, input)), 409);
});

test("plan edited after planReady cannot be confirmed", (t) => {
  const cwd = temp(t);
  const { draft } = awaiting(cwd);
  writeFileSync(join(cwd, "dev-tasks", "drafts", draft.id, "plan.json"), JSON.stringify(plan({ docs: [] })));
  assert.equal(status(() => core.confirmDraft(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: { beta: true }, rulings: { i2: "ok" } })), 409);
});

function confirmed(cwd) {
  const { draft } = awaiting(cwd);
  return core.confirmDraft(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: { beta: true }, rulings: { i2: "ok" } });
}

test("agent cannot downgrade a door", (t) => {
  const cwd = temp(t);
  const task = confirmed(cwd);
  const error = (() => { try { core.setSpecDoor(cwd, task.id, task.version, "beta", "two-way", "agent"); } catch (cause) { return cause; } })();
  assert.equal(error.status, 403);
  assert.equal(error.message, "只有用户可以把不可逆降为可撤回");
  const raised = core.setSpecDoor(cwd, task.id, task.version, "alpha", "one-way", "agent");
  assert.equal(raised.specs[0].door, "one-way");
  assert.equal(raised.specs[0].doorSetBy, "ai");
  assert.ok(raised.decisions.some((item) => item.kind === "door" && item.specId === "alpha" && item.by === "agent"));
});

test("an agent may only tick confirmed acceptance items, never rewrite, add or drop them", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  const alpha = task.specs[0];
  const attempt = (checklist) => { try { core.updateSpec(cwd, task.id, task.version, "alpha", { checklist }, "agent"); } catch (error) { return error; } return null; };
  for (const [label, checklist] of [
    ["changed text", alpha.checklist.map((item, i) => i ? item : { ...item, text: "easier" })],
    ["added item", [...alpha.checklist, { id: "acceptance-9", text: "extra", done: false }]],
    ["dropped item", alpha.checklist.slice(1)],
    ["renamed id", alpha.checklist.map((item, i) => i ? item : { ...item, id: "acceptance-x" })],
  ]) {
    const error = attempt(checklist);
    assert.equal(error?.status, 403, label);
    assert.match(error.message, /验收/, label);
  }
  task = core.updateSpec(cwd, task.id, task.version, "alpha", { checklist: alpha.checklist.map((item, i) => i ? item : { ...item, done: true }) }, "agent");
  assert.equal(task.specs[0].checklist[0].done, true);
  // Steps stay editable by the agent.
  task = core.updateSpec(cwd, task.id, task.version, "alpha", { steps: [...alpha.steps, { id: "step-9", text: "extra step", status: "pending" }] }, "agent");
  assert.equal(task.specs[0].steps.length, alpha.steps.length + 1);
});

test("test cases must point at an existing acceptance item of their spec", (t) => {
  const cwd = temp(t);
  const task = confirmed(cwd);
  const file = join(cwd, "dev-tasks", task.id, "task.json");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  raw.specs[0].testCases[0].acceptance = raw.specs[0].checklist.length;
  writeFileSync(file, JSON.stringify(raw, null, 2));
  assert.equal(status(() => core.show(cwd, task.id)), 400);
  assert.match(core.list(cwd).warnings.join("\n"), new RegExp(task.id));
});

test("user can downgrade a door and it is recorded", (t) => {
  const cwd = temp(t);
  const task = confirmed(cwd);
  const next = core.setSpecDoor(cwd, task.id, task.version, "beta", "two-way", "user");
  assert.equal(next.specs[1].door, "two-way");
  assert.equal(next.specs[1].doorSetBy, "user");
  const last = next.decisions.at(-1);
  assert.deepEqual([last.kind, last.specId, last.by], ["door", "beta", "user"]);
  assert.equal(status(() => core.setSpecDoor(cwd, task.id, task.version, "beta", "one-way", "user")), 409);
});

test("finishing all specs moves the task to review; only the user's completeTask completes it", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  const finish = (current, specId) => {
    const target = current.specs.find((item) => item.id === specId);
    return core.updateSpec(cwd, current.id, current.version, specId, {
      status: "completed",
      steps: target.steps.map((item) => ({ ...item, status: "completed" })),
      checklist: target.checklist.map((item) => ({ ...item, done: true })),
    }, "agent");
  };
  assert.equal(status(() => core.updateSpec(cwd, task.id, task.version, "alpha", { status: "completed" }, "agent")), 400);
  task = core.updateSpec(cwd, task.id, task.version, "alpha", { status: "in_progress" }, "agent");
  assert.equal(task.status, "in_progress");
  task = finish(task, "alpha");
  assert.equal(task.status, "in_progress");
  assert.equal(task.stage, "implementation");
  assert.equal(status(() => core.completeTask(cwd, task.id, task.version)), 400, "not in review yet");
  task = finish(task, "beta");
  // The docs sub-spec (appended for the plan's docs entry) is part of the task too.
  assert.equal(task.status, "in_progress");
  task = finish(task, "docs");
  assert.equal(task.status, "review");
  assert.equal(task.stage, "review");
  assert.equal(status(() => core.completeTask(cwd, task.id, "stale")), 409);
  const reviewed = task;
  task = core.completeTask(cwd, task.id, task.version);
  assert.equal(task.status, "completed");
  assert.equal(task.stage, "done");
  const last = task.decisions.at(-1);
  assert.deepEqual([last.kind, last.by], ["confirm", "user"]);
  assert.match(last.detail, /完成/);
  assert.equal(status(() => core.completeTask(cwd, task.id, task.version)), 400, "already completed");
  // An agent toggling an item off reopens the spec and the task; ticking it again lands in review, not completed.
  const beta = task.specs[1];
  task = core.updateSpec(cwd, task.id, task.version, "beta", { checklist: beta.checklist.map((item, index) => index ? item : { ...item, done: false }) }, "agent");
  assert.equal(task.specs[1].status, "in_progress");
  assert.equal(task.status, "in_progress");
  assert.equal(task.stage, "implementation");
  task = finish(task, "beta");
  assert.equal(task.status, "review");
  assert.ok(reviewed.version);
  assert.equal(status(() => core.update(cwd, task.id, task.version, { title: "x" })), 400, "v1 update refuses v2 tasks");
});

test("a confirmed-pending draft can be sent back for review", (t) => {
  const cwd = temp(t);
  const { draft } = awaiting(cwd);
  assert.ok(draft.planVersion && draft.reviewVersion);
  const back = core.setDraftState(cwd, draft.id, draft.version, "reviewing");
  assert.equal(back.state, "reviewing");
  assert.equal(back.planVersion, undefined);
  assert.equal(back.reviewVersion, undefined);
  assert.equal(status(() => core.confirmDraft(cwd, draft.id, back.version, { doors: {}, approvedTestCases: { beta: true }, rulings: { i2: "ok" } })), 409);
  // The third (last) round resolves the dispute; it can be confirmed again after planReady.
  const next = core.recordReview(cwd, draft.id, back.version, { round: 3, verdicts: [{ issueId: "i2", resolved: true }], issues: [] });
  const ready = core.planReady(cwd, draft.id, next.version);
  assert.deepEqual(ready.disputes, []);
  const task = core.confirmDraft(cwd, draft.id, ready.draft.version, { doors: {}, approvedTestCases: { beta: true }, rulings: {} });
  assert.equal(task.schemaVersion, 2);
  const again = awaiting(cwd).draft;
  assert.equal(core.setDraftState(cwd, again.id, again.version, "planning").state, "planning");
});

test("editing review.json after planReady blocks confirmation", (t) => {
  const cwd = temp(t);
  const { draft } = awaiting(cwd);
  const file = join(cwd, "dev-tasks", "drafts", draft.id, "review.json");
  const review = JSON.parse(readFileSync(file, "utf8"));
  review.rounds[0].issues[1].severity = "minor";
  writeFileSync(file, JSON.stringify(review));
  assert.equal(status(() => core.confirmDraft(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: { beta: true }, rulings: {} })), 409);
});

test("malformed review.json is a clear 400", (t) => {
  const cwd = temp(t);
  const draft = reviewingDraft(cwd);
  const file = join(cwd, "dev-tasks", "drafts", draft.id, "review.json");
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, rounds: [{ round: 1, verdicts: [], issues: [{ id: "i1", severity: "bogus", target: "plan", text: "x" }], replies: [] }] }));
  const error = (() => { try { core.loadReview(cwd, draft.id); } catch (cause) { return cause; } })();
  assert.equal(error.status, 400);
  assert.match(error.message, /review\.json/);
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, rounds: [{ round: 2, verdicts: [], issues: [], replies: [] }] }));
  assert.equal(status(() => core.loadReview(cwd, draft.id)), 400);
});

test("planReady with zero review rounds returns errors and keeps the state", (t) => {
  const cwd = temp(t);
  const draft = reviewingDraft(cwd);
  const ready = core.planReady(cwd, draft.id, draft.version);
  assert.ok(ready.errors.some((error) => error.includes("评审")));
  const stored = core.loadDraft(cwd, draft.id);
  assert.equal(stored.state, "reviewing");
  assert.equal(stored.version, draft.version);
});

test("recordReview on a draft that is not reviewing is 409", (t) => {
  const cwd = temp(t);
  let draft = core.startDraft(cwd, { title: "Early", mainSession: session });
  draft = core.setDraftState(cwd, draft.id, draft.version, "planning");
  assert.equal(status(() => core.recordReview(cwd, draft.id, draft.version, { round: 1, verdicts: [], issues: [] })), 409);
});

test("replies only reference issues from earlier rounds", (t) => {
  const cwd = temp(t);
  const draft = reviewingDraft(cwd);
  assert.equal(status(() => core.recordReview(cwd, draft.id, draft.version, { round: 1, verdicts: [], issues: [issue("i1", "important")], replies: [{ issueId: "i1", action: "changed", note: "done" }] })), 400);
  assert.equal(status(() => core.recordReview(cwd, draft.id, draft.version, { round: 1, verdicts: [{ issueId: "i1", resolved: true }], issues: [issue("i1", "important")] })), 400);
  assert.equal(core.loadReview(cwd, draft.id).review.rounds.length, 0);
});

test("plan checks are validated and copied on confirm", (t) => {
  const checks = { install: "npm ci", baseline: ["npm run lint", "node_modules/.bin/tsc --noEmit"], test: "node --test {files}", postMerge: ["npm test"], timeoutSeconds: 900, linkDependencies: false };
  assert.deepEqual(core.validatePlan(plan({ checks })), []);
  assert.deepEqual(core.validatePlan(plan({ checks: { baseline: [], test: "npm test", postMerge: [] } })), []);
  for (const [label, bad] of [
    ["not an object", "npm test"],
    ["too many baseline", { ...checks, baseline: Array.from({ length: 11 }, () => "x") }],
    ["empty baseline item", { ...checks, baseline: [""] }],
    ["missing test", { ...checks, test: undefined }],
    ["long test", { ...checks, test: "x".repeat(2001) }],
    ["too many postMerge", { ...checks, postMerge: Array.from({ length: 11 }, () => "x") }],
    ["long install", { ...checks, install: "x".repeat(2001) }],
    ["short timeout", { ...checks, timeoutSeconds: 59 }],
    ["long timeout", { ...checks, timeoutSeconds: 3601 }],
    ["fractional timeout", { ...checks, timeoutSeconds: 90.5 }],
    ["unknown key", { ...checks, deploy: "rm -rf /" }],
    ["non-boolean linkDependencies", { ...checks, linkDependencies: "no" }],
  ]) {
    const errors = core.validatePlan(plan({ checks: bad }));
    assert.ok(errors.some((error) => error.includes("checks")), `${label}: ${errors.join("\n")}`);
  }
  const cwd = temp(t);
  let draft = reviewingDraft(cwd, plan({ checks }));
  draft = core.recordReview(cwd, draft.id, draft.version, { round: 1, verdicts: [], issues: [] });
  draft = core.planReady(cwd, draft.id, draft.version).draft;
  const input = { doors: {}, approvedTestCases: { beta: true }, rulings: {} };
  assert.equal(status(() => core.confirmDraft(cwd, draft.id, draft.version, { ...input, targetBranch: "HEAD", targetPath: cwd })), 400, "a detached HEAD is not a branch");
  assert.equal(status(() => core.confirmDraft(cwd, draft.id, draft.version, { ...input, targetBranch: "main", targetPath: cwd, targetRelative: "../up" })), 400, "targetRelative stays inside the repository");
  assert.equal(status(() => core.confirmDraft(cwd, draft.id, draft.version, { ...input, targetBranch: "main", targetPath: "relative" })), 400);
  const task = core.confirmDraft(cwd, draft.id, draft.version, { ...input, targetBranch: "main", targetPath: cwd });
  assert.deepEqual(task.checks, checks);
  assert.deepEqual([task.targetBranch, task.targetPath], ["main", cwd]);
  const stored = JSON.parse(readFileSync(join(cwd, "dev-tasks", task.id, "task.json"), "utf8"));
  assert.deepEqual(stored.checks, checks);
  // A plan without checks still confirms; the task simply has none.
  const other = confirmed(cwd);
  assert.equal(other.checks, undefined);
});

test("a spec's optional context entries are validated: relative repository paths with a reason, unique, at most 20", () => {
  const withContext = (context) => core.validatePlan(plan({ specs: [spec("alpha", { context }), spec("beta")] }));
  assert.deepEqual(withContext([{ path: "AGENTS.md", reason: "conventions" }, { path: "lib/", reason: "layout" }]), []);
  assert.deepEqual(withContext(undefined), []);
  assert.ok(withContext([{ path: "/etc/passwd", reason: "x" }]).some((error) => /context\[0\]\.path 无效/.test(error)));
  assert.ok(withContext([{ path: "../secret", reason: "x" }]).some((error) => /path 无效/.test(error)));
  assert.ok(withContext([{ path: "dev-tasks/x.json", reason: "x" }]).some((error) => /path 无效/.test(error)));
  assert.ok(withContext([{ path: "a.md", reason: "x" }, { path: "a.md", reason: "y" }]).some((error) => /重复/.test(error)));
  assert.ok(withContext([{ path: "a.md" }]).some((error) => /reason/.test(error)));
  assert.ok(withContext(Array.from({ length: 21 }, (_, index) => ({ path: `f${index}.md`, reason: "x" }))).length > 0);
});
