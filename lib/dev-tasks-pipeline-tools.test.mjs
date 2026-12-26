import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { createJiti } from "jiti";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";

const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const { PiSubagentRuntime } = await jiti.import("./pi-subagent-runtime.ts");
const { createPiSubagentChild } = await jiti.import("./pi-subagent-extension.ts");
const { createDevTasksExtension } = await jiti.import("./dev-tasks-extension.ts");
const { specBranch, parseVerdict, rejection } = await jiti.import("./dev-tasks-pipeline-tools.ts");
const core = createRequire(import.meta.url)("../server/dev-tasks/index.cjs");
const wakes = createRequire(import.meta.url)("../server/dev-tasks-wakes-store.cjs");

const PROVIDER = "dev-tasks-pipeline-fixture";
const SESSION = "pipeline-main-session";
const TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"];
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const TEST_FILE = "check.test.cjs";
// Plain scripts (no nested node --test: it would inherit this runner's NODE_TEST_CONTEXT).
const RED_TEST = "const assert = require('node:assert');\nassert.equal(require('./impl.cjs')(), 42);\n";
const IMPL = "module.exports = () => 42;\n";

function spec(id, overrides = {}) {
  return {
    id, title: `Spec ${id}`, position: `Position of ${id}`, goal: `Goal of ${id}`, scope: "scope", acceptance: ["answers 42"], steps: ["do"],
    files: [{ path: "impl.cjs", action: "create" }, { path: TEST_FILE, action: "test" }],
    interfaces: { consumes: [], produces: ["answer()"] }, constraints: [], reviewFocus: [], door: "two-way", doorReason: "why", dependsOn: [],
    testCases: [{ id: "t1", acceptance: 0, given: "a", when: "b", then: "c", kind: "unit", file: TEST_FILE }],
    ...overrides,
  };
}

// A temporary Git repository with a confirmed task, a faux provider and a sub-agent runtime whose
// children are real SDK sessions running scripted tool calls inside the spec worktree.
async function harness(t, options = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-dev-tasks-pipeline-tools-")));
  const agentDir = join(dir, "agent"), repo = join(dir, "repo");
  mkdirSync(agentDir); mkdirSync(repo);
  const previous = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; rmSync(dir, { recursive: true, force: true }); });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "dev@example.com"); git(repo, "config", "user.name", "Dev");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "README.md"), "fixture\n");
  git(repo, "add", "README.md"); git(repo, "commit", "-q", "-m", "init");

  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ provider: PROVIDER, models: [{ id: "main-model", contextWindow: 100000, maxTokens: 4096, reasoning: true }] });
  modelRuntime.registerNativeProvider(faux.provider);
  const scripts = { impl: [], review: [] };
  const router = (context) => {
    const text = JSON.stringify(context);
    const queue = text.includes("You are the 实施者 sub-agent") ? scripts.impl : scripts.review;
    const next = queue.shift();
    return next ? next(context) : fauxAssistantMessage("done");
  };
  faux.setResponses(Array.from({ length: 400 }, () => router));
  const host = { modelRuntime };
  const runtimes = [];
  const ctx = { cwd: repo, model: faux.getModel("main-model"), thinkingLevel: "low", ui: {}, mode: "rpc",
    modelRegistry: { find: (provider, id) => provider === PROVIDER ? faux.getModel(id) : undefined } };
  const open = () => {
    const run = new PiSubagentRuntime(SESSION, { allowedTools: () => options.tools ?? TOOLS, createChild: (options) => createPiSubagentChild(options, host) });
    runtimes.push(run);
    const tools = new Map();
    createDevTasksExtension(run, () => SESSION).factory({ on() {}, registerTool: (tool) => tools.set(tool.name, tool) });
    const call = async (name, input) => (await tools.get(name).execute("call", input, undefined, () => {}, ctx)).details;
    return { run, tools, call };
  };
  t.after(async () => { for (const run of runtimes) await run.dispose(); });
  const confirm = (more = {}) => confirmTask(repo, { ...options, ...more });
  return { dir, repo, task: confirm(), confirm, scripts, open, ...open() };
}

function confirmTask(repo, { size = "full", door = "two-way", postMerge = [`node ${TEST_FILE}`], title = "Pipeline Tools", independent = false, checks: extraChecks = {}, sub = "", docs = [], context = undefined, workspace = undefined } = {}) {
  let draft = core.startDraft(repo, { title, mainSession: { engine: "pi", id: SESSION } });
  draft = core.setDraftState(repo, draft.id, draft.version, "planning");
  draft = core.setDraftState(repo, draft.id, draft.version, "reviewing");
  const checks = { baseline: ["node -e \"process.exit(0)\""], test: "node {files}", postMerge, ...extraChecks };
  // Full tasks get a second spec with its own files (dependent on alpha unless `independent`).
  const beta = spec("beta", { dependsOn: independent ? [] : ["alpha"], files: [{ path: "beta.cjs", action: "create" }, { path: "beta.test.cjs", action: "test" }],
    testCases: [{ id: "t1", acceptance: 0, given: "a", when: "b", then: "c", kind: "unit", file: "beta.test.cjs" }] });
  const alphaContext = context ? { context } : {};
  const specs = size === "small" ? [spec("alpha", { door, ...alphaContext })] : [spec("alpha", { door, ...alphaContext }), beta];
  writeFileSync(join(repo, "dev-tasks", "drafts", draft.id, "plan.json"), JSON.stringify({ schemaVersion: 1, size, specs, conflicts: [], docs, checks }));
  draft = core.recordReview(repo, draft.id, draft.version, { round: 1, verdicts: [], issues: [] });
  const ready = core.planReady(repo, draft.id, draft.version);
  assert.deepEqual(ready.errors, []);
  draft = ready.draft;
  // `sub`: the main chat works in a subfolder of the repository (targetRelative).
  return core.confirmDraft(repo, draft.id, draft.version, { doors: {}, approvedTestCases: { alpha: true }, rulings: {}, ...(workspace ? { workspace } : {}), targetBranch: "main", targetPath: sub ? join(repo, sub) : repo, ...(sub ? { targetRelative: sub } : {}) });
}

const toolCall = (name, args) => () => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
const commit = (taskId, subject, specId = "alpha") => toolCall("bash", { command: `git add -A && git commit -q -m "${subject}" -m "Dev-Task: ${taskId}/${specId}"` });
// Implementer scripts: write one file, commit it with the spec trailer, report.
const writes = (taskId, file, content, subject, specId = "alpha") => [toolCall("write", { path: file, content }), commit(taskId, subject, specId), () => fauxAssistantMessage("committed")];
const verdict = (value) => () => fauxAssistantMessage(JSON.stringify(value));
const specOf = (task, id = "alpha") => task.specs.find((item) => item.id === id);
// Per spec: its test file, red test and implementation file.
const FILES = {
  alpha: { test: TEST_FILE, red: RED_TEST, impl: "impl.cjs", code: IMPL },
  beta: { test: "beta.test.cjs", red: "const assert = require('node:assert');\nassert.equal(require('./beta.cjs')(), 7);\n", impl: "beta.cjs", code: "module.exports = () => 7;\n" },
};

// The green check after implementation work: the tests pass on the committed HEAD.
async function green(h, base) {
  const result = await h.call("dev_task_spec_green_check", base);
  assert.equal(result.green, true, JSON.stringify(result));
  assert.match(result.next, /dev_task_spec_review kind=code/);
  return result;
}
async function waitJob(h, job) {
  const done = await h.run.result(job.id, 30);
  assert.equal(done.status, "completed", done.error);
  return done;
}
// prepare → tests → red → test review → implement → code review; returns the last tool result.
// Review verdicts are the reviewer child's own JSON output (scripted here), never a value the main agent passes.
async function throughCodeReview(h, codeVerdict = { specAxis: "pass", standardsAxis: "pass", issues: [] }, specId = "alpha", task = h.task) {
  const base = { taskId: task.id, specId }, files = FILES[specId];
  const prepared = await h.call("dev_task_spec_prepare", base);
  assert.equal(specOf(prepared.task, specId).status, "ready", JSON.stringify(prepared));
  h.scripts.impl.push(...writes(task.id, files.test, files.red, `test: ${specId}`, specId));
  let step = await h.call("dev_task_spec_dispatch", { ...base, phase: "tests" });
  await waitJob(h, step.job);
  step = await h.call("dev_task_spec_job_ended", { ...base, jobId: step.job.id });
  assert.match(step.next, /dev_task_spec_red_check/);
  step = await h.call("dev_task_spec_red_check", base);
  assert.equal(specOf(step.task, specId).status, "test_review", JSON.stringify(step));
  assert.match(step.next, /dev_task_spec_review kind=tests/);
  h.scripts.review.push(verdict({ pass: true, issues: [] }));
  step = await h.call("dev_task_spec_review", { ...base, kind: "tests" });
  await waitJob(h, step.job);
  step = await h.call("dev_task_spec_job_ended", { ...base, jobId: step.job.id });
  step = await h.call("dev_task_spec_review_record", { ...base, version: step.task.version, kind: "tests" });
  assert.equal(specOf(step.task, specId).status, "implementing");
  // The implementer also writes its report inside its own (Git-excluded) dev-tasks folder.
  h.scripts.impl.push(toolCall("write", { path: `dev-tasks/${task.id}/specs/${specId}/report.md`, content: "implemented\n" }), ...writes(task.id, files.impl, files.code, `feat: ${specId}`, specId));
  step = await h.call("dev_task_spec_dispatch", { ...base, phase: "implement" });
  await waitJob(h, step.job);
  step = await h.call("dev_task_spec_job_ended", { ...base, jobId: step.job.id });
  assert.match(step.next, /dev_task_spec_green_check/);
  await green(h, base);
  h.scripts.review.push(verdict(codeVerdict));
  step = await h.call("dev_task_spec_review", { ...base, kind: "code" });
  await waitJob(h, step.job);
  step = await h.call("dev_task_spec_job_ended", { ...base, jobId: step.job.id });
  return h.call("dev_task_spec_review_record", { ...base, version: step.task.version, kind: "code" });
}

