import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { createJiti } from "jiti";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";

// Phase 3 usage counting: child assistant messages of a task's pipeline jobs and the main chat's
// assistant messages while it owns an open task, batched into core addUsage.
const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const { PiSubagentRuntime } = await jiti.import("./pi-subagent-runtime.ts");
const { createPiSubagentChild } = await jiti.import("./pi-subagent-extension.ts");
const { createDevTasksExtension } = await jiti.import("./dev-tasks-extension.ts");
const usageModule = await jiti.import("./dev-tasks-usage.ts");
const { flushDevTaskUsage, pendingDevTaskUsage, recordTaskUsage, recordMainUsage } = usageModule;
const core = createRequire(import.meta.url)("../server/dev-tasks/index.cjs");

const PROVIDER = "dev-tasks-usage-fixture";
const SESSION = "usage-main-session";
const TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"];
const TEST_FILE = "check.test.cjs";
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const COST = 0.25;

function spec(id) {
  return {
    id, title: `Spec ${id}`, position: `Position of ${id}`, goal: `Goal of ${id}`, scope: "scope", acceptance: ["answers 42"], steps: ["do"],
    files: [{ path: "impl.cjs", action: "create" }, { path: TEST_FILE, action: "test" }],
    interfaces: { consumes: [], produces: ["answer()"] }, constraints: [], reviewFocus: [], door: "two-way", doorReason: "why", dependsOn: [],
    testCases: [{ id: "t1", acceptance: 0, given: "a", when: "b", then: "c", kind: "unit", file: TEST_FILE }],
  };
}
function confirmTask(repo, session = SESSION) {
  let draft = core.startDraft(repo, { title: "Usage", mainSession: { engine: "pi", id: session } });
  draft = core.setDraftState(repo, draft.id, draft.version, "planning");
  draft = core.setDraftState(repo, draft.id, draft.version, "reviewing");
  const checks = { baseline: ["node -e \"process.exit(0)\""], test: "node {files}", postMerge: ["node -e \"process.exit(0)\""] };
  writeFileSync(join(repo, "dev-tasks", "drafts", draft.id, "plan.json"), JSON.stringify({ schemaVersion: 1, size: "small", specs: [spec("alpha")], conflicts: [], docs: [], checks }));
  draft = core.recordReview(repo, draft.id, draft.version, { round: 1, verdicts: [], issues: [] });
  const ready = core.planReady(repo, draft.id, draft.version);
  assert.deepEqual(ready.errors, []);
  draft = ready.draft;
  return core.confirmDraft(repo, draft.id, draft.version, { doors: {}, approvedTestCases: { alpha: true }, rulings: {}, targetBranch: "main", targetPath: repo });
}
// The faux provider always reports zero cost: this child wrapper adds a provider-like cost.total
// to every assistant message_end the real SDK child emits.
function withCost(child) {
  return new Proxy(child, { get(target, key) {
    if (key === "subscribe") return (listener) => target.subscribe((event) => listener(event.type === "message_end" && event.message.role === "assistant"
      ? { ...event, message: { ...event.message, usage: { ...event.message.usage, cost: { ...event.message.usage.cost, total: COST } } } } : event));
    const value = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
}
const costly = (text, cost) => ({ ...fauxAssistantMessage(text), usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost } } });

async function harness(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-dev-tasks-usage-")));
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
  const script = [];
  faux.setResponses(Array.from({ length: 100 }, () => (context) => (script.shift() ?? (() => fauxAssistantMessage("done")))(context)));
  const ctx = { cwd: repo, model: faux.getModel("main-model"), thinkingLevel: "low", ui: {}, mode: "rpc",
    modelRegistry: { find: (provider, id) => provider === PROVIDER ? faux.getModel(id) : undefined } };
  const run = new PiSubagentRuntime(SESSION, { allowedTools: () => TOOLS, createChild: async (options) => withCost(await createPiSubagentChild(options, { modelRuntime })) });
  t.after(() => run.dispose());
  const tools = new Map(), handlers = new Map();
  createDevTasksExtension(run, () => SESSION).factory({ on: (name, fn) => handlers.set(name, fn), registerTool: (tool) => tools.set(tool.name, tool) });
  const call = async (name, input) => (await tools.get(name).execute("call", input, undefined, () => {}, ctx)).details;
  t.after(() => { flushDevTaskUsage(); });
  return { dir, repo, task: confirmTask(repo), script, run, call, handlers, ctx };
}
const usageFile = (repo, id) => JSON.parse(readFileSync(join(repo, "dev-tasks", id, "usage.json"), "utf8"));
const toolCall = (name, args) => () => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

test("every assistant message of a dispatched child counts for its task role and the budget pauses the task", async (t) => {
  const h = await harness(t);
  const base = { taskId: h.task.id, specId: "alpha" };
  let task = core.setBudget(h.repo, h.task.id, h.task.version, { maxCalls: 3, maxCost: null });
  const prepared = await h.call("dev_task_spec_prepare", base);
  assert.equal(prepared.task.specs[0].status, "ready", JSON.stringify(prepared));
  // Three child assistant messages: two tool calls and the final report.
  h.script.push(toolCall("write", { path: TEST_FILE, content: "require('node:assert').equal(require('./impl.cjs')(), 42);\n" }),
    toolCall("bash", { command: `git add -A && git commit -q -m "test: alpha" -m "Dev-Task: ${h.task.id}/alpha"` }), () => fauxAssistantMessage("committed"));
  const step = await h.call("dev_task_spec_dispatch", { ...base, phase: "tests" });
  const done = await h.run.result(step.job.id, 30);
  assert.equal(done.status, "completed", done.error);
  // Flushed immediately when the job ended, without waiting for the 5 s batch.
  const file = usageFile(h.repo, h.task.id);
  assert.deepEqual(file.byRole.implementer, { calls: 3, cost: 0.75 });
  assert.equal(file.calls, 3);
  assert.equal(file.cost, 0.75);
  assert.deepEqual(file.byRole.main, { calls: 0, cost: 0 });
  task = core.show(h.repo, h.task.id);
  assert.equal(task.paused?.reason, "budget");
});

test("main chat assistant messages count for the chat's single open task, batched until the flush", async (t) => {
  const h = await harness(t);
  const onEnd = h.handlers.get("message_end");
  assert.ok(onEnd, "the extension listens to message_end");
  await onEnd({ type: "message_end", message: costly("plan", 0.1) }, h.ctx);
  await onEnd({ type: "message_end", message: costly("more", 0.2) }, h.ctx);
  await onEnd({ type: "message_end", message: { role: "user", content: "hi", timestamp: Date.now() } }, h.ctx);
  // Batched in memory: nothing written before the flush.
  assert.equal(core.show(h.repo, h.task.id).usage.calls, 0);
  flushDevTaskUsage();
  const usage = core.show(h.repo, h.task.id).usage;
  assert.deepEqual(usage.byRole.main, { calls: 2, cost: 0.3 });
  assert.equal(usage.calls, 2);
  // Another chat's messages and messages without an open task count for nothing.
  await onEnd({ type: "message_end", message: costly("x", 1) }, { ...h.ctx, cwd: join(h.dir, "agent") });
  flushDevTaskUsage();
  assert.equal(core.show(h.repo, h.task.id).usage.calls, 2);
  assert.equal(pendingDevTaskUsage(), 0);
});

test("the main chat counts while the task is paused, but not once it is cancelled", async (t) => {
  const h = await harness(t);
  const onEnd = h.handlers.get("message_end");
  let task = core.pauseTask(h.repo, h.task.id, h.task.version);
  await onEnd({ type: "message_end", message: costly("paused", 0) }, h.ctx);
  flushDevTaskUsage();
  assert.equal(core.show(h.repo, h.task.id).usage.byRole.main.calls, 1);
  task = core.show(h.repo, h.task.id);
  core.cancelTask(h.repo, h.task.id, task.version);
  await onEnd({ type: "message_end", message: costly("after", 0) }, h.ctx);
  flushDevTaskUsage();
  assert.equal(core.show(h.repo, h.task.id).usage.byRole.main.calls, 1);
});

test("batches flush on a 5 s timer, retry transient failures and drop permanent ones", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const written = [];
  let fail = { status: 409 };
  const fake = { addUsage(cwd, id, usage) { if (fail) { const error = Object.assign(new Error("locked"), fail); fail = null; throw error; } written.push({ cwd, id, ...usage }); }, list: () => ({ tasks: [] }) };
  recordTaskUsage(fake, { cwd: "/p", taskId: "t1", role: "implementer" }, { cost: { total: 0.5 } });
  recordTaskUsage(fake, { cwd: "/p", taskId: "t1", role: "implementer" }, undefined);
  assert.equal(pendingDevTaskUsage(), 1);
  t.mock.timers.tick(5000);
  // The lock was busy: the batch stays for the next tick.
  assert.deepEqual(written, []);
  assert.equal(pendingDevTaskUsage(), 1);
  t.mock.timers.tick(5000);
  assert.deepEqual(written, [{ cwd: "/p", id: "t1", calls: 2, cost: 0.5, role: "implementer" }]);
  assert.equal(pendingDevTaskUsage(), 0);
  // A deleted task (404) is dropped instead of retried forever.
  fail = { status: 404 };
  recordTaskUsage(fake, { cwd: "/p", taskId: "gone", role: "codeReviewer" }, { cost: { total: 1 } });
  t.mock.timers.tick(5000);
  assert.equal(pendingDevTaskUsage(), 0);
  // Main usage without a matching open task is dropped at the flush.
  recordMainUsage(fake, { cwd: "/p", sessionId: "s" }, { cost: { total: 1 } });
  flushDevTaskUsage();
  assert.equal(pendingDevTaskUsage(), 0);
  assert.equal(written.length, 1);
});

