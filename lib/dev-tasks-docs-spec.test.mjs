import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

// Phase 4 Task 2: the synthetic documentation sub-spec (`docs`) of full-size pipeline tasks.
const require = createRequire(import.meta.url);
const core = require("../server/dev-tasks/index.cjs");

const temp = (t) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-dev-tasks-docs-"))); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const caught = (fn) => { try { fn(); } catch (error) { return error; } return null; };
const status = (fn) => caught(fn)?.status ?? null;
const session = { engine: "pi", id: "docs-main" };
const sha = (n) => String(n).repeat(40).slice(0, 40);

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
const DOCS = [{ path: "AGENTS.md", change: "describe the feature" }, { path: "docs/product/feature.md", change: "new page", action: "create" }];
const CHANGED = DOCS.map((item) => item.path);
const plan = (specs, docs = DOCS, extra = {}) => ({ schemaVersion: 1, size: specs.length === 1 ? "small" : "full", specs, conflicts: [], docs, checks: CHECKS, ...extra });
const draftDir = (cwd, id) => join(cwd, "dev-tasks", "drafts", id);
function reviewed(cwd, draft, value) {
  draft = core.setDraftState(cwd, draft.id, draft.version, "planning");
  draft = core.setDraftState(cwd, draft.id, draft.version, "reviewing");
  writeFileSync(join(draftDir(cwd, draft.id), "plan.json"), JSON.stringify(value));
  draft = core.recordReview(cwd, draft.id, draft.version, { round: 1, verdicts: [], issues: [] });
  const ready = core.planReady(cwd, draft.id, draft.version);
  assert.deepEqual(ready.errors, []);
  return ready.draft;
}
function confirmed(cwd, value = plan([spec("alpha"), spec("beta", { dependsOn: ["alpha"] })])) {
  const draft = reviewed(cwd, core.startDraft(cwd, { title: "Docs", mainSession: session }), value);
  return core.confirmDraft(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: {}, rulings: {}, targetBranch: "main", targetPath: cwd });
}
const specOf = (task, id) => task.specs.find((item) => item.id === id);
const taskFile = (cwd, id) => join(cwd, "dev-tasks", id, "task.json");
function rewrite(cwd, id, change) {
  const raw = JSON.parse(readFileSync(taskFile(cwd, id), "utf8"));
  writeFileSync(taskFile(cwd, id), JSON.stringify(change(raw), null, 2) + "\n");
  return core.show(cwd, id);
}
const done = (item) => ({ ...item, steps: item.steps.map((s) => ({ ...s, status: "completed" })), checklist: item.checklist.map((c) => ({ ...c, done: true })) });
const mergedRecord = (task, specId, n) => ({ commitSha: sha(n), hiddenRef: `refs/dev-tasks/${task.id}/${specId}`, mergedAt: new Date(Date.UTC(2026, 11, 5, 9, n)).toISOString() });
const wt = (cwd, specId) => ({ worktree: { path: `${cwd}-worktrees/${specId}`, branch: `dev-tasks/x/${specId}`, baseSha: sha(1) } });
/** Marks the given specs merged in task.json. */
function mergeSpecs(cwd, task, ids) {
  return rewrite(cwd, task.id, (raw) => ({ ...raw, status: "in_progress", specs: raw.specs.map((item, i) => ids.includes(item.id) ? { ...done(item), status: "merged", ...wt(cwd, item.id), merge: mergedRecord(task, item.id, i + 2) } : item) }));
}

