import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
const session = { engine: "pi", id: "parent-session" }; // id replaced by each harness with its chat id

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
  // The drafts these tests create belong to this chat, so the flow tools are active for it (gated per chat).
  session.id = manager.getSessionId();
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
const ROLE_PLAN = { schemaVersion: 1, size: "small", conflicts: [], docs: [], specs: [{ id: "alpha", title: "Alpha", position: "first", goal: "g", scope: "s", acceptance: ["works"], steps: ["do"],
  files: [{ path: "lib/alpha.ts", action: "create" }, { path: "lib/alpha.test.mjs", action: "test" }], interfaces: { consumes: [], produces: ["alpha()"] },
  constraints: [], reviewFocus: [], door: "two-way", doorReason: "internal", dependsOn: [],
  testCases: [{ id: "t1", acceptance: 0, given: "a", when: "b", then: "c", kind: "unit", file: "lib/alpha.test.mjs" }] }] };
function draftWithRoles(cwd, roles, { plan = true } = {}) {
  const draft = core.startDraft(cwd, { title: "Role Flow", mainSession: session });
  if (plan) writeFileSync(join(cwd, "dev-tasks", "drafts", draft.id, "plan.json"), JSON.stringify(ROLE_PLAN));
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

test("run_role refuses the reviewer until a valid plan exists, and a started role moves the draft's stage", async (t) => {
  const h = await harness(t);
  const draft = draftWithRoles(h.cwd, {}, { plan: false });
  h.scripts.parent.push(toolCall("dev_task_run_role", { draftId: draft.id, role: "reviewer", task: "Review" }), () => fauxAssistantMessage("ok"));
  await h.parent.prompt("Run the reviewer");
  const refused = lastToolResult(h.parent, "dev_task_run_role");
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /先写好方案/);
  assert.equal(core.loadDraft(h.cwd, draft.id).state, "aligning");

  const planned = draftWithRoles(h.cwd, {});
  h.scripts.parent.push(toolCall("dev_task_run_role", { draftId: planned.id, role: "reviewer", task: "Review" }), () => fauxAssistantMessage("ok"));
  h.scripts.child.push(() => fauxAssistantMessage("verdict"));
  await h.parent.prompt("Run the reviewer again");
  const started = lastToolResult(h.parent, "dev_task_run_role");
  assert.notEqual(started.isError, true);
  assert.equal(core.loadDraft(h.cwd, planned.id).state, "reviewing");
  await h.run.result(started.details.job.id, 5);
});

test("run_role warns when author and reviewer resolve to the same model", async (t) => {
  const h = await harness(t, ["read", "write"]); // an author needs a tool that can write the plan
  // Author null resolves to the main chat model and its current thinking level.
  const draft = draftWithRoles(h.cwd, { reviewer: { provider: PROVIDER, model: "main-model", thinkingLevel: h.parent.thinkingLevel } });
  h.scripts.parent.push(toolCall("dev_task_run_role", { draftId: draft.id, role: "author", task: "Write the plan" }), () => fauxAssistantMessage("ok"));
  await h.parent.prompt("Run the author");
  const result = lastToolResult(h.parent, "dev_task_run_role");
  assert.ok(result && !result.isError, JSON.stringify(result));
  assert.match(result.details.warning, /share a model/);
  assert.equal(result.details.job.name, "方案编写");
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
  assert.deepEqual(reviewer.details.job.tools, ["read", "grep", "find", "ls"], "always the read-only built-ins, even where the parent has find off");
  await h.run.result(reviewer.details.job.id, 5);

  h.scripts.parent.push(toolCall("dev_task_run_role", { draftId: draft.id, role: "author", task: "Write" }), () => fauxAssistantMessage("ok"));
  await h.parent.prompt("Run the author");
  const author = lastToolResult(h.parent, "dev_task_run_role");
  assert.ok(author && !author.isError, JSON.stringify(author));
  assert.deepEqual(author.details.job.tools, ["read", "bash", "edit", "write", "grep", "ls"]);
  await h.run.result(author.details.job.id, 5);
});