test("two-way spec goes prepare → tests → red → test review → implement → code review → merge with one squashed commit", async (t) => {
  const h = await harness(t);
  const before = git(h.repo, "rev-parse", "HEAD");
  const reviewed = await throughCodeReview(h);
  assert.equal(specOf(reviewed.task).status, "ready_to_merge");
  assert.match(reviewed.next, /dev_task_spec_merge/);
  const records = join(h.repo, "dev-tasks", h.task.id, "specs", "alpha");
  assert.ok(existsSync(join(records, "review-1.diff")) && existsSync(join(records, "review-2.diff")));
  assert.match(readFileSync(join(records, "review-1.diff"), "utf8"), /check\.test\.cjs/);
  const loaded = core.show(h.repo, h.task.id);
  const worktree = specOf(loaded).worktree;
  assert.ok(worktree.path.startsWith(`${h.repo}-worktrees`));
  assert.deepEqual(specOf(loaded).checksLog.map((item) => item.kind), ["baseline", "test", "green"]);
  assert.ok(specOf(loaded).checksLog.every((item) => existsSync(join(h.repo, "dev-tasks", h.task.id, item.file))));
  // Implementer children ran inside the worktree with the raised limits.
  const implJob = h.run.get(specOf(loaded).jobs.find((job) => job.phase === "implement").jobId);
  assert.equal(implJob.cwd, worktree.path);
  assert.match(implJob.task, new RegExp(`Dev-Task: ${h.task.id}/alpha`));
  const reviewJob = h.run.get(specOf(loaded).jobs.find((job) => job.phase === "code_review").jobId);
  assert.deepEqual(reviewJob.tools, ["read", "grep", "find", "ls", "dev_task_submit_review"]);

  const merged = await h.call("dev_task_spec_merge", { taskId: h.task.id, specId: "alpha" });
  const alpha = specOf(merged.task);
  assert.equal(alpha.status, "merged", JSON.stringify(merged));
  assert.equal(git(h.repo, "rev-list", "--count", `${before}..HEAD`), "1");
  const message = git(h.repo, "log", "-1", "--format=%B");
  assert.match(message, /^feat: Spec alpha\n/);
  assert.match(message, /Goal of alpha/);
  assert.match(message, new RegExp(`Dev-Task: ${h.task.id}/alpha`));
  assert.equal(readFileSync(join(h.repo, "impl.cjs"), "utf8"), IMPL);
  assert.equal(readFileSync(join(records, "report.md"), "utf8"), "implemented\n", "the report is copied into the task records");
  assert.deepEqual(git(h.repo, "show", "--name-only", "--format=", "HEAD").split("\n").sort(), ["check.test.cjs", "impl.cjs"]);
  assert.ok(!existsSync(worktree.path), "the worktree is removed after a successful merge");
  assert.equal(git(h.repo, "branch", "--list", worktree.branch), "");
  assert.ok(git(h.repo, "rev-parse", `refs/dev-tasks/${h.task.id}/alpha`));
  assert.deepEqual(specOf(core.show(h.repo, h.task.id)).checksLog.map((item) => item.kind), ["baseline", "test", "green", "postMerge"]);
});

test("a sub-agent's end is recorded by the server itself and enqueues exactly one wake for the main chat", async (t) => {
  const h = await harness(t);
  const base = { taskId: h.task.id, specId: "alpha" };
  await h.call("dev_task_spec_prepare", base);
  h.scripts.impl.push(...writes(h.task.id, TEST_FILE, RED_TEST, "test: alpha"));
  const step = await h.call("dev_task_spec_dispatch", { ...base, phase: "tests" });
  await waitJob(h, step.job);
  // Without any dev_task_spec_job_ended call from the main agent.
  const job = specOf(core.show(h.repo, h.task.id)).jobs.find((item) => item.jobId === step.job.id);
  assert.equal(job.status, "completed");
  const entries = wakes.list().filter((entry) => entry.taskId === h.task.id);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].sessionId, SESSION);
  assert.equal(entries[0].reasons.length, 1);
  assert.match(entries[0].reasons[0], /alpha/);
  assert.match(entries[0].reasons[0], /completed/);
  // The main agent's own call stays idempotent.
  const ended = await h.call("dev_task_spec_job_ended", { ...base, jobId: step.job.id });
  assert.equal(ended.job.status, "completed");
  assert.match(ended.next, /dev_task_spec_red_check/);
  assert.equal(wakes.list().filter((entry) => entry.taskId === h.task.id).length, 1);
});

test("a runtime shutting down with a running job leaves it to markInterrupted (interrupted, not cancelled) and still queues a wake", async (t) => {
  const h = await harness(t);
  const base = { taskId: h.task.id, specId: "alpha" };
  await h.call("dev_task_spec_prepare", base);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  h.scripts.impl.push(async () => { await gate; return fauxAssistantMessage("late"); });
  const dispatched = await h.call("dev_task_spec_dispatch", { ...base, phase: "tests" });
  await h.run.dispose();
  release();
  assert.equal(specOf(core.show(h.repo, h.task.id)).jobs.find((job) => job.jobId === dispatched.job.id).status, "running", "no job_ended recorded at shutdown");
  const entry = wakes.list().find((item) => item.taskId === h.task.id);
  assert.match(entry.reasons.join("\n"), /中断/);
  const restarted = h.open();
  const status = await restarted.call("dev_task_status", { taskId: h.task.id });
  const alpha = specOf(status.task);
  assert.deepEqual([alpha.status, alpha.interruptedFrom], ["interrupted", "writing_tests"]);
  assert.equal(alpha.jobs.find((job) => job.jobId === dispatched.job.id).status, "interrupted");
});

test("one-way spec stops at awaiting_approval until approveSpec", async (t) => {
  const h = await harness(t, { door: "one-way" });
  const reviewed = await throughCodeReview(h);
  assert.equal(specOf(reviewed.task).status, "awaiting_approval");
  assert.match(reviewed.next, /approve/);
  await assert.rejects(h.call("dev_task_spec_merge", { taskId: h.task.id, specId: "alpha" }), /单向门|approve/);
  const current = core.show(h.repo, h.task.id);
  const approved = core.approveSpec(h.repo, h.task.id, current.version, "alpha");
  assert.equal(specOf(approved).status, "ready_to_merge");
  const merged = await h.call("dev_task_spec_merge", { taskId: h.task.id, specId: "alpha" });
  assert.equal(specOf(merged.task).status, "merged");
});

test("failing code review loops fix rounds and stops at review_failed after 5", async (t) => {
  const h = await harness(t);
  const fail = { specAxis: "fail", standardsAxis: "pass", issues: [{ id: "i1", severity: "important", text: "Missing edge case" }] };
  let step = await throughCodeReview(h, fail);
  const base = { taskId: h.task.id, specId: "alpha" };
  const thinking = [];
  for (let round = 1; round <= 5; round++) {
    assert.equal(specOf(step.task).status, "fixing");
    assert.equal(specOf(step.task).fixRounds, round);
    assert.match(step.next, /phase=fix/);
    h.scripts.impl.push(() => fauxAssistantMessage("fixed"));
    step = await h.call("dev_task_spec_dispatch", { ...base, phase: "fix" });
    assert.match(h.run.get(step.job.id).task, /Missing edge case/);
    thinking.push((await waitJob(h, step.job)).thinkingLevel);
    step = await h.call("dev_task_spec_job_ended", { ...base, jobId: step.job.id });
    assert.match(step.next, /dev_task_spec_green_check/);
    await green(h, base);
    h.scripts.review.push(verdict(fail));
    step = await h.call("dev_task_spec_review", { ...base, kind: "code" });
    await waitJob(h, step.job);
    step = await h.call("dev_task_spec_job_ended", { ...base, jobId: step.job.id });
    step = await h.call("dev_task_spec_review_record", { ...base, version: step.task.version, kind: "code" });
  }
  assert.equal(specOf(step.task).status, "review_failed");
  assert.match(step.next, /用户/);
  // Rounds 4–5 raise the implementer's thinking one step (low → medium).
  assert.deepEqual(thinking, ["low", "low", "low", "medium", "medium"]);
});

test("red check that passes is rejected", async (t) => {
  const h = await harness(t);
  const base = { taskId: h.task.id, specId: "alpha" };
  await h.call("dev_task_spec_prepare", base);
  h.scripts.impl.push(...writes(h.task.id, TEST_FILE, "console.log('passes');\n", "test: alpha"));
  const dispatched = await h.call("dev_task_spec_dispatch", { ...base, phase: "tests" });
  await waitJob(h, dispatched.job);
  const red = await h.call("dev_task_spec_red_check", base);
  assert.equal(red.red, false);
  assert.equal(specOf(red.task).status, "writing_tests");
  assert.equal(specOf(red.task).testGate, null);
  assert.match(red.next, /phase=tests/);
  assert.match(red.next, /先失败/);
});

test("interrupted job is detected after runtime restart", async (t) => {
  const h = await harness(t);
  const base = { taskId: h.task.id, specId: "alpha" };
  await h.call("dev_task_spec_prepare", base);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  h.scripts.impl.push(async () => { await gate; return fauxAssistantMessage("late"); });
  const dispatched = await h.call("dev_task_spec_dispatch", { ...base, phase: "tests" });
  // Same session, new runtime (a server restart): the saved running job is no longer alive.
  const restarted = h.open();
  const status = await restarted.call("dev_task_status", { taskId: h.task.id });
  const alpha = specOf(status.task);
  assert.deepEqual([alpha.status, alpha.interruptedFrom], ["interrupted", "writing_tests"]);
  assert.equal(alpha.jobs.find((job) => job.jobId === dispatched.job.id).status, "interrupted");
  assert.match(status.next.alpha, /phase=tests/);
  release();
  await h.run.cancel(dispatched.job.id);
});

test("small task squashes in place", async (t) => {
  const h = await harness(t, { size: "small" });
  const before = git(h.repo, "rev-parse", "HEAD");
  const reviewed = await throughCodeReview(h);
  const loaded = core.show(h.repo, h.task.id);
  assert.equal(specOf(loaded).worktree, null);
  assert.equal(specOf(loaded).baseSha, before);
  assert.equal(specOf(reviewed.task).status, "ready_to_merge");
  assert.equal(git(h.repo, "rev-list", "--count", `${before}..HEAD`), "2");
  const merged = await h.call("dev_task_spec_merge", { taskId: h.task.id, specId: "alpha" });
  assert.equal(specOf(merged.task).status, "merged", JSON.stringify(merged));
  assert.equal(git(h.repo, "rev-list", "--count", `${before}..HEAD`), "1");
  assert.match(git(h.repo, "log", "-1", "--format=%B"), new RegExp(`^feat: Spec alpha[\\s\\S]*Dev-Task: ${h.task.id}/alpha`));
  assert.equal(readFileSync(join(h.repo, "impl.cjs"), "utf8"), IMPL);
  assert.ok(git(h.repo, "rev-parse", `refs/dev-tasks/${h.task.id}/alpha`));
});

test("merge refuses when target is dirty", async (t) => {
  const h = await harness(t);
  await throughCodeReview(h);
  writeFileSync(join(h.repo, "README.md"), "local edit\n");
  const head = git(h.repo, "rev-parse", "HEAD");
  await assert.rejects(h.call("dev_task_spec_merge", { taskId: h.task.id, specId: "alpha" }), /未提交/);
  const alpha = specOf(core.show(h.repo, h.task.id));
  assert.equal(alpha.status, "ready_to_merge");
  assert.equal(git(h.repo, "rev-parse", "HEAD"), head);
  assert.ok(existsSync(alpha.worktree.path));
});

test("C1: a failing post-merge check rolls a clean target back and keeps the worktree, never deleting untracked files", async (t) => {
  // The failing check also leaves a new untracked file behind: it is listed, not deleted.
  const h = await harness(t, { postMerge: ["node -e \"require('fs').mkdirSync('out', {recursive: true}); require('fs').writeFileSync('out/junk.txt', 'x'); process.exit(3)\""] });
  await throughCodeReview(h);
  const head = git(h.repo, "rev-parse", "HEAD");
  const result = await h.call("dev_task_spec_merge", { taskId: h.task.id, specId: "alpha" });
  const alpha = specOf(result.task);
  assert.equal(result.rolledBack, true);
  assert.equal(alpha.status, "blocked");
  assert.match(alpha.blockedReason, /postMerge/);
  assert.match(alpha.blockedReason, /已回退/);
  assert.match(alpha.blockedReason, /out\/junk\.txt/);
  assert.equal(git(h.repo, "rev-parse", "HEAD"), head);
  assert.equal(git(h.repo, "status", "--porcelain"), "?? out/");
  assert.equal(readFileSync(join(h.repo, "out", "junk.txt"), "utf8"), "x");
  assert.ok(existsSync(core.show(h.repo, h.task.id).specs[0].worktree.path));
});