test("a corrupt usage.json is read as zero usage with a warning and rewritten by the next addUsage", (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "pi-dev-tasks-usage-corrupt-")));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const task = confirmTask(repo);
  core.addUsage(repo, task.id, { calls: 2, role: "main" });
  const file = join(repo, "dev-tasks", task.id, "usage.json");
  writeFileSync(file, "{ not json");
  const loaded = core.show(repo, task.id);
  assert.equal(loaded.usage.calls, 0);
  assert.match(loaded.usageWarning, /usage\.json/);
  assert.equal(loaded.version, task.version);
  assert.ok(core.list(repo).tasks.some((item) => item.id === task.id && item.usageWarning));
  // A user action still works and never persists the warning.
  const paused = core.pauseTask(repo, task.id, loaded.version);
  assert.equal(JSON.parse(readFileSync(join(repo, "dev-tasks", task.id, "task.json"), "utf8")).usageWarning, undefined);
  writeFileSync(file, JSON.stringify({ calls: -1 }));
  assert.match(core.show(repo, task.id).usageWarning, /usage\.json/);
  const next = core.addUsage(repo, task.id, { calls: 1, cost: 0.5, role: "main" });
  assert.equal(next.usage.calls, 1);
  assert.equal(next.usageWarning, undefined);
  assert.equal(core.show(repo, task.id).usageWarning, undefined);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).calls, 1);
  assert.equal(readFileSync(`${file}.corrupt`, "utf8"), JSON.stringify({ calls: -1 }), "the unreadable record was kept beside the new one");
  assert.ok(paused.paused);
});