test("role runs allow more than 20 turns", async (t) => {
  const h = await harness(t, ["read", "write"]); // an author needs a tool that can write the plan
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
  assert.deepEqual(started.mainSession, { engine: "pi", id: "parent-session" });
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
  const notices = () => createRequire(import.meta.url)("../server/notifications.cjs").list().filter((entry) => entry.targetId === "parent-session" && entry.source === "dev-task");
  assert.deepEqual(notices().map((entry) => entry.event), ["approval"]);
  // Only the user confirms (here directly through the core, as the API would).
  const task = core.confirmDraft(cwd, draft.id, ready.draft.version, { doors: {}, approvedTestCases: {}, rulings: {} });
  const status = (await call("dev_task_status", { taskId: task.id })).details;
  assert.equal(status.task.id, task.id);
  const raised = (await call("dev_task_spec_door", { taskId: task.id, version: task.version, specId: "alpha", door: "one-way" })).details.task;
  assert.equal(raised.specs[0].door, "one-way");
  await assert.rejects(call("dev_task_spec_door", { taskId: task.id, version: raised.version, specId: "alpha", door: "two-way" }), /只有用户/);
  const updated = (await call("dev_task_spec_update", { taskId: task.id, version: raised.version, specId: "alpha", patch: { status: "in_progress" } })).details.task;
  assert.equal(updated.specs[0].status, "in_progress");
  assert.equal(notices().length, 1);
  // The last spec finishing moves the task to review: the user is told once.
  const finished = (await call("dev_task_spec_update", { taskId: task.id, version: updated.version, specId: "alpha", patch: { status: "completed", steps: updated.specs[0].steps.map((item) => ({ ...item, status: "completed" })), checklist: updated.specs[0].checklist.map((item) => ({ ...item, done: true })) } })).details.task;
  assert.equal(finished.status, "review");
  assert.deepEqual(notices().map((entry) => entry.event), ["completed", "approval"]);
});

test("dev_task_status returns the open revision draft and a revision hint as each spec's next step", async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-dev-tasks-revision-status-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const spec = (id) => ({ id, title: id, position: "p", goal: "g", scope: "s", acceptance: ["works"], steps: ["do"],
    files: [{ path: `lib/${id}.ts`, action: "create" }], interfaces: { consumes: [], produces: [] }, constraints: [], reviewFocus: [], door: "two-way", doorReason: "r", dependsOn: [],
    testCases: [{ id: "t1", acceptance: 0, given: "a", when: "b", then: "c", kind: "unit", file: `lib/${id}.test.mjs` }] });
  let draft = core.startDraft(cwd, { title: "Revised Flow", mainSession: session });
  draft = core.setDraftState(cwd, draft.id, draft.version, "planning");
  draft = core.setDraftState(cwd, draft.id, draft.version, "reviewing");
  writeFileSync(join(cwd, "dev-tasks", "drafts", draft.id, "plan.json"), JSON.stringify({ schemaVersion: 1, size: "full", specs: [spec("alpha"), spec("beta")], conflicts: [], docs: [],
    checks: { baseline: [], test: "true", postMerge: [] } }));
  draft = core.recordReview(cwd, draft.id, draft.version, { round: 1, verdicts: [], issues: [] });
  draft = core.planReady(cwd, draft.id, draft.version).draft;
  const task = core.confirmDraft(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: {}, rulings: {}, targetBranch: "main", targetPath: cwd });
  const registered = tools();
  const status = async () => (await registered.get("dev_task_status").execute("id", { taskId: task.id }, undefined, () => {}, { cwd })).details;
  assert.equal((await status()).revision, undefined);
  const revision = core.startRevision(cwd, task.id, task.version);
  const read = await status();
  assert.equal(read.revision.draft.id, revision.id);
  assert.equal(read.revision.draft.revisionOf, task.id);
  assert.ok("plan" in read.revision);
  for (const id of ["alpha", "beta"]) assert.match(read.next[id], new RegExp(`需求修订中.*${revision.id}`));
  // The agent cannot abandon the revision for the user.
  await assert.rejects(registered.get("dev_task_draft_state").execute("id", { draftId: revision.id, version: revision.version, state: "abandoned" }, undefined, () => {}, { cwd }), /用户/);
});