test("C1: a tracked edit in the target during a failing post-merge check is kept and nothing is reset", async (t) => {
  // Stands in for the user editing README.md in their checkout while the post-merge check runs.
  const h = await harness(t, { postMerge: ["node -e \"require('fs').appendFileSync('README.md', 'user edit\\n'); process.exit(3)\""] });
  await throughCodeReview(h);
  const before = git(h.repo, "rev-parse", "HEAD");
  const result = await h.call("dev_task_spec_merge", { taskId: h.task.id, specId: "alpha" });
  const alpha = specOf(result.task);
  const mergeSha = git(h.repo, "rev-parse", "HEAD");
  assert.equal(result.rolledBack, false);
  assert.notEqual(mergeSha, before, "the merge commit stays on the branch");
  assert.match(git(h.repo, "log", "-1", "--format=%B"), new RegExp(`Dev-Task: ${h.task.id}/alpha`));
  assert.equal(readFileSync(join(h.repo, "README.md"), "utf8"), "fixture\nuser edit\n");
  assert.equal(alpha.status, "blocked");
  assert.match(alpha.blockedReason, new RegExp(`合并提交 ${mergeSha.slice(0, 12)} 仍在 main 上`));
  assert.match(alpha.blockedReason, /git revert/);
  // The check's tracked change in the user's checkout is reported, not restored.
  assert.deepEqual(specOf(core.show(h.repo, h.task.id)).checksLog.at(-1).modified, ["README.md"]);
});

test("C1: a commit made in the target during a failing post-merge check is never reset away", async (t) => {
  const h = await harness(t, { postMerge: ["node -e \"const run = (a) => require('child_process').execFileSync('git', a); require('fs').writeFileSync('user.txt', 'mine'); run(['add', 'user.txt']); run(['commit', '-q', '-m', 'user work']); process.exit(3)\""] });
  await throughCodeReview(h);
  const result = await h.call("dev_task_spec_merge", { taskId: h.task.id, specId: "alpha" });
  assert.equal(result.rolledBack, false);
  assert.equal(git(h.repo, "log", "-1", "--format=%s"), "user work");
  assert.match(git(h.repo, "log", "-2", "--format=%B"), new RegExp(`Dev-Task: ${h.task.id}/alpha`));
  assert.ok(existsSync(join(h.repo, "user.txt")) && existsSync(join(h.repo, "impl.cjs")));
  assert.match(specOf(result.task).blockedReason, /新提交[\s\S]*没有回退/);
});

test("prepare refuses unmerged dependencies, blocks on a failing baseline and can be retried", async (t) => {
  const h = await harness(t);
  await assert.rejects(h.call("dev_task_spec_prepare", { taskId: h.task.id, specId: "beta" }), /409[\s\S]*alpha|alpha[\s\S]*尚未合并/);
  // Rewrite the confirmed task's checks with a failing baseline (as the user would in the panel).
  const file = join(h.repo, "dev-tasks", h.task.id, "task.json");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  raw.checks.baseline = ["node -e \"process.exit(2)\""];
  writeFileSync(file, JSON.stringify(raw, null, 2));
  const blocked = await h.call("dev_task_spec_prepare", { taskId: h.task.id, specId: "alpha" });
  const alpha = specOf(blocked.task);
  assert.equal(alpha.status, "blocked");
  assert.match(alpha.blockedReason, /baseline/);
  assert.match(alpha.blockedReason, /checks\/\d+-baseline\.log/);
  assert.equal(git(h.repo, "worktree", "list").split("\n").length, 1, "a failed preparation leaves no worktree");
  const fixed = JSON.parse(readFileSync(file, "utf8"));
  fixed.checks.baseline = ["node -e \"process.exit(0)\""];
  writeFileSync(file, JSON.stringify(fixed, null, 2));
  const ready = await h.call("dev_task_spec_prepare", { taskId: h.task.id, specId: "alpha" });
  assert.equal(specOf(ready.task).status, "ready");
});

test("a spec a revision restarted as pending (old worktree record kept) can be prepared again", async (t) => {
  const h = await harness(t);
  const first = await h.call("dev_task_spec_prepare", { taskId: h.task.id, specId: "alpha" });
  assert.equal(specOf(first.task).status, "ready");
  // What a confirmed revision does to a changed spec: back to pending, the old worktree record stays.
  const file = join(h.repo, "dev-tasks", h.task.id, "task.json");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  raw.specs.find((item) => item.id === "alpha").status = "pending";
  writeFileSync(file, JSON.stringify(raw, null, 2));
  const again = await h.call("dev_task_spec_prepare", { taskId: h.task.id, specId: "alpha" });
  assert.equal(specOf(again.task).status, "ready");
});

test("merges started in parallel into one target are serialized and keep both commits", async (t) => {
  const h = await harness(t, { independent: true, postMerge: ["node -e \"process.exit(0)\""] });
  assert.equal(h.tools.get("dev_task_spec_merge").executionMode, "sequential");
  assert.equal(h.tools.get("dev_task_spec_prepare").executionMode, "sequential");
  const before = git(h.repo, "rev-parse", "HEAD");
  await throughCodeReview(h, undefined, "alpha");
  await throughCodeReview(h, undefined, "beta");
  const results = await Promise.all(["alpha", "beta"].map((specId) => h.call("dev_task_spec_merge", { taskId: h.task.id, specId })));
  const task = core.show(h.repo, h.task.id);
  assert.deepEqual(task.specs.map((item) => item.status), ["merged", "merged"], JSON.stringify(results));
  assert.equal(git(h.repo, "rev-list", "--count", `${before}..HEAD`), "2");
  for (const file of ["impl.cjs", "check.test.cjs", "beta.cjs", "beta.test.cjs"]) assert.ok(existsSync(join(h.repo, file)), file);
  // Each recorded merge commit is still in the target history.
  for (const item of task.specs) assert.equal(git(h.repo, "merge-base", "--is-ancestor", item.merge.commitSha, "HEAD"), "");
});

test("a rolled-back merge never resets away a parallel merge's commit", async (t) => {
  // alpha's post-merge check fails whenever alpha's file is present; beta's passes without it.
  const h = await harness(t, { independent: true, postMerge: ["node -e \"process.exit(require('fs').existsSync('impl.cjs') ? 3 : 0)\""] });
  const before = git(h.repo, "rev-parse", "HEAD");
  await throughCodeReview(h, undefined, "alpha");
  await throughCodeReview(h, undefined, "beta");
  await Promise.all(["alpha", "beta"].map((specId) => h.call("dev_task_spec_merge", { taskId: h.task.id, specId })));
  const task = core.show(h.repo, h.task.id);
  assert.deepEqual(task.specs.map((item) => item.status), ["blocked", "merged"]);
  const beta = specOf(task, "beta");
  assert.equal(git(h.repo, "merge-base", "--is-ancestor", beta.merge.commitSha, "HEAD"), "", "beta's recorded commit is in the target history");
  assert.equal(git(h.repo, "rev-list", "--count", `${before}..HEAD`), "1");
  assert.ok(existsSync(join(h.repo, "beta.cjs")) && !existsSync(join(h.repo, "impl.cjs")));
  assert.equal(git(h.repo, "status", "--porcelain"), "");
});

test("branch names keep the task uuid, so tasks with a long shared prefix get separate worktrees", async (t) => {
  const title = "A very long shared development task title that collides";
  const h = await harness(t, { title });
  const other = h.confirm({ title });
  assert.notEqual(other.id, h.task.id);
  assert.equal(other.id.slice(0, 40), h.task.id.slice(0, 40), "the old slice(0, 40) branch names would collide");
  const first = specOf((await h.call("dev_task_spec_prepare", { taskId: h.task.id, specId: "alpha" })).task);
  const second = specOf((await h.call("dev_task_spec_prepare", { taskId: other.id, specId: "alpha" })).task);
  assert.deepEqual([first.status, second.status], ["ready", "ready"]);
  const branches = [h.task, other].map((task) => specOf(core.show(h.repo, task.id)).worktree.branch);
  assert.notEqual(branches[0], branches[1]);
  for (const [index, task] of [h.task, other].entries()) {
    assert.match(branches[index], /^dev-tasks\/[a-z0-9-]{1,24}-[a-f0-9]{8}\/alpha$/);
    assert.ok(branches[index].includes(task.id.slice(-8)));
    assert.equal(branches[index], specBranch(task.id, "alpha"));
  }
  assert.ok(existsSync(first.worktree) && existsSync(second.worktree));
});

test("prepare refuses to remove a leftover worktree that holds work, and removes an empty one", async (t) => {
  const h = await harness(t);
  const branch = specBranch(h.task.id, "alpha");
  const leftover = `${h.repo}-worktrees/${branch.replace(/[/\\:*?"<>|\s]/g, "-")}`;
  git(h.repo, "worktree", "add", "-q", "-b", branch, leftover, "main");
  writeFileSync(join(leftover, "work.txt"), "unsaved elsewhere\n");
  git(leftover, "add", "work.txt"); git(leftover, "commit", "-q", "-m", "work");
  await assert.rejects(h.call("dev_task_spec_prepare", { taskId: h.task.id, specId: "alpha" }), /409[\s\S]*提交/);
  assert.equal(specOf(core.show(h.repo, h.task.id)).status, "pending");
  assert.ok(existsSync(join(leftover, "work.txt")));
  // Without commits beyond the target (and clean), the leftover is an abandoned preparation.
  git(leftover, "reset", "-q", "--hard", "main");
  const ready = await h.call("dev_task_spec_prepare", { taskId: h.task.id, specId: "alpha" });
  assert.equal(specOf(ready.task).status, "ready");
  // A worktree another task record references is never removed.
  const other = h.confirm();
  const otherBranch = specBranch(other.id, "alpha");
  const otherPath = `${h.repo}-worktrees/${otherBranch.replace(/[/\\:*?"<>|\s]/g, "-")}`;
  git(h.repo, "worktree", "add", "-q", "-b", otherBranch, otherPath, "main");
  const file = join(h.repo, "dev-tasks", h.task.id, "task.json");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  raw.specs[1].worktree = { path: otherPath, branch: otherBranch, baseSha: git(h.repo, "rev-parse", "main") };
  writeFileSync(file, JSON.stringify(raw, null, 2));
  await assert.rejects(h.call("dev_task_spec_prepare", { taskId: other.id, specId: "alpha" }), /409[\s\S]*引用/);
  assert.ok(existsSync(otherPath));
});