test("validatePlan checks docs paths, door/action and reserved docs spec ids", () => {
  const base = [spec("alpha"), spec("beta")];
  const errors = (docs, specs = base) => core.validatePlan(plan(specs, docs));
  assert.deepEqual(errors(DOCS), []);
  assert.deepEqual(errors([{ path: "src/README.md", change: "x", door: "one-way" }]), []);
  for (const path of ["/etc/passwd", "../outside.md", "docs/../x.md", "./AGENTS.md", "docs//x.md", "dev-tasks/notes.md", "dev-tasks", "docs\\x.md"]) {
    assert.ok(errors([{ path, change: "x" }]).some((item) => item.includes("docs[0].path")), path);
  }
  assert.ok(errors([{ path: "a.md", change: "x" }, { path: "a.md", change: "y" }]).some((item) => item.includes("重复")));
  assert.ok(errors([{ path: "a.md", change: "x", door: "sideways" }]).some((item) => item.includes("docs[0].door")));
  assert.ok(errors([{ path: "a.md", change: "x", action: "test" }]).some((item) => item.includes("docs[0].action")));
  assert.ok(errors(Array.from({ length: 51 }, (_, i) => ({ path: `d${i}.md`, change: "x" }))).some((item) => item.includes("docs 需要 0–50")));
  // The ids the synthetic docs specs take are always the server's, with or without docs, in any size.
  for (const id of ["docs", "docs-2"]) {
    assert.ok(errors(DOCS, [spec("alpha"), spec(id)]).some((item) => item.includes(`${id}`) && item.includes("保留")), id);
    assert.ok(errors([], [spec("alpha"), spec(id)]).some((item) => item.includes(`${id}`) && item.includes("保留")), `${id} without docs`);
    assert.ok(core.validatePlan(plan([spec(id)])).some((item) => item.includes("保留")), `${id} in a small plan`);
  }
  assert.deepEqual(errors([], [spec("alpha"), spec("docsy"), spec("my-docs")]), [], "only docs and docs-<n> are reserved");
  // A spec's kind is never the plan's to choose.
  for (const kind of ["docs", "fix", "code"]) {
    assert.ok(errors(DOCS, [spec("alpha", { kind }), spec("beta")]).some((item) => item.includes("alpha.kind")), kind);
    assert.ok(core.validatePlan(plan([spec("alpha", { kind })])).some((item) => item.includes("alpha.kind")), `${kind} in a small plan`);
  }
  // The synthetic spec counts against the 20-spec limit.
  const twenty = Array.from({ length: 20 }, (_, i) => spec(`s${i}`));
  assert.ok(errors(DOCS, twenty).some((item) => item.includes("文档子 Spec")));
  assert.deepEqual(errors([], twenty), []);
});

/** Moves a draft to reviewing with `value` as plan.json and one review round; returns planReady's result. */
function submit(cwd, draft, value) {
  draft = core.setDraftState(cwd, draft.id, draft.version, "planning");
  draft = core.setDraftState(cwd, draft.id, draft.version, "reviewing");
  writeFileSync(join(draftDir(cwd, draft.id), "plan.json"), JSON.stringify(value));
  draft = core.recordReview(cwd, draft.id, draft.version, { round: 1, verdicts: [], issues: [] });
  return core.planReady(cwd, draft.id, draft.version);
}

test("a plan spec declaring a kind never reaches confirmation, for new tasks and revisions", (t) => {
  const cwd = temp(t);
  for (const kind of ["docs", "fix"]) {
    const ready = submit(cwd, core.startDraft(cwd, { title: `Kind ${kind}`, mainSession: session }), plan([spec("alpha", { kind }), spec("beta")]));
    assert.equal(ready.draft.state, "reviewing");
    assert.ok(ready.errors.some((item) => item.includes("alpha.kind")), kind);
  }
  // A kind written into plan.json after planReady changes the pinned plan: confirmation is refused.
  const draft = submit(cwd, core.startDraft(cwd, { title: "Late kind", mainSession: session }), plan([spec("alpha"), spec("beta")])).draft;
  writeFileSync(join(draftDir(cwd, draft.id), "plan.json"), JSON.stringify(plan([spec("alpha", { kind: "docs" }), spec("beta")])));
  assert.equal(status(() => core.confirmDraft(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: {}, rulings: {}, targetBranch: "main", targetPath: cwd })), 409);
  // Revisions follow the same rule.
  const task = confirmed(cwd);
  const revision = submit(cwd, core.startRevision(cwd, task.id, task.version), plan([spec("alpha", { kind: "fix" }), spec("beta", { dependsOn: ["alpha"] })]));
  assert.ok(revision.errors.some((item) => item.includes("alpha.kind")));
  assert.equal(status(() => core.confirmRevision(cwd, revision.draft.id, revision.draft.version, { doors: {}, approvedTestCases: {}, rulings: {} })), 409);
  // Only the server's specs are docs.
  assert.deepEqual(core.show(cwd, task.id).specs.map((item) => item.kind), ["code", "code", "docs"]);
});