const chatId = (h) => h.parent.sessionManager.getSessionId();
const stateNotes = (h) => h.parent.messages.filter((message) => message.role === "custom" && message.customType === "dev-task-state");

test("each prompt of a chat with an open draft gets one hidden state note, resent only when the state changed", async (t) => {
  const h = await harness(t);
  const draft = core.startDraft(h.cwd, { title: "Note Flow", mainSession: { engine: "pi", id: chatId(h) } });
  await h.parent.prompt("first");
  await h.parent.prompt("second");
  assert.equal(stateNotes(h).length, 1, "an unchanged state is not repeated");
  assert.match(stateNotes(h)[0].content, /<dev-task-state>[\s\S]*对齐中[\s\S]*dev_task_guide \{topic: "align"\}/);
  assert.match(stateNotes(h)[0].content, new RegExp(draft.id));
  core.setDraftState(h.cwd, draft.id, core.loadDraft(h.cwd, draft.id).version, "planning");
  await h.parent.prompt("third");
  assert.equal(stateNotes(h).length, 2);
  assert.match(stateNotes(h)[1].content, /方案编写/);
});

test("a chat without drafts or tasks gets no note and no records are created", async (t) => {
  const h = await harness(t);
  await h.parent.prompt("hello");
  assert.equal(stateNotes(h).length, 0);
  assert.equal(existsSync(join(h.cwd, "dev-tasks")), false, "reading the state creates nothing");
  // Another chat's draft is not this chat's state.
  core.startDraft(h.cwd, { title: "Someone Else", mainSession: { engine: "pi", id: "another-chat" } });
  await h.parent.prompt("hello again");
  assert.equal(stateNotes(h).length, 0);
});

test("dev_task_status carries the same note, and dev_task_guide returns one topic", async (t) => {
  const h = await harness(t);
  core.startDraft(h.cwd, { title: "Status Flow", mainSession: { engine: "pi", id: chatId(h) } });
  h.scripts.parent.push(toolCall("dev_task_status", {}), toolCall("dev_task_guide", { topic: "closing" }), () => fauxAssistantMessage("ok"));
  await h.parent.prompt("status then guide");
  assert.match(lastToolResult(h.parent, "dev_task_status").details.stateNote, /<dev-task-state>/);
  const guide = lastToolResult(h.parent, "dev_task_guide");
  assert.ok(!guide.isError);
  assert.match(guide.content[0].text, /dev_task_final_review/);
  assert.ok(guide.content[0].text.length < 6000);
});

test("the plan author's task gets the plan.json contract appended by the server; the reviewer's does not", async (t) => {
  const h = await harness(t, ["read", "write"]); // an author needs a tool that can write the plan
  const draft = draftWithRoles(h.cwd, {});
  let authorSaw = "", reviewerSaw = "";
  h.scripts.parent.push(toolCall("dev_task_run_role", { draftId: draft.id, role: "author", task: "Write the plan" }), toolCall("dev_task_run_role", { draftId: draft.id, role: "reviewer", task: "Review the plan" }), () => fauxAssistantMessage("ok"));
  h.scripts.child.push((context) => { authorSaw = JSON.stringify(context.messages); return fauxAssistantMessage("author done"); }, (context) => { reviewerSaw = JSON.stringify(context.messages); return fauxAssistantMessage("reviewer done"); });
  await h.parent.prompt("run both");
  for (const result of h.parent.messages.filter((message) => message.role === "toolResult" && message.toolName === "dev_task_run_role")) { assert.ok(!result.isError, JSON.stringify(result)); await h.run.result(result.details.job.id, 5); }
  assert.match(authorSaw, /plan\.json contract/);
  assert.match(authorSaw, /testCases/);
  assert.doesNotMatch(reviewerSaw, /plan\.json contract/);
  // An author task too long to carry the contract is refused with the allowed size.
  h.scripts.parent.push(toolCall("dev_task_run_role", { draftId: draft.id, role: "author", task: "x".repeat(15000) }), () => fauxAssistantMessage("ok"));
  await h.parent.prompt("too long");
  const refused = lastToolResult(h.parent, "dev_task_run_role");
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /task 过长/);
});