test("review verdicts come from the reviewer's own output", async (t) => {
  const h = await harness(t);
  const base = { taskId: h.task.id, specId: "alpha" };
  await h.call("dev_task_spec_prepare", base);
  const redTests = async () => {
    h.scripts.impl.push(...writes(h.task.id, TEST_FILE, RED_TEST, "test: alpha"));
    const dispatched = await h.call("dev_task_spec_dispatch", { ...base, phase: "tests" });
    await waitJob(h, dispatched.job);
    const red = await h.call("dev_task_spec_red_check", base);
    assert.equal(specOf(red.task).status, "test_review", JSON.stringify(red));
    return dispatched;
  };
  await redTests();
  // The reviewer rejects (JSON after prose, in a fence); the main agent claims a pass.
  const rejection = { pass: false, issues: [{ id: "x1", severity: "important", text: "Missing the zero-input case" }] };
  h.scripts.review.push(() => fauxAssistantMessage(`Reviewed.\n\n\`\`\`json\n${JSON.stringify(rejection)}\n\`\`\``));
  let step = await h.call("dev_task_spec_review", { ...base, kind: "tests" });
  await waitJob(h, step.job);
  step = await h.call("dev_task_spec_review_record", { ...base, version: core.show(h.repo, h.task.id).version, kind: "tests", result: { pass: true, issues: [] } });
  const alpha = specOf(step.task);
  assert.equal(alpha.status, "writing_tests", "the reviewer's rejection wins over the submitted pass");
  assert.deepEqual(core.readSpecArtifact(h.repo, h.task.id, "alpha", "review", "tests").issues.map((item) => item.text), ["Missing the zero-input case"]);
  assert.match(step.next, /phase=tests/);
  // The next tests dispatch carries the persisted issues automatically.
  const again = await redTests();
  assert.match(h.run.get(again.job.id).task, /Missing the zero-input case/);
  // A reviewer without a parsable verdict: 409, run the review again.
  h.scripts.review.push(() => fauxAssistantMessage("Looks fine to me."));
  step = await h.call("dev_task_spec_review", { ...base, kind: "tests" });
  await waitJob(h, step.job);
  await assert.rejects(h.call("dev_task_spec_review_record", { ...base, version: core.show(h.repo, h.task.id).version, kind: "tests", result: { pass: true } }), /409[\s\S]*重新/);
  assert.equal(specOf(core.show(h.repo, h.task.id)).status, "test_review");
});

test("a merge conflict goes through merge_target, a new code review and a clean merge", async (t) => {
  const h = await harness(t, { postMerge: ["node -e \"process.exit(0)\""] });
  const base = { taskId: h.task.id, specId: "alpha" };
  await throughCodeReview(h);
  // Someone commits a conflicting impl.cjs on the target meanwhile.
  writeFileSync(join(h.repo, "impl.cjs"), "module.exports = () => 41;\n");
  git(h.repo, "add", "impl.cjs"); git(h.repo, "commit", "-q", "-m", "other work");
  let step = await h.call("dev_task_spec_merge", base);
  assert.equal(specOf(step.task).status, "conflict");
  assert.match(step.next, /merge_target/);
  await assert.rejects(h.call("dev_task_spec_dispatch", { ...base, phase: "implement" }), /conflict/);
  h.scripts.impl.push(toolCall("bash", { command: `git merge -q -X ours main -m "merge main" -m "Dev-Task: ${h.task.id}/alpha"` }), () => fauxAssistantMessage("merged"));
  step = await h.call("dev_task_spec_dispatch", { ...base, phase: "merge_target" });
  const text = h.run.get(step.job.id).task;
  assert.match(text, /git merge main/);
  assert.doesNotMatch(text, /轮/);
  await waitJob(h, step.job);
  step = await h.call("dev_task_spec_job_ended", { ...base, jobId: step.job.id });
  assert.equal(step.job.phase, "merge_target");
  assert.match(step.next, /dev_task_spec_green_check/);
  await green(h, base);
  h.scripts.review.push(verdict({ specAxis: "pass", standardsAxis: "pass", issues: [] }));
  step = await h.call("dev_task_spec_review", { ...base, kind: "code" });
  await waitJob(h, step.job);
  step = await h.call("dev_task_spec_review_record", { ...base, version: core.show(h.repo, h.task.id).version, kind: "code" });
  assert.equal(specOf(step.task).status, "ready_to_merge");
  step = await h.call("dev_task_spec_merge", base);
  assert.equal(specOf(step.task).status, "merged", JSON.stringify(step));
  assert.equal(readFileSync(join(h.repo, "impl.cjs"), "utf8"), IMPL);
});

test("parseVerdict takes the last outermost verdict object, never a nested one", () => {
  assert.equal(parseVerdict('{"pass":false,"issues":[{"text":"x","pass":true}]}', "tests").pass, false);
  assert.equal(parseVerdict('Draft: {"pass":false} final:\n```json\n{"pass":true,"issues":[]}\n```', "tests").pass, true);
  // A trailing non-verdict object does not hide the verdict before it; inner objects never count.
  assert.equal(parseVerdict('{"pass":false,"issues":[]} {"note":{"pass":true}}', "tests").pass, false);
  assert.equal(parseVerdict('{"specAxis":"fail","standardsAxis":"pass","issues":[{"text":"y","specAxis":"pass","standardsAxis":"pass"}]}', "code").specAxis, "fail");
  assert.equal(parseVerdict('{"issues":[{"pass":true}]}', "tests"), null);
  assert.equal(parseVerdict('unbalanced {"pass": true', "tests"), null);
});

test("a truncated reviewer output is refused", async (t) => {
  const h = await harness(t);
  const base = { taskId: h.task.id, specId: "alpha" };
  await h.call("dev_task_spec_prepare", base);
  h.scripts.impl.push(...writes(h.task.id, TEST_FILE, RED_TEST, "test: alpha"));
  const dispatched = await h.call("dev_task_spec_dispatch", { ...base, phase: "tests" });
  await waitJob(h, dispatched.job);
  await h.call("dev_task_spec_red_check", base);
  h.scripts.review.push(() => fauxAssistantMessage(`{"pass":true,"issues":[]}\n${"x".repeat(40000)}`));
  const review = await h.call("dev_task_spec_review", { ...base, kind: "tests" });
  assert.equal((await waitJob(h, review.job)).truncated, true);
  await assert.rejects(h.call("dev_task_spec_review_record", { ...base, version: core.show(h.repo, h.task.id).version, kind: "tests" }), /409[\s\S]*截断/);
  assert.equal(specOf(core.show(h.repo, h.task.id)).status, "test_review");
});

test("a leftover worktree whose directory is gone is pruned before preparing", async (t) => {
  const h = await harness(t);
  const branch = specBranch(h.task.id, "alpha");
  const leftover = `${h.repo}-worktrees/${branch.replace(/[/\\:*?"<>|\s]/g, "-")}`;
  git(h.repo, "worktree", "add", "-q", "-b", branch, leftover, "main");
  rmSync(leftover, { recursive: true, force: true });
  const ready = await h.call("dev_task_spec_prepare", { taskId: h.task.id, specId: "alpha" });
  assert.equal(specOf(ready.task).status, "ready", JSON.stringify(ready));
  assert.ok(existsSync(leftover));
  // The branch checks still apply after pruning: a gone directory whose branch holds work is refused.
  const other = h.confirm();
  const otherBranch = specBranch(other.id, "alpha");
  const otherPath = `${h.repo}-worktrees/${otherBranch.replace(/[/\\:*?"<>|\s]/g, "-")}`;
  git(h.repo, "worktree", "add", "-q", "-b", otherBranch, otherPath, "main");
  writeFileSync(join(otherPath, "work.txt"), "work\n");
  git(otherPath, "add", "work.txt"); git(otherPath, "commit", "-q", "-m", "work");
  rmSync(otherPath, { recursive: true, force: true });
  await assert.rejects(h.call("dev_task_spec_prepare", { taskId: other.id, specId: "alpha" }), /409[\s\S]*提交/);
  assert.equal(specOf(core.show(h.repo, other.id)).status, "pending");
});