// ---- Final review I2: a job's turns are bounded by the remaining call budget ----

test("I2: a dispatched job gets at most the remaining calls as its turn limit", async (t) => {
  const h = await harness(t);
  const base = { taskId: h.task.id, specId: "alpha" };
  core.setBudget(h.repo, h.task.id, h.task.version, { maxCalls: 2, maxCost: null });
  await h.call("dev_task_spec_prepare", base);
  // Four tool-call turns scripted: only two may run.
  for (let index = 0; index < 4; index++) h.script.push(toolCall("bash", { command: "true" }));
  const step = await h.call("dev_task_spec_dispatch", { ...base, phase: "tests" });
  const done = await h.run.result(step.job.id, 30);
  assert.equal(done.status, "cancelled");
  assert.match(done.error ?? "", /2-turn limit/);
  assert.equal(core.show(h.repo, h.task.id).usage.calls, 2);
});

test("I2: unflushed usage counts before a dispatch; a used-up budget refuses it without spawning", async (t) => {
  const h = await harness(t);
  const base = { taskId: h.task.id, specId: "alpha" };
  core.setBudget(h.repo, h.task.id, h.task.version, { maxCalls: 3, maxCost: null });
  await h.call("dev_task_spec_prepare", base);
  for (let index = 0; index < 3; index++) recordMainUsage(core, { cwd: h.repo, sessionId: SESSION }, { cost: { total: 0 } });
  assert.equal(core.show(h.repo, h.task.id).usage.calls, 0, "still in the in-memory batch");
  const before = h.run.list().map((job) => job.id);
  await assert.rejects(h.call("dev_task_spec_dispatch", { ...base, phase: "tests" }), /409[\s\S]*预算|预算[\s\S]*用完/);
  assert.deepEqual(h.run.list().map((job) => job.id), before, "no job spawned");
  assert.deepEqual(core.show(h.repo, h.task.id).specs[0].jobs, []);
  assert.equal(core.show(h.repo, h.task.id).paused?.reason, "budget");
});