const devToolNames = (h) => h.parent.getActiveToolNames().filter((name) => name.startsWith("dev_task_")).sort();
const ENTRY = ["dev_task_draft_start", "dev_task_guide", "dev_task_status"];

test("a chat without drafts or tasks only has the three entry tools; starting a draft adds the rest", async (t) => {
  const h = await harness(t);
  await h.parent.prompt("a plain question");
  assert.deepEqual(devToolNames(h), ENTRY);
  // The same turn can use the new tools right after dev_task_draft_start.
  h.scripts.parent.push(toolCall("dev_task_draft_start", { title: "Gated Flow" }), (context) => {
    const draft = JSON.parse(context.messages.filter((message) => message.role === "toolResult").at(-1).content[0].text).draft;
    return fauxAssistantMessage(fauxToolCall("dev_task_draft_state", { draftId: draft.id, version: draft.version, title: "Renamed In Same Turn" }), { stopReason: "toolUse" });
  }, () => fauxAssistantMessage("ok"));
  await h.parent.prompt("start a task");
  assert.ok(devToolNames(h).length > 15, devToolNames(h).join());
  const renamed = lastToolResult(h.parent, "dev_task_draft_state");
  assert.ok(renamed && !renamed.isError, JSON.stringify(renamed));
});

test("a restarted chat that owns an open draft gets the flow tools on its first prompt, and loses them when the draft ends", async (t) => {
  const h = await harness(t);
  const draft = core.startDraft(h.cwd, { title: "Existing", mainSession: { engine: "pi", id: chatId(h) } });
  await h.parent.prompt("continue");
  assert.ok(devToolNames(h).length > 15);
  core.abandonDraft(h.cwd, draft.id, core.loadDraft(h.cwd, draft.id).version);
  await h.parent.prompt("it is over");
  assert.deepEqual(devToolNames(h), ENTRY);
});

test("another chat's draft does not give this chat the flow tools", async (t) => {
  const h = await harness(t);
  core.startDraft(h.cwd, { title: "Elsewhere", mainSession: { engine: "pi", id: "another-chat" } });
  await h.parent.prompt("hello");
  assert.deepEqual(devToolNames(h), ENTRY);
});

test("with all tools off (preset none) the flow tools are not added back", async (t) => {
  const h = await harness(t);
  core.startDraft(h.cwd, { title: "Own", mainSession: { engine: "pi", id: chatId(h) } });
  h.parent.setActiveToolsByName([]);
  await h.parent.prompt("hello");
  assert.deepEqual(h.parent.getActiveToolNames(), []);
});

test("dev_task_draft_start tells the model when the folder cannot run the sub-agent pipeline", async (t) => {
  const h = await harness(t);
  h.scripts.parent.push(toolCall("dev_task_draft_start", { title: "No Git Here" }), () => fauxAssistantMessage("ok"));
  await h.parent.prompt("start a task");
  const started = lastToolResult(h.parent, "dev_task_draft_start");
  assert.ok(started && !started.isError, JSON.stringify(started));
  assert.equal(started.details.implementation.mode, "main", "the temporary project folder is not a Git repository");
  assert.match(started.details.notice, /main agent works in the main workspace[\s\S]*without subagents[\s\S]*告诉用户/);
});

