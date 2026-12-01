import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";
import { ModelRuntime, SessionManager, SettingsManager, createAgentSessionServices, createAgentSessionFromServices } from "@earendil-works/pi-coding-agent";
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";

const jiti = createJiti(import.meta.url);
const { PiSubagentRuntime } = await jiti.import("./pi-subagent-runtime.ts");
const { readPiSubagents } = await jiti.import("./pi-subagent-store.ts");
const { createPiSubagentChild, createPiSubagentExtension } = await jiti.import("./pi-subagent-extension.ts");
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const pause = () => new Promise((resolve) => setTimeout(resolve, 0));
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const model = { provider: "test", id: "child", name: "Child", api: "test", contextWindow: 10000, maxTokens: 1000 };
const context = { cwd: "/tmp", model, thinkingLevel: "high", modelRegistry: { find: (provider, id) => provider === "test" && id === "child" ? model : undefined } };

function childFixture() {
  const pending = deferred(); let listener;
  return { child: { model, thinkingLevel: "medium", subscribe(fn) { listener = fn; return () => { listener = null; }; }, prompt: () => pending.promise,
    getLastAssistantText: () => "CHILD RESULT", abort: async () => { pending.resolve(); }, dispose() {}, extensionRunner: { emit: async () => {} } },
    finish: () => pending.resolve(), emit: (event) => listener?.(event) };
}
function runtime(t, createChild) {
  const id = `test-parent-${Math.random()}`;
  const value = new PiSubagentRuntime(id, { allowedTools: () => ["read", "write"], createChild });
  t.after(() => value.dispose()); return value;
}

test("spawn reports SDK-resolved model/thinking, keeps independent ownership, and saves only bounded results", async (t) => {
  const f = childFixture(), run = runtime(t, async () => f.child);
  const notifications = []; run.attach(() => {}, (job) => notifications.push(job));
  const job = await run.spawn({ task: "SELF CONTAINED TASK", thinkingLevel: "max" }, context);
  assert.equal(job.thinkingLevel, "medium"); assert.equal(job.thinkingSource, "reported");
  assert.equal(job.model, "child"); assert.equal(job.modelSource, "reported");
  assert.equal(run.hasActive(), true); assert.equal(JSON.stringify(run.list()).includes("SELF CONTAINED"), false);
  f.emit({ type: "message_end", message: { role: "assistant", model: "child", responseModel: "resolved-response", provider: "actual-provider", stopReason: "stop" } });
  f.emit({ type: "turn_end", message: { role: "assistant", content: [] } });
  f.child.getLastAssistantText = () => "x".repeat(100000);
  f.finish(); const result = await run.result(job.id, 1);
  assert.equal(result.status, "completed"); assert.equal(result.model, "resolved-response");
  assert.equal(result.provider, "actual-provider"); assert.equal(result.result.length, 32768); assert.equal(result.truncated, true);
  assert.equal(run.hasActive(), false); assert.equal(notifications.length, 1);
  assert.equal(readPiSubagents(run.sessionId)[0].result.length, 32768);
});

test("exact model selection, child tool bounds and session/global concurrency caps", async (t) => {
  const one = runtime(t, async () => childFixture().child), two = runtime(t, async () => childFixture().child), three = runtime(t, async () => childFixture().child);
  await assert.rejects(one.spawn({ task: "work", provider: "unknown" }, context), /Model not found/);
  await assert.rejects(one.spawn({ task: "work", tools: ["bash"] }, context), /enabled built-in/);
  await assert.rejects(one.spawn({ task: "work", timeoutSeconds: 0 }, context), /between 1/);
  await one.spawn({ task: "a" }, context); await one.spawn({ task: "b" }, context);
  await assert.rejects(one.spawn({ task: "c" }, context), /limit reached/);
  await two.spawn({ task: "d" }, context); await two.spawn({ task: "e" }, context);
  await assert.rejects(three.spawn({ task: "f" }, context), /limit reached/);
  await one.dispose();
  assert.equal((await three.spawn({ task: "now available" }, context)).status, "running");
});

