import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { createJiti } from "jiti";
import { ModelRuntime, SessionManager, SettingsManager, createAgentSessionServices, createAgentSessionFromServices } from "@earendil-works/pi-coding-agent";
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";

const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const { PiSubagentRuntime } = await jiti.import("./pi-subagent-runtime.ts");
const { createPiSubagentChild, createPiSubagentExtension } = await jiti.import("./pi-subagent-extension.ts");
const { createDevTasksExtension } = await jiti.import("./dev-tasks-extension.ts");
const core = createRequire(import.meta.url)("../server/dev-tasks/index.cjs");

const PROVIDER = "dev-tasks-fixture";
const session = { engine: "pi", id: "parent-session" };

// Real SDK parent + children on a faux provider: no network, temporary agent home and project.
async function harness(t, allowedTools = ["read"]) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-dev-tasks-ext-"))), agentDir = join(dir, "agent"), cwd = join(dir, "project");
  mkdirSync(agentDir); mkdirSync(cwd);
  writeFileSync(join(cwd, "notes.txt"), "fixture");
  const previous = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; rmSync(dir, { recursive: true, force: true }); });
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ provider: PROVIDER, models: [{ id: "main-model", contextWindow: 100000, maxTokens: 4096 }, { id: "review-model", contextWindow: 100000, maxTokens: 4096 }] });
  modelRuntime.registerNativeProvider(faux.provider);
  let parent;
  const manager = SessionManager.create(cwd, join(dir, "sessions"));
  const run = new PiSubagentRuntime(manager.getSessionId(), { allowedTools: () => allowedTools, createChild: (options) => createPiSubagentChild(options, parent) });
  const services = await createAgentSessionServices({ cwd, agentDir, modelRuntime,
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
    resourceLoaderOptions: { noExtensions: true, noSkills: true, extensionFactories: [createPiSubagentExtension(run, () => {}), createDevTasksExtension(run, () => manager.getSessionId())] },
  });
  ({ session: parent } = await createAgentSessionFromServices({ services, sessionManager: manager, model: faux.getModel("main-model") }));
  t.after(async () => { await run.dispose(); parent.dispose(); });
  await parent.bindExtensions({ mode: "rpc" });
  // Route each faux request to the parent or child script by the child's system prompt.
  const scripts = { parent: [], child: [], childModels: [] };
  const router = (context, _options, _state, model) => {
    const child = JSON.stringify(context.messages).includes("sub-agent. Complete the self-contained assigned task");
    if (child) scripts.childModels.push(model.id);
    const next = scripts[child ? "child" : "parent"].shift();
    return next ? next(context) : fauxAssistantMessage("done");
  };
  faux.setResponses(Array.from({ length: 200 }, () => router));
  return { cwd, parent, run, faux, scripts };
}
const toolCall = (name, args) => () => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
const lastToolResult = (parent, name) => parent.messages.filter((message) => message.role === "toolResult" && message.toolName === name).at(-1);
function draftWithRoles(cwd, roles) {
  const draft = core.startDraft(cwd, { title: "Role Flow", mainSession: session });
  return core.setDraftRoles(cwd, draft.id, draft.version, roles);
}

test("run_role spawns the reviewer with the configured model and thinking", async (t) => {
  const h = await harness(t);
  const draft = draftWithRoles(h.cwd, { reviewer: { provider: PROVIDER, model: "review-model", thinkingLevel: "low" } });
  h.scripts.parent.push(toolCall("dev_task_run_role", { draftId: draft.id, role: "reviewer", task: "Review the plan" }), () => fauxAssistantMessage("Parent continues"));
  h.scripts.child.push(() => fauxAssistantMessage("Reviewer verdict"));
  await h.parent.prompt("Run the reviewer");
  const result = lastToolResult(h.parent, "dev_task_run_role");
  assert.ok(result && !result.isError, JSON.stringify(result));
  assert.equal(result.details.warning, null);
  assert.equal(result.details.job.model, "review-model");
  assert.equal(result.details.job.provider, PROVIDER);
  assert.equal(result.details.job.name, "方案评审");
  const done = await h.run.result(result.details.job.id, 5);
  assert.equal(done.status, "completed");
  assert.equal(done.model, "review-model");
  assert.deepEqual(h.scripts.childModels, ["review-model"]);
});