// A task without a pipeline (no Git target) owned by this chat, with its first spec in progress.
function ownedTaskWithoutTarget(h) {
  let draft = core.startDraft(h.cwd, { title: "Nudge Flow", mainSession: { engine: "pi", id: chatId(h) } });
  draft = core.setDraftState(h.cwd, draft.id, draft.version, "planning");
  writeFileSync(join(h.cwd, "dev-tasks", "drafts", draft.id, "plan.json"), JSON.stringify(ROLE_PLAN));
  draft = core.setDraftState(h.cwd, draft.id, draft.version, "reviewing");
  draft = core.recordReview(h.cwd, draft.id, draft.version, { round: 1, verdicts: [], issues: [] });
  draft = core.planReady(h.cwd, draft.id, draft.version).draft;
  const task = core.confirmDraft(h.cwd, draft.id, draft.version, { doors: {}, approvedTestCases: {}, rulings: {} });
  return core.updateSpec(h.cwd, task.id, task.version, "alpha", { status: "in_progress" }, "agent");
}
const reads = (n) => Array.from({ length: n }, () => toolCall("read", { path: "notes.txt" }));
const readResults = (h) => h.parent.messages.filter((message) => message.role === "toolResult" && message.toolName === "read");

test("a long stretch of work without a progress record gets a reminder on a tool result; recording resets it", async (t) => {
  const { NUDGE_AFTER_CALLS } = await jiti.import("./dev-tasks-progress-nudge.ts");
  const h = await harness(t);
  globalThis.__devTaskProgressNudge?.clear();
  const task = ownedTaskWithoutTarget(h);
  h.scripts.parent.push(...reads(NUDGE_AFTER_CALLS + 1), () => fauxAssistantMessage("done"));
  await h.parent.prompt("work");
  const results = readResults(h);
  const reminded = results.map((result) => result.content.some((part) => part.text?.includes("任务进度提醒")));
  assert.equal(reminded.indexOf(true), NUDGE_AFTER_CALLS - 1, "the reminder arrives with the call that reaches the limit");
  assert.equal(reminded.filter(Boolean).length, 1, "and only once per stretch");
  assert.match(results[NUDGE_AFTER_CALLS - 1].content.at(-1).text, /alpha/);
  // A progress record restarts the count.
  const current = core.show(h.cwd, task.id);
  h.scripts.parent.push(...reads(NUDGE_AFTER_CALLS - 3), toolCall("dev_task_spec_update", { taskId: task.id, version: current.version, specId: "alpha", patch: { status: "in_progress" } }), ...reads(NUDGE_AFTER_CALLS - 1), () => fauxAssistantMessage("done"));
  const before = readResults(h).length;
  await h.parent.prompt("more work");
  assert.equal(readResults(h).slice(before).some((result) => result.content.some((part) => part.text?.includes("任务进度提醒"))), false);
});

test("no reminder for a chat without an open task, or a task that has a pipeline", async (t) => {
  const { NUDGE_AFTER_CALLS } = await jiti.import("./dev-tasks-progress-nudge.ts");
  const h = await harness(t);
  globalThis.__devTaskProgressNudge?.clear();
  h.scripts.parent.push(...reads(NUDGE_AFTER_CALLS + 2), () => fauxAssistantMessage("done"));
  await h.parent.prompt("plain work");
  assert.equal(readResults(h).some((result) => result.content.some((part) => part.text?.includes("任务进度提醒"))), false);
});