test("cancelling a wait does not cancel the child; explicit stop releases all work and SDK ownership", async (t) => {
  const f = childFixture(), run = runtime(t, async () => f.child), abort = new AbortController();
  let disposed = false; f.child.dispose = () => { disposed = true; };
  const job = await run.spawn({ task: "background" }, context);
  const waiting = run.result(job.id, 30, abort.signal); abort.abort(new Error("Wait cancelled"));
  await assert.rejects(waiting, /Wait cancelled/); assert.equal(run.hasActive(), true);
  assert.equal((await run.cancel(job.id)).status, "cancelled"); assert.equal(disposed, true); assert.equal(run.hasActive(), false);
});

test("non-cooperative abort cleanup is bounded and still detaches the child and releases its slot", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = childFixture(), run = runtime(t, async () => f.child);
  let disposed = false; f.child.abort = () => new Promise(() => {}); f.child.dispose = () => { disposed = true; };
  const job = await run.spawn({ task: "stuck cleanup" }, context);
  const stopping = run.cancel(job.id);
  for (let i = 0; i < 15; i++) await Promise.resolve();
  t.mock.timers.tick(4000);
  assert.equal((await stopping).status, "cancelled"); assert.equal(disposed, true); assert.equal(run.hasActive(), false);
});

test("a completed answer stays completed when a late cancel arrives during cleanup", async (t) => {
  const f = childFixture(), cleanup = deferred(), run = runtime(t, async () => f.child);
  f.child.abort = () => cleanup.promise;
  const job = await run.spawn({ task: "completed" }, context);
  f.finish(); for (let i = 0; i < 15; i++) await Promise.resolve();
  assert.equal(run.get(job.id).status, "completed");
  const late = run.cancel(job.id); cleanup.resolve();
  assert.equal((await late).status, "completed");
});

test("deadlines include creation; late sessions are disposed and cannot revive a stopped task", async (t) => {
  const created = deferred(), f = childFixture(), run = runtime(t, () => created.promise);
  let disposed = 0; f.child.dispose = () => disposed++;
  const launch = run.spawn({ task: "slow create", timeoutSeconds: 1 }, context);
  await pause(); const job = run.list()[0];
  await run.result(job.id, 2); assert.equal((await launch).status, "timed_out");
  assert.equal(run.hasActive(), false);
  created.resolve(f.child); await pause(); await pause(); assert.equal(disposed, 1);
  assert.equal(run.get(job.id).status, "timed_out");
});

test("provider errors, native recovery and lifecycle disposal preserve terminal states", async (t) => {
  const f = childFixture(), run = runtime(t, async () => f.child);
  const job = await run.spawn({ task: "error" }, context);
  f.emit({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "Provider rejected request" } });
  f.finish(); assert.equal((await run.result(job.id, 1)).status, "failed");
  const second = childFixture(), run2 = runtime(t, async () => second.child), job2 = await run2.spawn({ task: "retry" }, context);
  second.emit({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "Transient failure" } });
  second.emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", model: "child" } });
  second.finish(); assert.equal((await run2.result(job2.id, 1)).status, "completed");
  const third = childFixture(), run3 = runtime(t, async () => third.child), job3 = await run3.spawn({ task: "shutdown" }, context);
  await run3.dispose(); assert.equal(run3.get(job3.id).status, "cancelled");
});

test("background work prevents wrapper idle/memory release and is cancelled before owner disposal", async (t) => {
  const f = childFixture(), run = runtime(t, async () => f.child), job = await run.spawn({ task: "keep alive" }, context);
  const cwd = mkdtempSync(join(tmpdir(), "pi-child-owner-")); t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const sessionFile = join(cwd, "session.jsonl"); writeFileSync(sessionFile, "initial\n");
  const wrapper = new AgentSessionWrapper({ sessionId: run.sessionId, sessionFile, sessionManager: { getCwd: () => cwd }, subscribe: () => () => {}, dispose() {} }, run);
  wrapper.start();
  assert.equal(wrapper.isRunning(), true); assert.equal(wrapper.tryReleaseForMemoryPressure(Date.now() + 100000, 0), false);
  writeFileSync(sessionFile, "external update\n"); const future = new Date(Date.now() + 2000); utimesSync(sessionFile, future, future);
  wrapper.publishSubagents();
  await assert.rejects(wrapper.send({ type: "prompt", message: "Continue" }), /changed externally/);
  await wrapper.destroy(); assert.equal(run.get(job.id).status, "cancelled"); assert.equal(run.hasActive(), false);
});