test("confirming a full plan with docs appends the docs sub-spec depending on every other spec", (t) => {
  const cwd = temp(t);
  const task = confirmed(cwd);
  assert.deepEqual(task.specs.map((item) => [item.id, item.kind]), [["alpha", "code"], ["beta", "code"], ["docs", "docs"]]);
  const docs = specOf(task, "docs");
  assert.equal(docs.title, "Update documentation");
  assert.deepEqual(docs.dependsOn, ["alpha", "beta"]);
  assert.equal(docs.door, "two-way");
  assert.equal(docs.doorSetBy, "ai");
  assert.equal(docs.status, "pending");
  assert.deepEqual(docs.testCases, []);
  assert.deepEqual(docs.checklist.map((item) => item.text), ["Updated AGENTS.md — describe the feature", "Updated docs/product/feature.md — new page"]);
  assert.deepEqual(docs.files, [{ path: "AGENTS.md", action: "modify" }, { path: "docs/product/feature.md", action: "create" }]);
  const md = readFileSync(join(cwd, "dev-tasks", task.id, "specs", "docs", "spec.md"), "utf8");
  assert.match(md, /# Update documentation/);
  assert.match(md, /`docs\/product\/feature\.md`（create）/);
  assert.match(md, /没有测试用例/);
});

test("a docs entry outside AGENTS.md and docs/ may make the docs spec one-way; small tasks get no docs spec", (t) => {
  const cwd = temp(t);
  // An explicit door on AGENTS.md / docs/ entries is ignored: those stay two-way.
  const ignored = confirmed(cwd, plan([spec("alpha"), spec("beta")], [{ path: "AGENTS.md", change: "x", door: "one-way" }, { path: "docs/a.md", change: "y", door: "one-way" }]));
  assert.equal(specOf(ignored, "docs").door, "two-way");
  const oneWay = confirmed(cwd, plan([spec("alpha"), spec("beta")], [{ path: "AGENTS.md", change: "x" }, { path: "public/skills/x/SKILL.md", change: "y", door: "one-way" }]));
  assert.equal(specOf(oneWay, "docs").door, "one-way");
  const small = confirmed(cwd, plan([spec("alpha")]));
  assert.deepEqual(small.specs.map((item) => item.id), ["alpha"]);
  const none = confirmed(cwd, plan([spec("alpha"), spec("beta")], []));
  assert.deepEqual(none.specs.map((item) => item.id), ["alpha", "beta"]);
});

test("spec kind: old records load as code, fix is accepted, unknown kinds are refused", (t) => {
  const cwd = temp(t);
  const task = confirmed(cwd);
  const old = rewrite(cwd, task.id, (raw) => ({ ...raw, specs: raw.specs.map((item) => { const rest = { ...item }; if (item.id === "alpha") delete rest.kind; return rest; }) }));
  assert.equal(specOf(old, "alpha").kind, "code");
  assert.equal(specOf(rewrite(cwd, task.id, (raw) => ({ ...raw, specs: raw.specs.map((item) => item.id === "beta" ? { ...item, kind: "fix" } : item) })), "beta").kind, "fix");
  assert.equal(status(() => rewrite(cwd, task.id, (raw) => ({ ...raw, specs: raw.specs.map((item) => item.id === "beta" ? { ...item, kind: "other" } : item) }))), 400);
});

test("the docs spec waits for every dependency, skips the test gates and keeps review, approval and merge gates", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd);
  const step = (event, data) => { task = core.transition(cwd, task.id, task.version, "docs", event, data); return task; };
  assert.equal(status(() => step("prepare_started")), 409, "dependencies not merged yet");
  task = mergeSpecs(cwd, task, ["alpha"]);
  assert.equal(status(() => step("prepare_started")), 409, "beta is not merged yet");
  task = mergeSpecs(cwd, task, ["alpha", "beta"]);
  step("prepare_started");
  step("prepared", wt(cwd, "docs"));
  assert.equal(specOf(task, "docs").status, "ready");
  assert.equal(status(() => step("dispatched", { role: "implementer", phase: "tests", jobId: "docs-tests" })), 400, "no test phase");
  assert.equal(status(() => step("dispatched", { role: "codeReviewer", phase: "code_review", jobId: "docs-cr0", headSha: sha(8) })), 400, "no review before the docs are written");
  step("dispatched", { role: "implementer", phase: "implement", jobId: "docs-impl" });
  assert.equal(specOf(task, "docs").status, "implementing");
  assert.equal(status(() => step("dispatched", { role: "codeReviewer", phase: "code_review", jobId: "docs-cr0", headSha: sha(8) })), 409, "the implementer is still running");
  step("job_ended", { jobId: "docs-impl", status: "completed" });
  assert.equal(status(() => step("green_verified", { greenSha: sha(8), greenLog: "x.log", exit: 0 })), 400, "no green check");
  assert.equal(status(() => step("red_verified", { redSha: sha(8), redExit: 1, redLog: "x.log" })), 400, "no red check");
  assert.equal(status(() => step("dispatched", { role: "codeReviewer", phase: "code_review", jobId: "docs-cr1" })), 400, "the reviewed commit is required");
  // Docs write guard: the review needs the changed paths, and only the listed docs paths may change.
  assert.equal(status(() => step("dispatched", { role: "codeReviewer", phase: "code_review", jobId: "docs-cr1", headSha: sha(8) })), 400, "the changed paths are required");
  const outside = caught(() => step("dispatched", { role: "codeReviewer", phase: "code_review", jobId: "docs-cr1", headSha: sha(8), changedFiles: ["AGENTS.md", "lib/alpha.ts"] }));
  assert.equal(outside?.status, 409);
  assert.match(outside.message, /lib\/alpha\.ts/);
  step("dispatched", { role: "codeReviewer", phase: "code_review", jobId: "docs-cr1", headSha: sha(8), changedFiles: ["AGENTS.md"] });
  step("job_ended", { jobId: "docs-cr1", status: "completed" });
  step("code_review_recorded", { jobId: "docs-cr1", specAxis: "fail", standardsAxis: "pass", issues: [{ id: "i1", severity: "important", text: "stale" }] });
  assert.equal(specOf(task, "docs").status, "fixing");
  step("dispatched", { role: "implementer", phase: "fix", jobId: "docs-fix" });
  step("job_ended", { jobId: "docs-fix", status: "completed" });
  step("dispatched", { role: "codeReviewer", phase: "code_review", jobId: "docs-cr2", headSha: sha(7), changedFiles: CHANGED });
  step("job_ended", { jobId: "docs-cr2", status: "completed" });
  step("code_review_recorded", { jobId: "docs-cr2", specAxis: "pass", standardsAxis: "pass", issues: [] });
  assert.equal(specOf(task, "docs").status, "ready_to_merge");
  // No test gate is required; the reviewed commit, a clean target and the branch still are.
  assert.deepEqual(core.canMerge(task, "docs", { targetClean: true, currentBranch: "main", headSha: sha(7), changedFiles: CHANGED }), []);
  assert.ok(core.canMerge(task, "docs", { targetClean: true, currentBranch: "main", headSha: sha(6), changedFiles: CHANGED }).some((item) => item.includes("评审后")));
  assert.ok(core.canMerge(task, "docs", { targetClean: false, currentBranch: "main", headSha: sha(7), changedFiles: CHANGED }).some((item) => item.includes("未提交")));
  assert.ok(core.canMerge(task, "docs", { targetClean: true, currentBranch: "main", headSha: sha(7) }).some((item) => item.includes("文件列表")), "no changed-path list");
  assert.ok(core.canMerge(task, "docs", { targetClean: true, currentBranch: "main", headSha: sha(7), changedFiles: [...CHANGED, "lib/beta.ts"] }).some((item) => item.includes("lib/beta.ts")));
  assert.equal(status(() => core.transition(cwd, task.id, task.version, "docs", "merge_started", { targetClean: true, currentBranch: "main", headSha: sha(7), changedFiles: ["server/x.cjs"] })), 409);
  // A code spec still needs its test gate.
  assert.ok(core.canMerge(task, "alpha", { targetClean: true, currentBranch: "main", headSha: sha(7) }).some((item) => item.includes("测试关卡")));
  step("merge_started", { targetClean: true, currentBranch: "main", headSha: sha(7), changedFiles: CHANGED });
  step("merged", { commitSha: sha(9), hiddenRef: `refs/dev-tasks/${task.id}/docs` });
  assert.equal(specOf(task, "docs").status, "merged");
});