test("a plan reviewer is never blind: it gets the read-only tools even when the parent has none of them", async (t) => {
  const h = await harness(t, ["bash", "write"]);
  const draft = draftWithRoles(h.cwd, {});
  h.scripts.parent.push(toolCall("dev_task_run_role", { draftId: draft.id, role: "reviewer", task: "Review" }), toolCall("dev_task_run_role", { draftId: draft.id, role: "author", task: "Write" }), () => fauxAssistantMessage("ok"));
  await h.parent.prompt("Run both");
  const results = h.parent.messages.filter((message) => message.role === "toolResult" && message.toolName === "dev_task_run_role");
  for (const result of results) assert.ok(!result.isError, JSON.stringify(result));
  assert.deepEqual(results[0].details.job.tools, ["read", "grep", "find", "ls"]);
  assert.deepEqual(results[1].details.job.tools, ["bash", "write"], "the author keeps the parent's own tools");
  for (const result of results) await h.run.result(result.details.job.id, 5);
});

test("a tool an extension replaced still counts as the parent's (an editing extension must not blind or cripple the children)", async () => {
  const { createPiSubagentRuntime } = await jiti.import("./pi-subagent-extension.ts");
  const tool = (name, source) => ({ name, sourceInfo: { source } });
  const host = { getActiveToolNames: () => ["read", "bash", "grep", "edit"], getAllTools: () => [tool("read", "extension"), tool("bash", "builtin"), tool("grep", "extension"), tool("edit", "extension")] };
  const run = createPiSubagentRuntime("s", () => host, async () => {});
  assert.deepEqual(run.enabledTools(), ["read", "bash", "grep", "edit"], "a tool the parent has enabled counts by name, whoever provides it");
  await run.dispose();
});

test("a plan author is not started when the parent has no tool that can write the plan", async (t) => {
  const h = await harness(t, ["read", "grep"]);
  const draft = draftWithRoles(h.cwd, {});
  h.scripts.parent.push(toolCall("dev_task_run_role", { draftId: draft.id, role: "author", task: "Write" }), toolCall("dev_task_run_role", { draftId: draft.id, role: "reviewer", task: "Review" }), () => fauxAssistantMessage("ok"));
  await h.parent.prompt("author then reviewer");
  const [author, reviewer] = h.parent.messages.filter((message) => message.role === "toolResult" && message.toolName === "dev_task_run_role");
  assert.equal(author.isError, true);
  assert.match(author.content[0].text, /方案作者需要能修改文件的工具[\s\S]*write、edit 或 bash[\s\S]*read、grep/);
  assert.ok(!reviewer.isError, "a reviewer needs no writing tool");
  await h.run.result(reviewer.details.job.id, 5);
});

// ---- hands-off (无人介入) ----
function readyDraft(h, { handsOff = true, disputed = false, severity = "important" } = {}) {
  let draft = core.startDraft(h.cwd, { title: "Hands Off Flow", mainSession: { engine: "pi", id: chatId(h) } });
  if (handsOff) draft = core.setDraftAutonomy(h.cwd, draft.id, draft.version, "hands-off");
  draft = core.setDraftState(h.cwd, draft.id, draft.version, "planning");
  const oneWay = { ...ROLE_PLAN, specs: [{ ...ROLE_PLAN.specs[0], door: "one-way", doorReason: "changes a public format" }] };
  writeFileSync(join(h.cwd, "dev-tasks", "drafts", draft.id, "plan.json"), JSON.stringify(oneWay));
  draft = core.setDraftState(h.cwd, draft.id, draft.version, "reviewing");
  const issues = disputed ? [{ id: "r1-gap", severity, target: "plan", specId: "alpha", text: "迁移失败时没有回退方案" }] : [];
  return core.recordReview(h.cwd, draft.id, draft.version, { round: 1, verdicts: [], issues });
}