test("private history is bounded, read-only restores mark interrupted work and storage failures cannot defeat stop", async (t) => {
  const f = childFixture(), run = runtime(t, async () => f.child), job = await run.spawn({ task: "saved" }, context);
  const restored = runtime(t, async () => { throw new Error("Must not create a runtime for saved history"); });
  const fromDisk = new PiSubagentRuntime(run.sessionId, { allowedTools: () => [], createChild: () => { throw new Error("must not run"); } });
  t.after(() => fromDisk.dispose()); assert.equal(fromDisk.list()[0].status, "interrupted");
  const dir = process.env.PI_WEB_SUBAGENTS_DIR, badDir = mkdtempSync(join(tmpdir(), "pi-child-unwritable-"));
  const badFile = join(badDir, "file"); writeFileSync(badFile, "not a directory");
  try { process.env.PI_WEB_SUBAGENTS_DIR = badFile; assert.equal((await run.cancel(job.id)).status, "cancelled"); }
  finally { process.env.PI_WEB_SUBAGENTS_DIR = dir; rmSync(badDir, { recursive: true, force: true }); }
  await restored.dispose();
});

test("real SDK tools execute an isolated child with model metadata, native instruction loading and policy hooks", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-owned-subagent-sdk-")), agentDir = join(dir, "agent"); mkdirSync(agentDir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Only a faux provider and temporary resources are used. No model network request.
  const previous = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; });
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ provider: "owned-child-fixture", models: [{ id: "fixture-model", contextWindow: 100000, maxTokens: 4096 }] }); modelRuntime.registerNativeProvider(faux.provider);
  writeFileSync(join(dir, "AGENTS.md"), "Child project instruction marker");
  let parent;
  const manager = SessionManager.create(dir, dir), run = new PiSubagentRuntime(manager.getSessionId(), {
    allowedTools: () => ["read"], createChild: async (options) => {
      const child = await createPiSubagentChild(options, parent);
      assert.ok(child.systemPrompt.includes("Child project instruction marker"));
      assert.deepEqual(child.getActiveToolNames(), ["read"]);
      return child;
    },
  });
  const services = await createAgentSessionServices({ cwd: dir, agentDir, modelRuntime,
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
    resourceLoaderOptions: { noExtensions: true, noSkills: true, extensionFactories: [createPiSubagentExtension(run, () => {})] },
  });
  ({ session: parent } = await createAgentSessionFromServices({ services, sessionManager: manager, model: faux.getModel() }));
  t.after(async () => { await run.dispose(); parent.dispose(); }); await parent.bindExtensions({ mode: "rpc" });
  faux.setResponses([
    () => fauxAssistantMessage(fauxToolCall("tianforge_subagent_spawn", { agent: "Audit", task: "Read the project instruction marker and report", thinkingLevel: "max", tools: ["read"] }), { stopReason: "toolUse" }),
    () => fauxAssistantMessage("Child finished with project instruction marker"),
    () => fauxAssistantMessage("Parent continues"),
  ]);
  await parent.prompt("Delegate to the managed sub-agent");
  const job = run.list()[0]; assert.ok(job, JSON.stringify(parent.messages));
  const result = await run.result(job.id, 1); assert.equal(result.status, "completed");
  assert.equal(result.model, "fixture-model"); assert.equal(result.modelSource, "reported");
  assert.notEqual(result.thinkingLevel, "max", "SDK clamps unsupported thinking before metadata is returned");
  assert.equal(result.result.includes("Child finished"), true);
  const saved = SessionManager.open(manager.getSessionFile()).getEntries().find((entry) => entry.type === "message" && entry.message.role === "toolResult");
  assert.equal(saved.message.details.agent.modelId, "fixture-model");
  assert.equal(saved.message.details.agent.effectiveThinkingLevel, result.thinkingLevel);
  assert.equal(JSON.stringify(saved.message.details).includes("Child finished"), false);
  await pause(); assert.equal(faux.state.callCount, 3, "background completion must not start a fourth model request");
});