test("run_role warns when author and reviewer resolve to the same model", async (t) => {
  const h = await harness(t);
  // Author null resolves to the main chat model and its current thinking level.
  const draft = draftWithRoles(h.cwd, { reviewer: { provider: PROVIDER, model: "main-model", thinkingLevel: h.parent.thinkingLevel } });
  h.scripts.parent.push(toolCall("dev_task_run_role", { draftId: draft.id, role: "author", task: "Write the plan" }), () => fauxAssistantMessage("ok"));
  await h.parent.prompt("Run the author");
  const result = lastToolResult(h.parent, "dev_task_run_role");
  assert.ok(result && !result.isError, JSON.stringify(result));
  assert.match(result.details.warning, /相同模型/);
  assert.equal(result.details.job.name, "方案作者");
  assert.equal(result.details.job.model, "main-model");
  await h.run.result(result.details.job.id, 5);

  const missing = draftWithRoles(h.cwd, { reviewer: { provider: PROVIDER, model: "no-such-model", thinkingLevel: "low" } });
  h.scripts.parent.push(toolCall("dev_task_run_role", { draftId: missing.id, role: "reviewer", task: "Review" }), () => fauxAssistantMessage("ok"));
  await h.parent.prompt("Run the reviewer");
  const failed = lastToolResult(h.parent, "dev_task_run_role");
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /reviewer/);
  assert.match(failed.content[0].text, /no-such-model/);
});

test("the reviewer role runs with read-only tools; the author keeps the parent's tools", async (t) => {
  const h = await harness(t, ["read", "bash", "edit", "write", "grep", "ls"]);
  const draft = draftWithRoles(h.cwd, {});
  h.scripts.parent.push(toolCall("dev_task_run_role", { draftId: draft.id, role: "reviewer", task: "Review" }), () => fauxAssistantMessage("ok"));
  await h.parent.prompt("Run the reviewer");
  const reviewer = lastToolResult(h.parent, "dev_task_run_role");
  assert.ok(reviewer && !reviewer.isError, JSON.stringify(reviewer));
  assert.deepEqual(reviewer.details.job.tools, ["read", "grep", "ls"]);
  await h.run.result(reviewer.details.job.id, 5);

  h.scripts.parent.push(toolCall("dev_task_run_role", { draftId: draft.id, role: "author", task: "Write" }), () => fauxAssistantMessage("ok"));
  await h.parent.prompt("Run the author");
  const author = lastToolResult(h.parent, "dev_task_run_role");
  assert.ok(author && !author.isError, JSON.stringify(author));
  assert.deepEqual(author.details.job.tools, ["read", "bash", "edit", "write", "grep", "ls"]);
  await h.run.result(author.details.job.id, 5);
});

test("role runs allow more than 20 turns", async (t) => {
  const h = await harness(t);
  const script = () => [...Array.from({ length: 25 }, (_, i) => () => fauxAssistantMessage(fauxToolCall("read", { path: "notes.txt" }, { id: `read-${i}-${Math.random()}` }), { stopReason: "toolUse" })), () => fauxAssistantMessage("Finished after 25 reads")];
  const draft = draftWithRoles(h.cwd, {});
  h.scripts.parent.push(toolCall("dev_task_run_role", { draftId: draft.id, role: "author", task: "Read a lot" }), () => fauxAssistantMessage("ok"));
  h.scripts.child.push(...script());
  await h.parent.prompt("Run the author");
  const role = lastToolResult(h.parent, "dev_task_run_role");
  assert.ok(role && !role.isError, JSON.stringify(role));
  const roleDone = await h.run.result(role.details.job.id, 30);
  assert.equal(roleDone.status, "completed", roleDone.error);
  assert.equal(roleDone.turns, 26);

  h.scripts.child.length = 0; h.scripts.child.push(...script());
  h.scripts.parent.push(toolCall("tianforge_subagent_spawn", { task: "Read a lot" }), () => fauxAssistantMessage("ok"));
  await h.parent.prompt("Spawn an ordinary sub-agent");
  const plain = lastToolResult(h.parent, "tianforge_subagent_spawn");
  const plainDone = await h.run.result(plain.details.agent.id, 30);
  assert.equal(plainDone.status, "cancelled");
  assert.equal(plainDone.turns, 20);
  assert.match(plainDone.error, /20-turn limit/);
});

