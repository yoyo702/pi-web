import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const core = require("../server/dev-tasks/index.cjs");

const temp = (t) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-dev-tasks-cli-"))); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const cli = (cwd, args, tool = join(cwd, "dev-tasks", "task.cjs")) => spawnSync(process.execPath, [tool, ...args], { cwd, encoding: "utf8" });
const run = (cwd, command, args) => { const r = spawnSync(command, args, { cwd, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); };
const session = { engine: "pi", id: "abc-123" };

function spec(id) {
  return {
    id, title: `Spec ${id}`, position: "p", goal: "g", scope: "s", acceptance: ["works"], steps: ["step"],
    files: [{ path: `lib/${id}.ts`, action: "create" }, { path: `lib/${id}.test.mjs`, action: "test" }],
    interfaces: { consumes: [], produces: ["x()"] }, constraints: ["c"], reviewFocus: ["r"],
    door: "one-way", doorReason: "format change", dependsOn: [],
    testCases: [{ id: "t1", acceptance: 0, given: "a", when: "b", then: "c", kind: "unit", file: `lib/${id}.test.mjs` }],
  };
}

function confirmedTask(cwd) {
  core.setup(cwd);
  let draft = core.startDraft(cwd, { title: "Cli Flow", mainSession: session });
  draft = core.setDraftState(cwd, draft.id, draft.version, "planning");
  draft = core.setDraftState(cwd, draft.id, draft.version, "reviewing");
  writeFileSync(join(cwd, "dev-tasks", "drafts", draft.id, "plan.json"), JSON.stringify({ schemaVersion: 1, size: "small", specs: [spec("alpha")], conflicts: [], docs: [{ path: "AGENTS.md", change: "x" }] }));
  draft = core.recordReview(cwd, draft.id, draft.version, { round: 1, verdicts: [], issues: [] });
  draft = core.planReady(cwd, draft.id, draft.version).draft;
  return core.confirmDraft(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: { alpha: true }, rulings: {} });
}

test("draft-start then plan-ready reports validation errors as JSON", (t) => {
  const cwd = temp(t);
  core.setup(cwd);
  const started = cli(cwd, ["draft-start", "--title", "Plan Me", "--session", "abc-123"]);
  assert.equal(started.status, 0, started.stderr);
  let draft = JSON.parse(started.stdout);
  assert.equal(draft.mainSession.id, "abc-123");
  assert.equal(JSON.parse(cli(cwd, ["draft-show", draft.id]).stdout).id, draft.id);
  for (const state of ["planning", "reviewing"]) {
    const moved = cli(cwd, ["draft-state", draft.id, "--version", draft.version, "--state", state]);
    assert.equal(moved.status, 0, moved.stderr);
    draft = JSON.parse(moved.stdout);
  }
  const ready = cli(cwd, ["plan-ready", draft.id, "--version", draft.version]);
  assert.equal(ready.status, 0, ready.stderr);
  assert.match(JSON.parse(ready.stdout).errors[0], /plan\.json/);
});

test("spec-door cannot downgrade, spec-update works", (t) => {
  const cwd = temp(t);
  const task = confirmedTask(cwd);
  const down = cli(cwd, ["spec-door", task.id, "alpha", "--version", task.version, "--door", "two-way"]);
  assert.equal(down.status, 1);
  assert.match(down.stderr, /只有用户/);
  const file = join(cwd, "patch.json");
  writeFileSync(file, JSON.stringify({ status: "in_progress" }));
  const updated = cli(cwd, ["spec-update", task.id, "alpha", "--version", task.version, "--file", file]);
  assert.equal(updated.status, 0, updated.stderr);
  assert.equal(JSON.parse(updated.stdout).specs[0].status, "in_progress");
});

test("check on a v2 task is a clear error", (t) => {
  const cwd = temp(t);
  const task = confirmedTask(cwd);
  const result = cli(cwd, ["check", task.id, "x", "--version", task.version, "--done", "true"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /v2/);
  assert.match(result.stderr, /spec-update/);
  assert.doesNotMatch(result.stderr, /undefined/);
});

test("there is no confirm, create or complete command", (t) => {
  const cwd = temp(t);
  core.setup(cwd);
  for (const command of ["confirm", "create", "complete"]) {
    const result = cli(cwd, [command, "x"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unknown command/);
  }
});

test("works from a linked worktree", (t) => {
  const main = temp(t);
  run(main, "git", ["init", "-q"]);
  run(main, "git", ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]);
  const wt = join(dirname(main), `${basename(main)}-wt`);
  t.after(() => rmSync(wt, { recursive: true, force: true }));
  run(main, "git", ["worktree", "add", "-q", wt, "-b", "side"]);
  core.setup(main);
  const draft = JSON.parse(cli(main, ["draft-start", "--title", "Shared", "--session", "s1"]).stdout);
  const shown = cli(wt, ["draft-show", draft.id, "--cwd", wt], join(main, "dev-tasks", "task.cjs"));
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(JSON.parse(shown.stdout).id, draft.id);
});