test("isolated SDK children retain native extension tool vetoes instead of bypassing the policy path", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-child-policy-")), agentDir = join(dir, "agent");
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  writeFileSync(join(agentDir, "extensions", "policy.js"), `export default function(pi) { pi.on("tool_call", (event) => event.toolName === "read" ? { block: true, reason: "CHILD POLICY VETO" } : undefined); }`);
  const previous = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; rmSync(dir, { recursive: true, force: true }); });
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ provider: "child-policy-fixture", models: [{ id: "model", contextWindow: 100000, maxTokens: 4096 }] }); modelRuntime.registerNativeProvider(faux.provider);
  let sawVeto = false;
  faux.setResponses([() => fauxAssistantMessage(fauxToolCall("read", { path: "must-not-read.txt" }), { stopReason: "toolUse" }), (ctx) => {
    sawVeto = JSON.stringify(ctx).includes("CHILD POLICY VETO"); return fauxAssistantMessage("Policy was respected");
  }]);
  const child = await createPiSubagentChild({ ctx: { cwd: dir, ui: {}, mode: "rpc" }, model: faux.getModel(), thinkingLevel: "high", tools: ["read"], name: "Audit", signal: new AbortController().signal }, { modelRuntime });
  t.after(() => child.dispose()); await child.prompt("Try the read operation");
  assert.equal(sawVeto, true);
});

test("tool traces record bounded timing and failure states without arguments or output in summaries", async (t) => {
  const f = childFixture();
  let now = 1000;
  const run = new PiSubagentRuntime(`trace-${Math.random()}`, { allowedTools: () => ["read", "write"], createChild: async () => f.child, now: () => now });
  t.after(() => run.dispose());
  const pushed = []; run.attach((jobs) => pushed.push(jobs), () => {});
  const job = await run.spawn({ task: "PRIVATE TASK" }, context);
  f.emit({ type: "tool_execution_start", toolCallId: "read-1", toolName: "read", args: { path: "PRIVATE PATH" } });
  now += 2500;
  f.emit({ type: "tool_execution_end", toolCallId: "read-1", toolName: "read", result: { content: "PRIVATE OUTPUT" }, isError: false });
  f.emit({ type: "tool_execution_start", toolCallId: "write-1", toolName: "write", args: { content: "PRIVATE WRITE" } });
  now += 1000;
  f.emit({ type: "tool_execution_end", toolCallId: "write-1", toolName: "write", result: "PRIVATE FAILURE", isError: true });
  f.finish();
  const result = await run.result(job.id, 1);
  assert.deepEqual(result.steps, [
    { id: "read-1", tool: "read", status: "completed", startedAt: 1000, completedAt: 3500 },
    { id: "write-1", tool: "write", status: "failed", startedAt: 3500, completedAt: 4500 },
  ]);
  assert.equal(result.stepsVersion, 4);
  assert.equal(JSON.stringify(result.steps).includes("PRIVATE"), false);
  assert.equal(JSON.stringify(pushed).includes("PRIVATE"), false);
  assert.equal(run.list()[0].steps, undefined, "steps must never be sent in state or SSE metadata");
  assert.deepEqual(readPiSubagents(run.sessionId)[0].steps, result.steps);
  result.steps[0].tool = "changed outside runtime";
  assert.equal(run.get(job.id).steps[0].tool, "read", "reads cannot mutate the runtime's trace");
});

test("tool history retains only the last fifty calls and cancellation closes unfinished steps", async (t) => {
  const f = childFixture(), run = runtime(t, async () => f.child);
  const job = await run.spawn({ task: "Many tool calls" }, context);
  for (let i = 0; i < 70; i++) {
    f.emit({ type: "tool_execution_start", toolCallId: `call-${i}`, toolName: "read" });
    f.emit({ type: "tool_execution_end", toolCallId: `call-${i}`, toolName: "read", isError: false });
  }
  f.emit({ type: "tool_execution_start", toolCallId: "unfinished", toolName: "write" });
  const cancelled = await run.cancel(job.id);
  assert.equal(cancelled.steps.length, 50);
  assert.equal(cancelled.stepsTruncated, true);
  assert.equal(cancelled.steps[0].id, "call-21");
  assert.equal(cancelled.steps.at(-1).status, "cancelled");
  assert.ok(cancelled.steps.at(-1).completedAt >= cancelled.steps.at(-1).startedAt);
});