test("hands-off: dev_task_plan_ready confirms the plan from the recommended answers and tells the agent to carry on", async (t) => {
  const h = await harness(t);
  const draft = readyDraft(h, { disputed: true });
  h.scripts.parent.push(toolCall("dev_task_plan_ready", { draftId: draft.id, version: draft.version }), () => fauxAssistantMessage("ok"));
  await h.parent.prompt("hand it in");
  const result = lastToolResult(h.parent, "dev_task_plan_ready");
  assert.ok(result && !result.isError, JSON.stringify(result));
  assert.match(result.details.autoConfirmed.message, /无人介入[\s\S]*直接开始实施/);
  const task = core.show(h.cwd, result.details.autoConfirmed.taskId);
  assert.equal(task.autonomy, "hands-off");
  assert.equal(core.loadDraft(h.cwd, draft.id).state, "confirmed");
  const ruling = task.decisions.find((item) => item.kind === "ruling");
  assert.match(ruling.detail, /Apply the review feedback during implementation — 迁移失败时没有回退方案/, "the recommended ruling was recorded");
  assert.ok(task.decisions.some((item) => item.kind === "tests"), "the one-way spec's approval was recorded");
});

test("without the switch the same plan waits for the user", async (t) => {
  const h = await harness(t);
  const draft = readyDraft(h, { handsOff: false });
  h.scripts.parent.push(toolCall("dev_task_plan_ready", { draftId: draft.id, version: draft.version }), () => fauxAssistantMessage("ok"));
  await h.parent.prompt("hand it in");
  const result = lastToolResult(h.parent, "dev_task_plan_ready");
  assert.equal(result.details.autoConfirmed, undefined);
  assert.equal(core.loadDraft(h.cwd, draft.id).state, "awaiting_confirmation");
});

test("hands-off: when the confirmation cannot be made (detached HEAD) the plan waits for the user, with the reason", async (t) => {
  const h = await harness(t);
  const git = (...args) => execFileSync("git", ["-C", h.cwd, "-c", "user.email=a@b.c", "-c", "user.name=T", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-q", "-m", "init"); git("checkout", "-q", "--detach");
  const draft = readyDraft(h);
  h.scripts.parent.push(toolCall("dev_task_plan_ready", { draftId: draft.id, version: draft.version }), () => fauxAssistantMessage("ok"));
  await h.parent.prompt("hand it in");
  const result = lastToolResult(h.parent, "dev_task_plan_ready");
  assert.equal(result.details.autoConfirmed, undefined);
  assert.match(result.details.autoConfirmFailed, /Detached HEAD/);
  assert.equal(core.loadDraft(h.cwd, draft.id).state, "awaiting_confirmation");
});

test("hands-off: an unresolved critical plan-review issue is left to the user", async (t) => {
  const h = await harness(t);
  const draft = readyDraft(h, { disputed: true, severity: "critical" });
  h.scripts.parent.push(toolCall("dev_task_plan_ready", { draftId: draft.id, version: draft.version }), () => fauxAssistantMessage("ok"));
  await h.parent.prompt("hand it in");
  const result = lastToolResult(h.parent, "dev_task_plan_ready");
  assert.equal(result.details.autoConfirmed, undefined);
  assert.match(result.details.autoConfirmFailed, /严重问题/);
  assert.equal(core.loadDraft(h.cwd, draft.id).state, "awaiting_confirmation");
});

test("dev_task_finish completes a hands-off task once it is done; otherwise it refuses and the user completes", async (t) => {
  const h = await harness(t);
  const draft = readyDraft(h, { handsOff: false });
  const ready = core.planReady(h.cwd, draft.id, draft.version).draft;
  const manual = core.confirmDraft(h.cwd, ready.id, ready.version, { doors: {}, approvedTestCases: { alpha: true }, rulings: {} });
  const finishAll = (task) => core.updateSpec(h.cwd, task.id, task.version, "alpha", { status: "completed", steps: task.specs[0].steps.map((step) => ({ ...step, status: "completed" })), checklist: task.specs[0].checklist.map((check) => ({ ...check, done: true })) }, "agent");
  const done = finishAll(manual);
  assert.equal(done.status, "review");
  h.scripts.parent.push(toolCall("dev_task_finish", { taskId: manual.id }), () => fauxAssistantMessage("ok"));
  await h.parent.prompt("finish it");
  const refused = lastToolResult(h.parent, "dev_task_finish");
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /没有设为无人介入/);
  assert.equal(core.show(h.cwd, manual.id).status, "review");
  // Now the user flips the switch: the agent may finish.
  core.setTaskAutonomy(h.cwd, manual.id, core.show(h.cwd, manual.id).version, "hands-off");
  // ...but only the chat that owns the task.
  const file = join(h.cwd, "dev-tasks", manual.id, "task.json");
  const original = readFileSync(file, "utf8");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(original), mainSession: { engine: "pi", id: "someone-else" } }));
  h.scripts.parent.push(toolCall("dev_task_finish", { taskId: manual.id }), () => fauxAssistantMessage("ok"));
  await h.parent.prompt("finish it from the wrong chat");
  assert.match(lastToolResult(h.parent, "dev_task_finish")?.content[0].text ?? "", /另一个对话|not found/);
  assert.notEqual(core.show(h.cwd, manual.id).status, "completed");
  writeFileSync(file, original);
  h.scripts.parent.push(toolCall("dev_task_finish", { taskId: manual.id }), () => fauxAssistantMessage("ok"));
  await h.parent.prompt("finish it now");
  const finished = lastToolResult(h.parent, "dev_task_finish");
  assert.ok(!finished.isError, JSON.stringify(finished));
  const task = core.show(h.cwd, manual.id);
  assert.equal(task.status, "completed");
  assert.match(task.decisions.at(-1).detail, /无人介入：按你的预授权自动确认任务完成/);
});