// ---- Final review wave ----
const commitAll = (repo, subject) => { git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", subject); };

test("I3: tracked files a check rewrites are restored and recorded; check artifacts stay out of Git status", async (t) => {
  const rewrite = "node -e \"const fs = require('fs'); fs.appendFileSync('README.md', 'generated\\n'); fs.mkdirSync('.next-dev-tasks', {recursive: true}); fs.writeFileSync('.next-dev-tasks/x', 'x')\"";
  const h = await harness(t, { checks: { baseline: [rewrite] } });
  // An edit that already existed before a check is never touched (main checkout, untouched by prepare).
  const prepared = await h.call("dev_task_spec_prepare", { taskId: h.task.id, specId: "alpha" });
  assert.equal(specOf(prepared.task).status, "ready", JSON.stringify(prepared));
  const alpha = specOf(core.show(h.repo, h.task.id));
  assert.deepEqual(alpha.checksLog.at(-1).restored, ["README.md"]);
  assert.equal(readFileSync(join(alpha.worktree.path, "README.md"), "utf8"), "fixture\n");
  assert.equal(git(alpha.worktree.path, "status", "--porcelain"), "", "the dist dir is excluded");
  const exclude = readFileSync(join(h.repo, ".git", "info", "exclude"), "utf8").split("\n");
  for (const rule of ["/.next-dev-tasks/", "/node_modules", "/dev-tasks/"]) assert.ok(exclude.includes(rule), rule);
});

test("I3/C1: a small-task check that changes a tracked file blocks the spec and leaves the file as it is", async (t) => {
  const h = await harness(t, { size: "small", checks: { baseline: ["node -e \"require('fs').appendFileSync('README.md', 'more\\n')\""] } });
  const prepared = await h.call("dev_task_spec_prepare", { taskId: h.task.id, specId: "alpha" });
  const alpha = specOf(prepared.task);
  // The user's checkout is never restored: the change stays and the run cannot gate anything.
  assert.equal(readFileSync(join(h.repo, "README.md"), "utf8"), "fixture\nmore\n");
  assert.equal(alpha.status, "blocked");
  assert.match(alpha.blockedReason, /检查运行期间这些已跟踪文件被改动：README\.md，请确认后重新运行/);
  const log = specOf(core.show(h.repo, h.task.id)).checksLog.at(-1);
  assert.deepEqual([log.kind, log.modified, log.restored], ["baseline", ["README.md"], undefined]);
});

test("I3/C1: a small-task red check that changes a tracked file blocks the spec; after the user looks it runs again", async (t) => {
  const h = await harness(t, { size: "small" });
  const base = { taskId: h.task.id, specId: "alpha" };
  const marker = join(h.dir, "touched-once");
  // The test touches README.md on its first run only (marker outside the repository), then fails as red.
  const red = `const fs = require('fs');\nif (!fs.existsSync(${JSON.stringify(marker)})) { fs.writeFileSync(${JSON.stringify(marker)}, ''); fs.appendFileSync('README.md', 'touched\\n'); }\n${RED_TEST}`;
  await h.call("dev_task_spec_prepare", base);
  h.scripts.impl.push(...writes(h.task.id, TEST_FILE, red, "test: alpha"));
  const step = await h.call("dev_task_spec_dispatch", { ...base, phase: "tests" });
  await waitJob(h, step.job);
  const blocked = await h.call("dev_task_spec_red_check", base);
  assert.equal(blocked.blocked, true);
  assert.match(blocked.error, /^409：检查运行期间这些已跟踪文件被改动：README\.md/);
  const alpha = specOf(core.show(h.repo, h.task.id));
  assert.deepEqual([alpha.status, alpha.blockedFrom, alpha.testGate], ["blocked", "writing_tests", null]);
  assert.equal(readFileSync(join(h.repo, "README.md"), "utf8"), "fixture\ntouched\n");
  assert.match(blocked.next, /dev_task_spec_red_check/);
  // The user reverts the change; the same red check runs again and records the red commit.
  git(h.repo, "checkout", "--", "README.md");
  const again = await h.call("dev_task_spec_red_check", base);
  assert.equal(specOf(again.task).status, "test_review", JSON.stringify(again));
});

test("I2: a Next.js project is never linked; without an install command prepare blocks, with one it installs", async (t) => {
  const h = await harness(t);
  writeFileSync(join(h.repo, "package.json"), JSON.stringify({ name: "fixture", dependencies: { next: "16.0.0" } }));
  writeFileSync(join(h.repo, "package-lock.json"), "{}\n");
  commitAll(h.repo, "next project");
  mkdirSync(join(h.repo, "node_modules", "next"), { recursive: true });
  const blocked = specOf((await h.call("dev_task_spec_prepare", { taskId: h.task.id, specId: "alpha" })).task);
  assert.equal(blocked.status, "blocked");
  assert.match(blocked.blockedReason, /需要安装依赖：请在检查命令中填写 install（例如 npm ci）/);
  // With checks.install the worktree installs instead of linking.
  const file = join(h.repo, "dev-tasks", h.task.id, "task.json");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  raw.checks.install = "node -e \"require('fs').mkdirSync('node_modules/next', {recursive: true})\"";
  writeFileSync(file, JSON.stringify(raw, null, 2));
  const ready = await h.call("dev_task_spec_prepare", { taskId: h.task.id, specId: "alpha" });
  const alpha = specOf(core.show(h.repo, h.task.id));
  assert.equal(specOf(ready.task).status, "ready", JSON.stringify(ready));
  assert.deepEqual(alpha.checksLog.slice(-2).map((item) => item.kind), ["install", "baseline"]);
  assert.equal(lstatSync(join(alpha.worktree.path, "node_modules")).isSymbolicLink(), false);
  assert.equal(git(alpha.worktree.path, "status", "--porcelain"), "", "node_modules is excluded");
});

test("I2: checks.linkDependencies false installs instead of linking", async (t) => {
  const h = await harness(t, { checks: { install: "node -e \"require('fs').mkdirSync('node_modules', {recursive: true})\"", linkDependencies: false } });
  assert.equal(h.task.checks.linkDependencies, false);
  writeFileSync(join(h.repo, "package.json"), JSON.stringify({ name: "fixture" }));
  writeFileSync(join(h.repo, "package-lock.json"), "{}\n");
  commitAll(h.repo, "node project");
  mkdirSync(join(h.repo, "node_modules"));
  await h.call("dev_task_spec_prepare", { taskId: h.task.id, specId: "alpha" });
  const alpha = specOf(core.show(h.repo, h.task.id));
  assert.equal(alpha.status, "ready");
  assert.equal(alpha.checksLog[0].kind, "install");
  assert.equal(lstatSync(join(alpha.worktree.path, "node_modules")).isSymbolicLink(), false);
});

test("I8: small tasks refuse a dirty target before preparing and before every dispatch, and run the baseline", async (t) => {
  const h = await harness(t, { size: "small" });
  const base = { taskId: h.task.id, specId: "alpha" };
  writeFileSync(join(h.repo, "README.md"), "user work\n");
  writeFileSync(join(h.repo, "notes.txt"), "draft\n");
  const refused = await h.call("dev_task_spec_prepare", base).catch((error) => error);
  assert.match(refused.message, /409：目标工作区有未提交的改动（README\.md、notes\.txt）[\s\S]*先提交或暂存/);
  assert.equal(specOf(core.show(h.repo, h.task.id)).status, "pending");
  git(h.repo, "checkout", "--", "README.md"); rmSync(join(h.repo, "notes.txt"));
  const ready = await h.call("dev_task_spec_prepare", base);
  assert.equal(specOf(ready.task).status, "ready");
  assert.deepEqual(specOf(core.show(h.repo, h.task.id)).checksLog.map((item) => item.kind), ["baseline"]);
  writeFileSync(join(h.repo, "README.md"), "user work again\n");
  await assert.rejects(h.call("dev_task_spec_dispatch", { ...base, phase: "tests" }), /409：目标工作区有未提交的改动（README\.md）/);
  assert.equal(specOf(core.show(h.repo, h.task.id)).jobs.length, 0, "no implementer started");
});

test("I10: after merge_target the code review diff leaves out the target's own commits", async (t) => {
  const h = await harness(t, { postMerge: ["node -e \"process.exit(0)\""] });
  const base = { taskId: h.task.id, specId: "alpha" };
  await throughCodeReview(h);
  writeFileSync(join(h.repo, "impl.cjs"), "module.exports = () => 41;\n");
  writeFileSync(join(h.repo, "unrelated.txt"), "target-only change\n");
  git(h.repo, "add", "-A"); git(h.repo, "commit", "-q", "-m", "other work on the target");
  assert.equal(specOf((await h.call("dev_task_spec_merge", base)).task).status, "conflict");
  h.scripts.impl.push(toolCall("bash", { command: `git merge -q -X ours main -m "merge main" -m "Dev-Task: ${h.task.id}/alpha"` }), () => fauxAssistantMessage("merged"));
  let step = await h.call("dev_task_spec_dispatch", { ...base, phase: "merge_target" });
  await waitJob(h, step.job);
  await h.call("dev_task_spec_job_ended", { ...base, jobId: step.job.id });
  await green(h, base);
  h.scripts.review.push(verdict({ specAxis: "pass", standardsAxis: "pass", issues: [] }));
  step = await h.call("dev_task_spec_review", { ...base, kind: "code" });
  const diff = readFileSync(step.diff, "utf8");
  assert.doesNotMatch(diff, /other work on the target/);
  assert.doesNotMatch(diff, /unrelated\.txt/);
  assert.match(diff, /impl\.cjs/);
  await waitJob(h, step.job);
});

test("I4: commits after the code review need a new review before merging", async (t) => {
  const h = await harness(t);
  await throughCodeReview(h);
  const worktree = specOf(core.show(h.repo, h.task.id)).worktree.path;
  writeFileSync(join(worktree, "late.txt"), "after review\n");
  commitAll(worktree, "late change");
  await assert.rejects(h.call("dev_task_spec_merge", { taskId: h.task.id, specId: "alpha" }), /评审后分支有新提交：由用户在卡片中驳回 → 修复 → 转绿 → 重新审查/);
  assert.equal(specOf(core.show(h.repo, h.task.id)).status, "ready_to_merge");
});

test("I7: the green check must pass before a code review, and the test reviewer sees the red log", async (t) => {
  const h = await harness(t);
  const base = { taskId: h.task.id, specId: "alpha" };
  await h.call("dev_task_spec_prepare", base);
  h.scripts.impl.push(...writes(h.task.id, TEST_FILE, RED_TEST, "test: alpha"));
  let step = await h.call("dev_task_spec_dispatch", { ...base, phase: "tests" });
  await waitJob(h, step.job);
  step = await h.call("dev_task_spec_red_check", base);
  h.scripts.review.push(verdict({ pass: true, issues: [] }));
  step = await h.call("dev_task_spec_review", { ...base, kind: "tests" });
  const brief = h.run.get(step.job.id).task;
  assert.match(brief, /红灯运行日志：.*checks\/\d+-test\.log/);
  assert.match(brief, /环境问题[\s\S]*pass 必须为 false/);
  await waitJob(h, step.job);
  step = await h.call("dev_task_spec_review_record", { ...base, version: core.show(h.repo, h.task.id).version, kind: "tests" });
  // The implementer leaves a still-failing implementation: green refuses, the code review cannot start.
  h.scripts.impl.push(...writes(h.task.id, "impl.cjs", "module.exports = () => 0;\n", "feat: wrong"));
  step = await h.call("dev_task_spec_dispatch", { ...base, phase: "implement" });
  await waitJob(h, step.job);
  await h.call("dev_task_spec_job_ended", { ...base, jobId: step.job.id });
  await assert.rejects(h.call("dev_task_spec_review", { ...base, kind: "code" }), /绿灯/);
  const red = await h.call("dev_task_spec_green_check", base);
  assert.equal(red.green, false);
  assert.match(red.next, /绿灯验证失败[\s\S]*phase=implement/);
  h.scripts.impl.push(...writes(h.task.id, "impl.cjs", IMPL, "fix: answer"));
  step = await h.call("dev_task_spec_dispatch", { ...base, phase: "implement" });
  await waitJob(h, step.job);
  await h.call("dev_task_spec_job_ended", { ...base, jobId: step.job.id });
  const passed = await green(h, base);
  assert.equal(specOf(core.show(h.repo, h.task.id)).green.sha, git(specOf(core.show(h.repo, h.task.id)).worktree.path, "rev-parse", "HEAD"));
  assert.equal(passed.task.specs[0].green.sha.length, 40);
});

test("a fix after the user's rejection carries the rejection reason to the implementer", async (t) => {
  const h = await harness(t, { door: "one-way" });
  await throughCodeReview(h);
  const current = core.show(h.repo, h.task.id);
  core.rejectSpec(h.repo, h.task.id, current.version, "alpha", "The answer must be configurable");
  const status = await h.call("dev_task_status", { taskId: h.task.id });
  assert.match(status.next.alpha, /驳回理由会自动带给实施者/);
  h.scripts.impl.push(() => fauxAssistantMessage("noted"));
  const step = await h.call("dev_task_spec_dispatch", { taskId: h.task.id, specId: "alpha", phase: "fix" });
  assert.match(h.run.get(step.job.id).task, /用户驳回理由：\nThe answer must be configurable/);
  await waitJob(h, step.job);
});

test("a tests dispatch after the user rejects a blocked test review carries the rejection reason", async (t) => {
  const h = await harness(t);
  const base = { taskId: h.task.id, specId: "alpha" };
  await h.call("dev_task_spec_prepare", base);
  h.scripts.impl.push(...writes(h.task.id, TEST_FILE, RED_TEST, "test: alpha"));
  const first = await h.call("dev_task_spec_dispatch", { ...base, phase: "tests" });
  await waitJob(h, first.job);
  await h.call("dev_task_spec_red_check", base);
  for (let round = 0; round < 3; round++) {
    h.scripts.review.push(() => fauxAssistantMessage("Looks fine to me."));
    const review = await h.call("dev_task_spec_review", { ...base, kind: "tests" });
    await waitJob(h, review.job);
    await assert.rejects(h.call("dev_task_spec_review_record", { ...base, version: core.show(h.repo, h.task.id).version, kind: "tests" }), /409/);
  }
  assert.equal(specOf(core.show(h.repo, h.task.id)).blockedBy, "unusable_reviews");
  core.rejectSpec(h.repo, h.task.id, core.show(h.repo, h.task.id).version, "alpha", "Cover the empty-list case");
  assert.equal(specOf(core.show(h.repo, h.task.id)).status, "writing_tests");
  h.scripts.impl.push(...writes(h.task.id, TEST_FILE, RED_TEST, "test: alpha again"));
  const again = await h.call("dev_task_spec_dispatch", { ...base, phase: "tests" });
  assert.match(h.run.get(again.job.id).task, /用户驳回理由：\nCover the empty-list case/);
  await waitJob(h, again.job);
  // The reason is consumed by that dispatch: a later tests dispatch does not repeat it.
  const latest = core.show(h.repo, h.task.id), alpha = specOf(latest);
  assert.equal(rejection(latest, alpha, alpha.jobs.filter((job) => job.phase === "tests").at(-1).startedAt), null);
});

test("I11: a project in a repository subfolder runs agents and checks in the same subfolder of the worktree", async (t) => {
  const h = await harness(t, { sub: "app", postMerge: [`node ${TEST_FILE}`] });
  mkdirSync(join(h.repo, "app"));
  writeFileSync(join(h.repo, "app", "README.md"), "app\n");
  commitAll(h.repo, "app folder");
  assert.equal(h.task.targetRelative, "app");
  const before = git(h.repo, "rev-parse", "HEAD");
  const reviewed = await throughCodeReview(h);
  assert.equal(specOf(reviewed.task).status, "ready_to_merge", JSON.stringify(reviewed));
  const alpha = specOf(core.show(h.repo, h.task.id));
  const job = h.run.get(alpha.jobs.find((item) => item.phase === "implement").jobId);
  assert.equal(job.cwd, join(alpha.worktree.path, "app"));
  assert.ok(job.task.includes(`只在 ${alpha.worktree.path} 内修改文件`), "writes stay scoped to the whole worktree");
  const merged = await h.call("dev_task_spec_merge", { taskId: h.task.id, specId: "alpha" });
  assert.equal(specOf(merged.task).status, "merged", JSON.stringify(merged));
  assert.deepEqual(git(h.repo, "show", "--name-only", "--format=", "HEAD").split("\n").sort(), ["app/check.test.cjs", "app/impl.cjs"]);
  assert.equal(git(h.repo, "rev-list", "--count", `${before}..HEAD`), "1");
});

test("a commit-msg hook rejecting the squash leaves changes staged and never suggests git revert", async (t) => {
  const h = await harness(t);
  await throughCodeReview(h);
  writeFileSync(join(h.repo, ".git", "hooks", "commit-msg"), "#!/bin/sh\necho rejected >&2\nexit 1\n", { mode: 0o755 });
  const head = git(h.repo, "rev-parse", "HEAD");
  const result = await h.call("dev_task_spec_merge", { taskId: h.task.id, specId: "alpha" });
  const alpha = specOf(result.task);
  assert.equal(alpha.status, "blocked");
  assert.equal(result.rolledBack, false);
  assert.match(alpha.blockedReason, /合并未完成/);
  assert.match(alpha.blockedReason, /暂存区/);
  assert.doesNotMatch(alpha.blockedReason, /git revert/);
  assert.doesNotMatch(alpha.blockedReason, /合并提交 [0-9a-f]+ 仍在/);
  assert.equal(git(h.repo, "rev-parse", "HEAD"), head);
  assert.match(git(h.repo, "status", "--porcelain"), /impl\.cjs/);
});

// ---- Phase 4 T1: budget reservation and cancel/revert job ends ----

test("T1: two parallel dispatches with 10 calls left reserve their share: each job gets at most floor(10/2) turns", async (t) => {
  const { inFlightSpawns } = await jiti.import("./dev-tasks-pipeline-tools.ts");
  const h = await harness(t, { independent: true });
  for (const specId of ["alpha", "beta"]) await h.call("dev_task_spec_prepare", { taskId: h.task.id, specId });
  const latest = core.show(h.repo, h.task.id);
  core.setBudget(h.repo, h.task.id, latest.version, { maxCalls: 10, maxCost: null });
  const turns = [];
  const spawn = h.run.spawn.bind(h.run);
  h.run.spawn = (args, ...rest) => { turns.push(args.maxTurns); return spawn(args, ...rest); };
  for (const specId of ["alpha", "beta"]) h.scripts.impl.push(...writes(h.task.id, FILES[specId].test, FILES[specId].red, `test: ${specId}`, specId));
  const steps = await Promise.all(["alpha", "beta"].map((specId) => h.call("dev_task_spec_dispatch", { taskId: h.task.id, specId, phase: "tests" })));
  assert.equal(turns.length, 2);
  for (const value of turns) assert.ok(value >= 1 && value <= 5, `maxTurns ${value} > floor(10/2)`);
  assert.equal(inFlightSpawns(h.task.id), 0, "reservations are released once the jobs are recorded");
  for (const step of steps) await h.run.result(step.job.id, 30);
});

test("T1: a failed spawn releases its reservation", async (t) => {
  const { inFlightSpawns } = await jiti.import("./dev-tasks-pipeline-tools.ts");
  const h = await harness(t, { independent: true });
  for (const specId of ["alpha", "beta"]) await h.call("dev_task_spec_prepare", { taskId: h.task.id, specId });
  const latest = core.show(h.repo, h.task.id);
  core.setBudget(h.repo, h.task.id, latest.version, { maxCalls: 10, maxCost: null });
  const turns = [];
  const spawn = h.run.spawn.bind(h.run);
  let fail = true;
  h.run.spawn = async (args, ...rest) => { turns.push(args.maxTurns); if (fail) { fail = false; throw new Error("spawn refused"); } return spawn(args, ...rest); };
  await assert.rejects(h.call("dev_task_spec_dispatch", { taskId: h.task.id, specId: "alpha", phase: "tests" }), /spawn refused/);
  assert.equal(inFlightSpawns(h.task.id), 0);
  h.scripts.impl.push(...writes(h.task.id, FILES.beta.test, FILES.beta.red, "test: beta", "beta"));
  const step = await h.call("dev_task_spec_dispatch", { taskId: h.task.id, specId: "beta", phase: "tests" });
  assert.deepEqual(turns, [10, 10], "the failed spawn holds no reservation");
  await h.run.result(step.job.id, 30);
});

test("T1: a job the user's cancel ended is recorded but queues no wake", async (t) => {
  const h = await harness(t);
  const base = { taskId: h.task.id, specId: "alpha" };
  await h.call("dev_task_spec_prepare", base);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  h.scripts.impl.push(async () => { await gate; return fauxAssistantMessage("late"); });
  const dispatched = await h.call("dev_task_spec_dispatch", { ...base, phase: "tests" });
  const count = () => wakes.list().filter((entry) => entry.taskId === h.task.id).reduce((sum, entry) => sum + entry.reasons.length, 0);
  const before = count();
  const open = core.show(h.repo, h.task.id);
  core.cancelTask(h.repo, h.task.id, open.version, "stop");
  await h.run.cancel(dispatched.job.id);
  release();
  const job = specOf(core.show(h.repo, h.task.id)).jobs.find((item) => item.jobId === dispatched.job.id);
  assert.equal(job.status, "cancelled", "job_ended recorded");
  assert.equal(count(), before, "no wake for a cancelled task's job");
});

test("T1: a job cancelled while its task is open (revert, main agent) is recorded but queues no wake; a turn-limit stop still wakes", async (t) => {
  const h = await harness(t);
  const base = { taskId: h.task.id, specId: "alpha" };
  await h.call("dev_task_spec_prepare", base);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let asked;
  const asking = new Promise((resolve) => { asked = resolve; });
  h.scripts.impl.push(async () => { asked(); await gate; return fauxAssistantMessage("late"); });
  const dispatched = await h.call("dev_task_spec_dispatch", { ...base, phase: "tests" });
  const count = () => wakes.list().filter((entry) => entry.taskId === h.task.id).reduce((sum, entry) => sum + entry.reasons.length, 0);
  const before = count();
  await asking; // the child's request took its scripted response
  await h.run.cancel(dispatched.job.id);
  release();
  assert.equal(specOf(core.show(h.repo, h.task.id)).jobs.find((item) => item.jobId === dispatched.job.id).status, "cancelled");
  assert.equal(count(), before, "no wake for a cancelled job");
  // A job stopped at its budget turn limit ends cancelled too, but the main chat must hear of it.
  const open = core.show(h.repo, h.task.id);
  core.setBudget(h.repo, h.task.id, open.version, { maxCalls: (open.usage?.calls ?? 0) + 1, maxCost: null });
  h.scripts.impl.push(toolCall("write", { path: TEST_FILE, content: RED_TEST }), () => fauxAssistantMessage("never reached"));
  const limited = await h.call("dev_task_spec_dispatch", { ...base, phase: "tests" });
  const done = await h.run.result(limited.job.id, 30);
  assert.equal(done.status, "cancelled");
  assert.match(done.error ?? "", /turn limit/);
  assert.equal(count(), before + 1, "the turn-limit stop wakes the main chat");
});

test("the docs sub-spec runs prepare → implement → code review → merge after every code spec, with no test gates", async (t) => {
  const docs = [{ path: "docs/guide.md", change: "describe answer()", action: "create" }];
  const h = await harness(t, { independent: true, postMerge: ["node -e \"process.exit(0)\""], docs });
  const base = { taskId: h.task.id, specId: "docs" };
  assert.deepEqual(h.task.specs.map((item) => item.id), ["alpha", "beta", "docs"]);
  await assert.rejects(h.call("dev_task_spec_prepare", base), /409[\s\S]*alpha/);
  for (const specId of ["alpha", "beta"]) {
    await throughCodeReview(h, undefined, specId);
    const merged = await h.call("dev_task_spec_merge", { taskId: h.task.id, specId });
    assert.equal(specOf(merged.task, specId).status, "merged", JSON.stringify(merged));
  }
  const before = git(h.repo, "rev-parse", "HEAD");
  let step = await h.call("dev_task_spec_prepare", base);
  assert.equal(specOf(step.task, "docs").status, "ready", JSON.stringify(step));
  assert.match(step.next, /dev_task_spec_dispatch phase=implement/);
  await assert.rejects(h.call("dev_task_spec_dispatch", { ...base, phase: "tests" }), /文档子 Spec/);
  h.scripts.impl.push(...writes(h.task.id, "docs/guide.md", "# Guide\n\nanswer() returns 42.\n", "docs: guide", "docs"));
  step = await h.call("dev_task_spec_dispatch", { ...base, phase: "implement" });
  const implJob = h.run.get(step.job.id);
  assert.match(implJob.task, /docs\/guide\.md/);
  assert.match(implJob.task, /已合并/);
  assert.match(implJob.task, /AGENTS\.md/);
  assert.doesNotMatch(implJob.task, /让已提交的测试通过/);
  await waitJob(h, step.job);
  step = await h.call("dev_task_spec_job_ended", { ...base, jobId: step.job.id });
  assert.match(step.next, /dev_task_spec_review kind=code/);
  await assert.rejects(h.call("dev_task_spec_green_check", base), /文档子 Spec/);
  await assert.rejects(h.call("dev_task_spec_review", { ...base, kind: "tests" }), /文档子 Spec/);
  // Docs write guard: a change outside the listed docs paths is refused before any reviewer starts.
  h.scripts.impl.push(...writes(h.task.id, "notes.txt", "stray\n", "docs: stray", "docs"));
  step = await h.call("dev_task_spec_dispatch", { ...base, phase: "implement" });
  await waitJob(h, step.job);
  await h.call("dev_task_spec_job_ended", { ...base, jobId: step.job.id });
  await assert.rejects(h.call("dev_task_spec_review", { ...base, kind: "code" }), /未列出[\s\S]*notes\.txt/);
  h.scripts.impl.push(toolCall("bash", { command: `git rm -q notes.txt && git commit -q -m "docs: drop stray" -m "Dev-Task: ${h.task.id}/docs"` }), () => fauxAssistantMessage("removed"));
  step = await h.call("dev_task_spec_dispatch", { ...base, phase: "implement" });
  await waitJob(h, step.job);
  await h.call("dev_task_spec_job_ended", { ...base, jobId: step.job.id });
  h.scripts.review.push(verdict({ specAxis: "pass", standardsAxis: "pass", issues: [] }));
  step = await h.call("dev_task_spec_review", { ...base, kind: "code" });
  const reviewJob = h.run.get(step.job.id);
  assert.match(reviewJob.task, /文档与合并后的代码一致/);
  assert.match(readFileSync(step.diff, "utf8"), /docs\/guide\.md/);
  await waitJob(h, step.job);
  step = await h.call("dev_task_spec_job_ended", { ...base, jobId: step.job.id });
  step = await h.call("dev_task_spec_review_record", { ...base, version: step.task.version, kind: "code" });
  assert.equal(specOf(step.task, "docs").status, "ready_to_merge", JSON.stringify(step));
  const merged = await h.call("dev_task_spec_merge", base);
  assert.equal(specOf(merged.task, "docs").status, "merged", JSON.stringify(merged));
  assert.equal(git(h.repo, "rev-list", "--count", `${before}..HEAD`), "1");
  assert.match(git(h.repo, "log", "-1", "--format=%B"), /^docs: Update documentation\n/);
  assert.deepEqual(git(h.repo, "show", "--name-only", "--format=", "HEAD").split("\n"), ["docs/guide.md"]);
  assert.deepEqual(specOf(core.show(h.repo, h.task.id), "docs").checksLog.map((item) => item.kind), ["baseline", "postMerge"]);
});

test("I2: a finished code review must be recorded before another runs; an unparsable output is marked unusable and may be re-run", async (t) => {
  const h = await harness(t);
  const base = { taskId: h.task.id, specId: "alpha" };
  // A failing verdict the main agent would rather not record: it cannot be replaced by a new review.
  const reviewed = await throughCodeReview(h, { specAxis: "fail", standardsAxis: "pass", issues: [{ id: "i1", severity: "important", text: "bug" }] });
  assert.equal(specOf(reviewed.task).status, "fixing", "recorded normally");
  h.scripts.impl.push(...writes(h.task.id, "impl.cjs", "module.exports = () => 42; // fixed\n", "fix: alpha"));
  let step = await h.call("dev_task_spec_dispatch", { ...base, phase: "fix" });
  await waitJob(h, step.job);
  await green(h, base);
  h.scripts.review.push(verdict({ specAxis: "fail", standardsAxis: "fail", issues: [{ id: "i2", severity: "critical", text: "still broken" }] }));
  step = await h.call("dev_task_spec_review", { ...base, kind: "code" });
  await waitJob(h, step.job);
  await assert.rejects(h.call("dev_task_spec_review", { ...base, kind: "code" }), /上一次代码审查的结果还没有记录/);
  assert.match((await h.call("dev_task_status", { taskId: h.task.id })).next.alpha, /dev_task_spec_review_record kind=code/);
  step = await h.call("dev_task_spec_review_record", { ...base, version: core.show(h.repo, h.task.id).version, kind: "code" });
  assert.equal(specOf(step.task).status, "fixing", "the failing verdict counts");
  // An unparsable output: refused, marked unusable, and the review may run again.
  h.scripts.impl.push(...writes(h.task.id, "impl.cjs", "module.exports = () => 42; // fixed twice\n", "fix: alpha again"));
  step = await h.call("dev_task_spec_dispatch", { ...base, phase: "fix" });
  await waitJob(h, step.job);
  await green(h, base);
  h.scripts.review.push(() => fauxAssistantMessage("Looks fine."));
  step = await h.call("dev_task_spec_review", { ...base, kind: "code" });
  await waitJob(h, step.job);
  await assert.rejects(h.call("dev_task_spec_review_record", { ...base, version: core.show(h.repo, h.task.id).version, kind: "code" }), /409[\s\S]*标记为无法使用/);
  const alpha = specOf(core.show(h.repo, h.task.id));
  assert.deepEqual([alpha.status, alpha.unusableReviews, alpha.jobs.at(-1).unusable], ["reviewing", 1, true]);
  assert.match((await h.call("dev_task_status", { taskId: h.task.id })).next.alpha, /^dev_task_spec_review kind=code$/);
  h.scripts.review.push(verdict({ specAxis: "pass", standardsAxis: "pass", issues: [] }));
  step = await h.call("dev_task_spec_review", { ...base, kind: "code" });
  await waitJob(h, step.job);
  step = await h.call("dev_task_spec_review_record", { ...base, version: core.show(h.repo, h.task.id).version, kind: "code" });
  assert.equal(specOf(step.task).status, "ready_to_merge");
  assert.equal(specOf(step.task).unusableReviews, undefined);
});

test("a spec's plan context files are inlined in its implementer's and reviewers' briefs", async (t) => {
  const h = await harness(t, { context: [{ path: "CONVENTIONS.md", reason: "naming rules" }, { path: "missing.md", reason: "new file" }] });
  writeFileSync(join(h.repo, "CONVENTIONS.md"), "ALWAYS name answers like the answer\n");
  git(h.repo, "add", "CONVENTIONS.md"); git(h.repo, "commit", "-q", "-m", "conventions");
  assert.deepEqual(core.show(h.repo, h.task.id).specs[0].context.map((item) => item.path), ["CONVENTIONS.md", "missing.md"]);
  assert.match(readFileSync(join(h.repo, "dev-tasks", h.task.id, "specs", "alpha", "spec.md"), "utf8"), /## 上下文[\s\S]*CONVENTIONS\.md/);
  await h.call("dev_task_spec_prepare", { taskId: h.task.id, specId: "alpha" });
  h.scripts.impl.push(() => fauxAssistantMessage("tests written"));
  const step = await h.call("dev_task_spec_dispatch", { taskId: h.task.id, specId: "alpha", phase: "tests" });
  const brief = h.run.get(step.job.id).task;
  assert.match(brief, /上下文文件[\s\S]*### CONVENTIONS\.md（naming rules）\n```\nALWAYS name answers like the answer/);
  assert.match(brief, /### missing\.md（new file）\n（不存在/);
  await waitJob(h, step.job);
});

test("dev_task_status returns a compact summary for a pipeline task unless full is asked for", async (t) => {
  const h = await harness(t);
  await throughCodeReview(h);
  const brief = await h.call("dev_task_status", { taskId: h.task.id });
  const full = await h.call("dev_task_status", { taskId: h.task.id, full: true });
  assert.equal(brief.brief, true);
  for (const key of ["id", "version", "status", "stage", "targetBranch", "paused", "autoAdvance", "budget", "usage"]) assert.ok(key in brief.task, key);
  assert.equal(brief.task.version, full.task.version, "the version a write needs is in the summary");
  const alpha = brief.task.specs.find((item) => item.id === "alpha");
  for (const key of ["status", "door", "dependsOn", "fixRounds", "latestReview"]) assert.ok(key in alpha, key);
  for (const key of ["testCases", "checksLog", "steps", "checklist"]) assert.ok(!(key in alpha), `${key} stays out of the summary`);
  assert.ok(Array.isArray(full.task.specs[0].testCases) && Array.isArray(full.task.specs[0].checksLog) && full.task.decisions);
  assert.deepEqual(brief.next, full.next);
  assert.ok(JSON.stringify(brief).length < JSON.stringify(full).length * 0.8, `${JSON.stringify(brief).length} vs ${JSON.stringify(full).length}`);
  console.log("status size", JSON.stringify(brief).length, "vs full", JSON.stringify(full).length);
});

test("reviewers keep their read-only tools when the parent replaced read and has grep, find and ls off", async (t) => {
  // What a parent with an editing extension looks like: only bash and write count as the parent's own built-ins.
  const h = await harness(t, { tools: ["bash", "write"] });
  await throughCodeReview(h);
  const jobs = specOf(core.show(h.repo, h.task.id)).jobs;
  const reviewer = h.run.get(jobs.find((job) => job.phase === "code_review").jobId);
  assert.deepEqual(reviewer.tools, ["read", "grep", "find", "ls", "dev_task_submit_review"], "a code reviewer is never blind and can always submit");
  const testReviewer = h.run.get(jobs.find((job) => job.phase === "test_review").jobId);
  assert.deepEqual(testReviewer.tools, ["read", "grep", "find", "ls", "dev_task_submit_review"]);
  const implementer = h.run.get(jobs.find((job) => job.phase === "implement").jobId);
  assert.deepEqual(implementer.tools, ["bash", "write"], "implementers still get only the parent's own enabled built-ins");
});

test("an implementer is not dispatched when the parent has no tool that can change files", async (t) => {
  const h = await harness(t, { tools: ["read", "grep", "find", "ls"] });
  await h.call("dev_task_spec_prepare", { taskId: h.task.id, specId: "alpha" });
  await assert.rejects(h.call("dev_task_spec_dispatch", { taskId: h.task.id, specId: "alpha", phase: "tests" }), /实施子 Agent需要能修改文件的工具/);
  assert.equal(specOf(core.show(h.repo, h.task.id)).jobs.length, 0, "nothing was recorded or started");
  assert.equal(specOf(core.show(h.repo, h.task.id)).status, "ready");
});

test("hands-off: a one-way spec that passed its review is approved on the user's pre-authorization and merges", async (t) => {
  const h = await harness(t, { door: "one-way" });
  // The switch is the user's (web PATCH); the test sets it through the core like the route does.
  core.setTaskAutonomy(h.repo, h.task.id, core.show(h.repo, h.task.id).version, "hands-off");
  const reviewed = await throughCodeReview(h);
  assert.match(reviewed.autoApproved, /无人介入/);
  assert.equal(specOf(reviewed.task).status, "ready_to_merge", "no stop at awaiting_approval");
  const decisions = core.show(h.repo, h.task.id).decisions;
  assert.ok(decisions.some((item) => item.kind === "autonomy" && item.by === "user"));
  const approval = decisions.find((item) => item.kind === "approve");
  assert.ok(approval && approval.by === "user" && approval.sha, "recorded like the user's approval, bound to the reviewed commit");
  const merged = await h.call("dev_task_spec_merge", { taskId: h.task.id, specId: "alpha" });
  assert.equal(specOf(merged.task).status, "merged");
});

test("without hands-off the same review still waits for the user", async (t) => {
  const h = await harness(t, { door: "one-way" });
  const reviewed = await throughCodeReview(h);
  assert.equal(reviewed.autoApproved, undefined);
  assert.equal(specOf(reviewed.task).status, "awaiting_approval");
});

// Prepare alpha, write its tests and verify them red: the spec waits for its test review.
async function toTestReview(h) {
  const base = { taskId: h.task.id, specId: "alpha" }, files = FILES.alpha;
  await h.call("dev_task_spec_prepare", base);
  h.scripts.impl.push(...writes(h.task.id, files.test, files.red, "test: alpha", "alpha"));
  let step = await h.call("dev_task_spec_dispatch", { ...base, phase: "tests" });
  await waitJob(h, step.job);
  await h.call("dev_task_spec_job_ended", { ...base, jobId: step.job.id });
  step = await h.call("dev_task_spec_red_check", base);
  assert.equal(specOf(step.task, "alpha").status, "test_review");
  return base;
}
async function reviewTests(h, base) {
  let step = await h.call("dev_task_spec_review", { ...base, kind: "tests" });
  const job = step.job;
  await waitJob(h, job);
  step = await h.call("dev_task_spec_job_ended", { ...base, jobId: job.id });
  return { job, record: () => h.call("dev_task_spec_review_record", { ...base, version: step.task.version, kind: "tests" }) };
}
const PROSE = "## 审查结论：REQUEST_CHANGES\n\n### P1\n\n1. `tests/test_x.py:10`：预览和实发同时出错时测试仍会通过，需要独立预期。\n2. `tests/test_y.py:3`：没有覆盖关闭活动的入口。\n\n已只读审查完整 diff 和 Spec。";

test("a reviewer's dev_task_submit_review call is its verdict, even when its last reply is a Markdown report", async (t) => {
  const h = await harness(t);
  const base = await toTestReview(h);
  h.scripts.review.push(toolCall("dev_task_submit_review", { pass: false, issues: [{ id: "i1", severity: "important", text: "没有覆盖关闭活动的入口", file: "tests/test_y.py", line: 3 }] }), () => fauxAssistantMessage(PROSE));
  const { job, record } = await reviewTests(h, base);
  const finished = h.run.get(job.id);
  assert.deepEqual(finished.tools, ["read", "grep", "find", "ls", "dev_task_submit_review"], "the reviewer can read and can submit, nothing else");
  assert.match(finished.submitted, /"pass":false/);
  const recorded = await record();
  assert.equal(specOf(recorded.task, "alpha").status, "writing_tests", "a failed tests review sends the tests back");
  assert.equal(recorded.verdict.pass, false);
  assert.deepEqual(recorded.verdict.issues.map((issue) => [issue.id, issue.severity, issue.file, issue.line]), [["i1", "important", "tests/test_y.py", 3]]);
  assert.equal(specOf(recorded.task, "alpha").unusableReviews, undefined, "a submitted verdict is never unusable");
});

test("a substantive review without a verdict is recorded as not passed with its text as the issue, never as a pass", async (t) => {
  const h = await harness(t);
  const base = await toTestReview(h);
  h.scripts.review.push(() => fauxAssistantMessage(PROSE));
  const { record } = await reviewTests(h, base);
  const recorded = await record();
  assert.match(recorded.salvaged, /按“未通过”记录/);
  assert.equal(specOf(recorded.task, "alpha").status, "writing_tests");
  assert.equal(specOf(recorded.task, "alpha").unusableReviews, undefined, "it does not count towards the three-strikes block");
  assert.equal(specOf(core.show(h.repo, h.task.id), "alpha").testReview?.passed, false, "the failed review is on the record");
});

test("a reply that says the review could not be done stays unusable (and three block the spec)", async (t) => {
  const h = await harness(t);
  const base = await toTestReview(h);
  const blind = "未能执行审查：当前没有任何工具，读不了改动包，也读不了 Spec，所以给不出结论。请检查工具配置后重新派发这次审查。";
  for (let round = 1; round <= 3; round++) {
    h.scripts.review.push(() => fauxAssistantMessage(blind));
    const { record } = await reviewTests(h, base);
    await assert.rejects(record(), /409/);
  }
  const spec = specOf(core.show(h.repo, h.task.id), "alpha");
  assert.equal(spec.status, "blocked");
  assert.equal(spec.blockedBy, "unusable_reviews");
  // The user's way out that keeps the work: run the review again on the same tests (the red evidence stays).
  const current = core.show(h.repo, h.task.id);
  const retried = core.retryReview(h.repo, h.task.id, current.version, "alpha");
  const again = specOf(retried, "alpha");
  assert.equal(again.status, "test_review");
  assert.equal(again.blockedBy, undefined);
  assert.equal(again.unusableReviews, undefined);
  assert.ok(again.testGate?.redSha, "the red evidence stayed");
  assert.equal(retried.decisions.at(-1).kind, "retry-review");
  // And it works now: the review submits through the tool.
  h.scripts.review.push(toolCall("dev_task_submit_review", { pass: true, issues: [] }), () => fauxAssistantMessage("done"));
  const { record } = await reviewTests(h, base);
  assert.equal(specOf((await record()).task, "alpha").status, "implementing");
  // Only a spec blocked this way can be retried.
  assert.throws(() => core.retryReview(h.repo, h.task.id, core.show(h.repo, h.task.id).version, "alpha"), /只有因审查输出多次无法使用/);
});

test("main workspace mode: a full task's specs run one after another in the project's own workspace, without worktrees", async (t) => {
  const h = await harness(t, { workspace: "main" });
  const before = git(h.repo, "rev-parse", "HEAD");
  assert.equal(h.task.workspace, "main");
  assert.equal(h.task.size, "full");
  // alpha: prepared in place, reviewed, merged as one squashed commit on the target branch.
  const reviewed = await throughCodeReview(h);
  assert.equal(specOf(core.show(h.repo, h.task.id)).worktree, null, "no worktree");
  assert.equal(specOf(core.show(h.repo, h.task.id)).baseSha, before);
  assert.equal(specOf(reviewed.task).status, "ready_to_merge");
  assert.ok(!git(h.repo, "worktree", "list").includes("-worktrees"), "no worktree was created");
  const merged = await h.call("dev_task_spec_merge", { taskId: h.task.id, specId: "alpha" });
  assert.equal(specOf(merged.task, "alpha").status, "merged", JSON.stringify(merged));
  assert.equal(git(h.repo, "rev-list", "--count", `${before}..HEAD`), "1");
  // beta depends on alpha: prepared in place from the new HEAD, and the decision names the environment.
  assert.match(core.show(h.repo, h.task.id).decisions.find((item) => item.kind === "confirm").detail, /主工作区/);
  const prepared = await h.call("dev_task_spec_prepare", { taskId: h.task.id, specId: "beta" });
  assert.equal(specOf(prepared.task, "beta").status, "ready");
  assert.equal(specOf(core.show(h.repo, h.task.id), "beta").baseSha, git(h.repo, "rev-parse", "HEAD"));
});

test("in place, a spec that never finished preparing (no starting commit) cannot be dispatched", async (t) => {
  const h = await harness(t, { workspace: "main" });
  const task = core.show(h.repo, h.task.id);
  const blocked = { ...task, specs: task.specs.map((item) => item.id === "alpha" ? { ...item, status: "blocked", blockedReason: "install failed", baseSha: undefined } : item) };
  assert.throws(() => core.checkTransition(blocked, "alpha", "dispatched", { role: "implementer", phase: "fix", jobId: "x" }), /没有起始提交|还没有完成准备/);
});

test("main workspace mode does one spec at a time even when the specs are independent", async (t) => {
  const h = await harness(t, { workspace: "main", independent: true });
  await h.call("dev_task_spec_prepare", { taskId: h.task.id, specId: "alpha" });
  await assert.rejects(h.call("dev_task_spec_prepare", { taskId: h.task.id, specId: "beta" }), /一次只做一个子 Spec[\s\S]*alpha/);
});

test("the main workspace needs a Git target, and a small task is already in place", async (t) => {
  const h = await harness(t);
  const draft = (id) => core.show(h.repo, id);
  assert.equal(draft(h.task.id).workspace, undefined, "worktrees are the default");
  // A new draft confirmed without a branch: refused.
  let fresh = core.startDraft(h.repo, { title: "No Target", mainSession: { engine: "pi", id: "other-session" } });
  fresh = core.setDraftState(h.repo, fresh.id, fresh.version, "planning");
  writeFileSync(join(h.repo, "dev-tasks", "drafts", fresh.id, "plan.json"), JSON.stringify({ schemaVersion: 1, size: "small", specs: [spec("solo")], conflicts: [], docs: [], checks: { baseline: [], test: "node {files}", postMerge: [] } }));
  fresh = core.setDraftState(h.repo, fresh.id, fresh.version, "reviewing");
  fresh = core.recordReview(h.repo, fresh.id, fresh.version, { round: 1, verdicts: [], issues: [] });
  fresh = core.planReady(h.repo, fresh.id, fresh.version).draft;
  assert.throws(() => core.confirmDraft(h.repo, fresh.id, fresh.version, { doors: {}, approvedTestCases: {}, rulings: {}, workspace: "main" }), /主工作区模式需要一个 Git 目标分支/);
  const small = core.confirmDraft(h.repo, fresh.id, fresh.version, { doors: {}, approvedTestCases: {}, rulings: {}, workspace: "main", targetBranch: "main", targetPath: h.repo });
  assert.equal(small.workspace, undefined, "a small task is in place anyway: the field is not needed");
  assert.equal(small.size, "small");
});

test("a failing dependency install is tried again (up to three times) before the spec is blocked; a failing baseline is not", async (t) => {
  const marker = join(tmpdir(), `pi-install-flaky-${Date.now()}`);
  const h = await harness(t, { checks: { install: `node -e "const fs=require('fs');const f=process.argv[1];const n=fs.existsSync(f)?Number(fs.readFileSync(f,'utf8')):0;fs.writeFileSync(f,String(n+1));process.exit(n<1?1:0)" ${marker}`, linkDependencies: false } });
  t.after(() => rmSync(marker, { force: true }));
  const prepared = await h.call("dev_task_spec_prepare", { taskId: h.task.id, specId: "alpha" });
  assert.equal(specOf(prepared.task).status, "ready", JSON.stringify(prepared));
  assert.equal(readFileSync(marker, "utf8"), "2", "the first try failed, the second passed");
  const logs = specOf(core.show(h.repo, h.task.id)).checksLog.filter((item) => item.kind === "install");
  assert.equal(logs.length, 2, "each try has its own log");
});

test("only a reviewer's first accepted dev_task_submit_review call counts", async (t) => {
  const h = await harness(t);
  const base = await toTestReview(h);
  const issue = { id: "i1", severity: "important", text: "没有覆盖关闭活动的入口", file: "tests/test_y.py", line: 3 };
  h.scripts.review.push(toolCall("dev_task_submit_review", { pass: false, issues: [issue] }), toolCall("dev_task_submit_review", { pass: true, issues: [] }), () => fauxAssistantMessage("done"));
  const { job } = await reviewTests(h, base);
  assert.match(h.run.get(job.id).submitted, /"pass":false/);
});