test("coalesced progress eventually publishes the last tool revision without token-level pushes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = childFixture(), run = runtime(t, async () => f.child), seen = [];
  run.attach((jobs) => seen.push(jobs), () => {});
  const job = await run.spawn({ task: "A short read before a long response" }, context);
  const before = seen.length;
  f.emit({ type: "tool_execution_start", toolCallId: "read-1", toolName: "read" });
  f.emit({ type: "tool_execution_end", toolCallId: "read-1", toolName: "read", isError: false });
  for (let i = 0; i < 200; i++) f.emit({ type: "message_update" });
  assert.equal(seen.length, before);
  t.mock.timers.tick(1000);
  assert.equal(seen.length, before + 1);
  assert.equal(seen.at(-1)[0].stepsVersion, 2);
  assert.equal(seen.at(-1)[0].steps, undefined);
  await run.cancel(job.id);
  const after = seen.length;
  t.mock.timers.tick(1000);
  assert.equal(seen.length, after, "finished tasks do not retain progress timers");
});

test("a deadline marks an unfinished tool timed out rather than completed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = childFixture(), run = runtime(t, async () => f.child);
  const job = await run.spawn({ task: "A slow read", timeoutSeconds: 1 }, context);
  f.emit({ type: "tool_execution_start", toolCallId: "slow", toolName: "read" });
  t.mock.timers.tick(1000);
  const result = await run.result(job.id, 1);
  assert.equal(result.status, "timed_out");
  assert.equal(result.steps[0].status, "timed_out");
  assert.equal(run.hasActive(), false);
});

test("completion notices survive runtime release, retry before persistence, and dedupe saved messages across restarts", async (t) => {
  const f = childFixture(), run = runtime(t, async () => f.child);
  const job = await run.spawn({ task: "PRIVATE notification task" }, context);
  f.finish(); await run.result(job.id, 1); await run.dispose();
  assert.equal(readPiSubagents(run.sessionId)[0].notificationDelivered, false);
  const manager = SessionManager.inMemory("/tmp");
  const restored = () => {
    const value = new PiSubagentRuntime(run.sessionId, { allowedTools: () => [], createChild: () => { throw new Error("Restoring notices must not start a child"); } });
    t.after(() => value.dispose());
    const handlers = new Map();
    createPiSubagentExtension(value, () => {}).factory({ on: (name, handler) => handlers.set(name, handler), registerTool() {}, sendMessage() { throw new Error("Must not queue or trigger a model turn"); } });
    return { value, before: () => handlers.get("before_agent_start")({}, { sessionManager: manager }), ended: () => handlers.get("agent_end")({}, { sessionManager: manager }) };
  };
  const one = restored();
  const notice = one.before().message;
  assert.deepEqual(notice.details.jobIds, [job.id]);
  assert.equal(notice.display, false);
  assert.ok(notice.content.includes(job.id));
  assert.ok(!notice.content.includes("PRIVATE"));
  assert.equal(manager.getEntries().length, 0, "preflight does not persist a premature delivery acknowledgement");
  await one.value.dispose();
  const two = restored();
  assert.deepEqual(two.before().message.details.jobIds, [job.id], "a cancelled/failed preflight must not lose the pending notice");
  manager.appendCustomMessageEntry(notice.customType, notice.content, notice.display, notice.details);
  // Crash after message persistence but before updating the task acknowledgement.
  await two.value.dispose();
  const three = restored();
  assert.equal(three.before(), undefined);
  assert.equal(readPiSubagents(run.sessionId)[0].notificationDelivered, true);
  three.ended();
  assert.equal(three.before(), undefined);
  assert.equal(manager.getEntries().length, 1);
});