// Collect tools through the factory alone; core calls use only the temporary cwd.
function tools() {
  const registered = new Map();
  const run = new PiSubagentRuntime(`dev-tasks-${Math.random()}`, { allowedTools: () => [], createChild: () => { throw new Error("must not run"); } });
  createDevTasksExtension(run, () => "parent-session").factory({ on() {}, registerTool: (tool) => registered.set(tool.name, tool) });
  return registered;
}

test("no tool can confirm a draft", () => {
  const registered = tools();
  assert.ok(registered.size >= 8);
  for (const [name, tool] of registered) {
    assert.ok(!/confirm|create|complete/i.test(name), name);
    assert.equal(tool.parameters.additionalProperties, false, name);
  }
  const guidelines = [...registered.values()].flatMap((tool) => tool.promptGuidelines ?? []);
  assert.ok(guidelines.includes("确认只能由用户在卡片中完成；不要声称任务已确认。"));
  assert.deepEqual(registered.get("dev_task_draft_state").parameters.properties.state.enum, ["planning", "reviewing", "abandoned"]);
});

test("dev_task_status without ids reads the drafts once", async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-dev-tasks-status-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  core.startDraft(cwd, { title: "Listed", mainSession: session });
  const original = core.listDrafts;
  let calls = 0;
  core.listDrafts = (...args) => { calls++; return original(...args); };
  t.after(() => { core.listDrafts = original; });
  const status = (await tools().get("dev_task_status").execute("id", {}, undefined, () => {}, { cwd })).details;
  assert.equal(calls, 0);
  assert.deepEqual(status.drafts.map((item) => item.title), ["Listed"]);
  assert.ok(Array.isArray(status.tasks));
});

test("spec_door refuses downgrade", async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-dev-tasks-door-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const registered = tools(), ctx = { cwd };
  const call = (name, input) => registered.get(name).execute("id", input, undefined, () => {}, ctx);
  const started = (await call("dev_task_draft_start", { title: "Door Flow" })).details.draft;
  assert.deepEqual(started.mainSession, session);
  let draft = (await call("dev_task_draft_state", { draftId: started.id, version: started.version, state: "planning" })).details.draft;
  await assert.rejects(call("dev_task_draft_state", { draftId: draft.id, version: draft.version, state: "awaiting_confirmation" }), /Cannot move/);
  draft = (await call("dev_task_draft_state", { draftId: draft.id, version: draft.version, state: "reviewing" })).details.draft;
  const spec = { id: "alpha", title: "Alpha", position: "first", goal: "g", scope: "s", acceptance: ["works"], steps: ["do"],
    files: [{ path: "lib/alpha.ts", action: "create" }, { path: "lib/alpha.test.mjs", action: "test" }], interfaces: { consumes: [], produces: ["alpha()"] },
    constraints: [], reviewFocus: [], door: "two-way", doorReason: "internal", dependsOn: [],
    testCases: [{ id: "t1", acceptance: 0, given: "a", when: "b", then: "c", kind: "unit", file: "lib/alpha.test.mjs" }] };
  writeFileSync(join(cwd, "dev-tasks", "drafts", draft.id, "plan.json"), JSON.stringify({ schemaVersion: 1, size: "small", specs: [spec], conflicts: [], docs: [{ path: "AGENTS.md", change: "x" }] }));
  draft = (await call("dev_task_plan_review_record", { draftId: draft.id, version: draft.version, round: 1, verdicts: [], issues: [] })).details.draft;
  const ready = (await call("dev_task_plan_ready", { draftId: draft.id, version: draft.version })).details;
  assert.deepEqual(ready.errors, []);
  assert.equal(ready.draft.state, "awaiting_confirmation");
  // Only the user confirms (here directly through the core, as the API would).
  const task = core.confirmDraft(cwd, draft.id, ready.draft.version, { doors: {}, approvedTestCases: {}, rulings: {} });
  const status = (await call("dev_task_status", { taskId: task.id })).details;
  assert.equal(status.task.id, task.id);
  const raised = (await call("dev_task_spec_door", { taskId: task.id, version: task.version, specId: "alpha", door: "one-way" })).details.task;
  assert.equal(raised.specs[0].door, "one-way");
  await assert.rejects(call("dev_task_spec_door", { taskId: task.id, version: raised.version, specId: "alpha", door: "two-way" }), /只有用户/);
  const updated = (await call("dev_task_spec_update", { taskId: task.id, version: raised.version, specId: "alpha", patch: { status: "in_progress" } })).details.task;
  assert.equal(updated.specs[0].status, "in_progress");
});