test("a main chat that owns a pipeline task is reminded to coordinate after a run of hands-on calls; a pipeline step resets the run", async (t) => {
  const { COORDINATOR_AFTER_CALLS } = await jiti.import("./dev-tasks-progress-nudge.ts");
  const h = await harness(t);
  globalThis.__devTaskCoordinatorRuns?.clear();
  let draft = core.startDraft(h.cwd, { title: "Pipeline Flow", mainSession: { engine: "pi", id: chatId(h) } });
  draft = core.setDraftState(h.cwd, draft.id, draft.version, "planning");
  writeFileSync(join(h.cwd, "dev-tasks", "drafts", draft.id, "plan.json"), JSON.stringify(ROLE_PLAN));
  draft = core.setDraftState(h.cwd, draft.id, draft.version, "reviewing");
  draft = core.recordReview(h.cwd, draft.id, draft.version, { round: 1, verdicts: [], issues: [] });
  draft = core.planReady(h.cwd, draft.id, draft.version).draft;
  const task = core.confirmDraft(h.cwd, draft.id, draft.version, { doors: {}, approvedTestCases: {}, rulings: {}, targetBranch: "main", targetPath: h.cwd });
  assert.equal(task.targetBranch, "main");
  h.scripts.parent.push(...reads(COORDINATOR_AFTER_CALLS), () => fauxAssistantMessage("done"));
  await h.parent.prompt("do things by hand");
  const reminded = readResults(h).map((result) => result.content.some((part) => part.text?.includes("流水线提醒")));
  assert.equal(reminded.indexOf(true), COORDINATOR_AFTER_CALLS - 1, "on the call that completes the run");
  assert.match(readResults(h).at(-1).content.at(-1).text, new RegExp(task.id));
  // A pipeline step in between restarts the run.
  const before = readResults(h).length;
  h.scripts.parent.push(...reads(COORDINATOR_AFTER_CALLS - 2), toolCall("dev_task_status", { taskId: task.id }), ...reads(COORDINATOR_AFTER_CALLS - 2), () => fauxAssistantMessage("done"));
  await h.parent.prompt("coordinate in between");
  assert.equal(readResults(h).slice(before).some((result) => result.content.some((part) => part.text?.includes("流水线提醒"))), false);
});