test("saved legacy notices dedupe old task records and interrupted tasks are notified without restarting work", async (t) => {
  const { savePiSubagents } = await jiti.import("./pi-subagent-store.ts");
  const f = childFixture(), run = runtime(t, async () => f.child);
  const job = await run.spawn({ task: "Interrupted work" }, context);
  const saved = readPiSubagents(run.sessionId);
  delete saved[0].notificationDelivered;
  savePiSubagents(run.sessionId, saved);
  const manager = SessionManager.inMemory("/tmp");
  const restored = new PiSubagentRuntime(run.sessionId, { allowedTools: () => [], createChild: () => { throw new Error("Must not relaunch"); } });
  t.after(() => restored.dispose());
  const handlers = new Map();
  createPiSubagentExtension(restored, () => {}).factory({ on: (name, callback) => handlers.set(name, callback), registerTool() {} });
  assert.ok(handlers.get("before_agent_start")({}, { sessionManager: manager }).message.content.includes("interrupted"));
  manager.appendCustomMessageEntry("tianforge-subagent-result", "Previously delivered", false, { id: job.id });
  assert.equal(handlers.get("before_agent_start")({}, { sessionManager: manager }), undefined);
});

test("real SDK persists recovered notices once without any unsolicited model turn", async (t) => {
  const { savePiSubagents } = await jiti.import("./pi-subagent-store.ts");
  const dir = mkdtempSync(join(tmpdir(), "pi-notification-sdk-")), agentDir = join(dir, "agent");
  mkdirSync(agentDir);
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; rmSync(dir, { recursive: true, force: true }); });
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ provider: "notification-fixture", models: [{ id: "model", contextWindow: 100000, maxTokens: 4096 }] });
  modelRuntime.registerNativeProvider(faux.provider);
  const manager = SessionManager.create(dir, dir), parentId = manager.getSessionId();
  manager.appendModelChange(faux.getModel().provider, faux.getModel().id);
  const jobId = "22222222-2222-4222-8222-222222222222";
  savePiSubagents(parentId, [{ id: jobId, name: "Audit", status: "completed", startedAt: 1, updatedAt: 2, completedAt: 2,
    model: "child-model", provider: "child-provider", tools: [], turns: 1, timeoutSeconds: 600, task: "PRIVATE TASK", result: "PRIVATE RESULT", truncated: false, notificationDelivered: false }]);
  const opened = [];
  t.after(async () => { for (const { parent, runtime } of opened) { await runtime.dispose(); parent.dispose(); } });
  const open = async () => {
    const runtime = new PiSubagentRuntime(parentId, { allowedTools: () => [], createChild: () => { throw new Error("Must not relaunch saved children"); } });
    const services = await createAgentSessionServices({ cwd: dir, agentDir, modelRuntime,
      settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
      resourceLoaderOptions: { noExtensions: true, noSkills: true, extensionFactories: [createPiSubagentExtension(runtime, () => {})] } });
    const { session: parent } = await createAgentSessionFromServices({ services, sessionManager: SessionManager.open(manager.getSessionFile()), model: faux.getModel() });
    await parent.bindExtensions({ mode: "rpc" });
    opened.push({ parent, runtime }); return { parent, runtime };
  };
  const first = await open();
  assert.equal(faux.state.callCount, 0);
  assert.equal(first.parent.sessionManager.getEntries().filter((entry) => entry.type === "custom_message").length, 0);
  faux.setResponses([(ctx) => {
    const text = JSON.stringify(ctx);
    assert.ok(text.includes(`Sub-agent Audit (${jobId}) completed`));
    assert.ok(!text.includes("PRIVATE TASK") && !text.includes("PRIVATE RESULT"));
    return fauxAssistantMessage("Recovered completion received");
  }]);
  await first.parent.prompt("Continue after reopening");
  assert.equal(faux.state.callCount, 1);
  assert.equal(readPiSubagents(parentId)[0].notificationDelivered, true);
  assert.equal(first.runtime.pendingNotifications().length, 0);
  await first.runtime.dispose(); first.parent.dispose();
  const second = await open();
  assert.equal(faux.state.callCount, 1, "restoring an acknowledged task never triggers a request");
  faux.setResponses([() => fauxAssistantMessage("Continued normally")]);
  await second.parent.prompt("Continue again");
  const notifications = SessionManager.open(manager.getSessionFile()).getEntries().filter((entry) => entry.type === "custom_message" && entry.customType === "tianforge-subagent-result");
  assert.equal(notifications.length, 1);
  assert.deepEqual(notifications[0].details.jobIds, [jobId]);
  assert.equal(faux.state.callCount, 2);
});