test("a one-way docs spec waits for the user's approval of the reviewed commit", (t) => {
  const cwd = temp(t);
  let task = confirmed(cwd, plan([spec("alpha"), spec("beta")], [{ path: "src/README.md", change: "x", door: "one-way" }]));
  task = mergeSpecs(cwd, task, ["alpha", "beta"]);
  const step = (event, data) => { task = core.transition(cwd, task.id, task.version, "docs", event, data); return task; };
  step("prepare_started"); step("prepared", wt(cwd, "docs"));
  step("dispatched", { role: "implementer", phase: "implement", jobId: "d-impl" }); step("job_ended", { jobId: "d-impl" });
  step("dispatched", { role: "codeReviewer", phase: "code_review", jobId: "d-cr", headSha: sha(7), changedFiles: ["src/README.md"] }); step("job_ended", { jobId: "d-cr" });
  step("code_review_recorded", { jobId: "d-cr", specAxis: "pass", standardsAxis: "pass", issues: [] });
  assert.equal(specOf(task, "docs").status, "awaiting_approval");
  assert.ok(core.canMerge(task, "docs", { targetClean: true, currentBranch: "main", headSha: sha(7), changedFiles: ["src/README.md"] }).some((item) => item.includes("单向门")));
  task = core.approveSpec(cwd, task.id, task.version, "docs");
  assert.deepEqual(core.canMerge(task, "docs", { targetClean: true, currentBranch: "main", headSha: sha(7), changedFiles: ["src/README.md"] }), []);
});