test("I2: budgetTurns shares the remaining calls between the running jobs and the new one", async () => {
  const { budgetTurns } = await jiti.import("./dev-tasks-pipeline-tools.ts");
  const running = (count) => [{ jobs: Array.from({ length: count }, (_, index) => ({ jobId: `j${index}`, status: "running" })) }];
  const task = (maxCalls, calls, jobs = 0) => ({ budget: { maxCalls, maxCost: null }, usage: { calls }, specs: running(jobs) });
  assert.equal(budgetTurns(task(null, 1000)), 200);
  assert.equal(budgetTurns(task(1000, 10)), 200);
  assert.equal(budgetTurns(task(300, 290)), 10);
  assert.equal(budgetTurns(task(300, 290, 1)), 5);
  assert.equal(budgetTurns(task(300, 299, 1)), 1, "at least one turn while calls remain");
  assert.equal(budgetTurns(task(300, 300)), 0);
  assert.equal(budgetTurns(task(300, 310)), 0);
  assert.equal(budgetTurns({ specs: [] }), 200, "older records without a budget");
});

test("budgetTurns is 0 once the cost limit is spent", async () => {
  const { budgetTurns } = await jiti.import("./dev-tasks-pipeline-tools.ts");
  const task = (cost) => ({ budget: { maxCalls: null, maxCost: 5 }, usage: { calls: 1, cost }, specs: [] });
  assert.equal(budgetTurns(task(4.9)), 200);
  assert.equal(budgetTurns(task(5)), 0);
});

test("over the folder cap, list keeps the newest tasks, not the first folders", (t) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "pi-dev-tasks-cap-")));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const task = confirmTask(repo);
  for (let index = 0; index < 205; index++) mkdirSync(join(repo, "dev-tasks", `0-old-${String(index).padStart(3, "0")}`));
  assert.ok(core.list(repo).tasks.some((item) => item.id === task.id));
});

test("a chat without an open task is not looked up again on every flush", () => {
  let lists = 0;
  const fake = { addUsage() {}, list() { lists++; return { tasks: [] }; } };
  for (let index = 0; index < 3; index++) { recordMainUsage(fake, { cwd: "/nolookup", sessionId: "quiet-chat" }, { cost: { total: 1 } }); flushDevTaskUsage(); }
  assert.equal(lists, 1);
});