function revise(cwd, task, value) {
  let draft = core.startRevision(cwd, task.id, task.version);
  draft = reviewed(cwd, draft, value);
  return core.confirmRevision(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: {}, rulings: {} });
}

test("a revision keeps, resets, re-adds or drops the docs spec with plan.docs", (t) => {
  const cwd = temp(t);
  const specs = [spec("alpha"), spec("beta", { dependsOn: ["alpha"] })];
  let task = confirmed(cwd);
  // Unchanged docs: kept.
  let result = revise(cwd, task, plan(specs));
  assert.ok(result.revision.kept.includes("docs"), JSON.stringify(result.revision));
  task = result.task;
  // The docs spec has started: a changed docs list restarts it at pending.
  task = rewrite(cwd, task.id, (raw) => ({ ...raw, specs: raw.specs.map((item) => item.id === "docs" ? { ...item, status: "implementing", ...wt(cwd, "docs") } : item) }));
  result = revise(cwd, task, plan(specs, [{ path: "AGENTS.md", change: "describe it differently" }]));
  assert.ok(result.revision.changed.includes("docs"), JSON.stringify(result.revision));
  assert.equal(specOf(result.task, "docs").status, "pending");
  assert.deepEqual(specOf(result.task, "docs").checklist.map((item) => item.text), ["Updated AGENTS.md — describe it differently"]);
  assert.match(readFileSync(join(cwd, "dev-tasks", task.id, "specs", "docs", "spec.md"), "utf8"), /describe it differently/);
  // A new code spec changes the docs spec's dependencies.
  result = revise(cwd, result.task, plan([...specs, spec("gamma")], [{ path: "AGENTS.md", change: "describe it differently" }]));
  assert.deepEqual(specOf(result.task, "docs").dependsOn, ["alpha", "beta", "gamma"]);
  assert.ok(result.revision.changed.includes("docs"));
  // Cleared docs: dropped.
  result = revise(cwd, result.task, plan([...specs, spec("gamma")], []));
  assert.ok(result.revision.dropped.includes("docs"));
  assert.equal(specOf(result.task, "docs").status, "dropped");
  // Docs again: the dropped (never merged) docs spec restarts under its id.
  result = revise(cwd, result.task, plan([...specs, spec("gamma")]));
  assert.equal(specOf(result.task, "docs").status, "pending");
  assert.ok(result.revision.changed.includes("docs"));
});

test("a merged docs spec is never changed: changed docs add docs-2, cleared docs drop it as a merged drop", (t) => {
  const cwd = temp(t);
  const specs = [spec("alpha"), spec("beta", { dependsOn: ["alpha"] })];
  let task = mergeSpecs(cwd, confirmed(cwd), ["alpha", "beta", "docs"]);
  let result = revise(cwd, task, plan(specs));
  assert.ok(result.revision.kept.includes("docs"), "unchanged docs stay merged");
  result = revise(cwd, result.task, plan(specs, [{ path: "AGENTS.md", change: "more" }]));
  assert.deepEqual(result.revision.added, ["docs-2"], JSON.stringify(result.revision));
  assert.equal(specOf(result.task, "docs").status, "merged");
  const second = specOf(result.task, "docs-2");
  assert.deepEqual([second.kind, second.status, second.dependsOn], ["docs", "pending", ["alpha", "beta"]]);
  assert.deepEqual(second.checklist.map((item) => item.text), ["Updated AGENTS.md — more"]);
  assert.ok(existsSync(join(cwd, "dev-tasks", task.id, "specs", "docs-2", "spec.md")));
  // Unchanged again: docs-2 kept, docs untouched.
  result = revise(cwd, result.task, plan(specs, [{ path: "AGENTS.md", change: "more" }]));
  assert.ok(result.revision.kept.includes("docs-2") && result.revision.kept.includes("docs"), JSON.stringify(result.revision));
  // Cleared: every docs spec drops; the merged one can be reverted.
  result = revise(cwd, result.task, plan(specs, []));
  assert.deepEqual(result.revision.dropped.sort(), ["docs", "docs-2"]);
  assert.deepEqual(result.revision.droppedMerged, ["docs"]);
  task = result.task;
  assert.equal(specOf(task, "docs").merge.commitSha, sha(4));
});
