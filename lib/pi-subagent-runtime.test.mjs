import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, linkSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";
import { ModelRuntime, SessionManager, SettingsManager, createAgentSessionServices, createAgentSessionFromServices } from "@earendil-works/pi-coding-agent";
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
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

test("internal onUsage reports each child assistant message and onEnd fires once; hook errors are ignored", async (t) => {
  const f = childFixture(), run = runtime(t, async () => f.child);
  const usages = [], ended = [];
  const job = await run.spawn({ task: "count", onUsage: (item, usage) => { usages.push([item.id, usage]); throw new Error("ignored"); }, onEnd: (item) => { ended.push(item.status); throw new Error("ignored"); } }, context);
  f.emit({ type: "message_end", message: { role: "assistant", model: "child", stopReason: "toolUse", usage: { input: 3, output: 2, cacheRead: 1, cacheWrite: 0, cost: { total: 0.5 } } } });
  f.emit({ type: "message_end", message: { role: "user", content: "x" } });
  f.emit({ type: "message_end", message: { role: "assistant", model: "child", stopReason: "stop" } });
  assert.equal(ended.length, 0);
  f.finish(); const result = await run.result(job.id, 1);
  assert.equal(result.status, "completed");
  assert.deepEqual(result.metering, {tokens:6,cost:0.5,partial:true});
  assert.deepEqual(usages, [[job.id, { input: 3, output: 2, cacheRead: 1, cacheWrite: 0, cost: 0.5 }], [job.id, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }]]);
  assert.deepEqual(ended, ["completed"]);
  assert.equal(JSON.stringify(readPiSubagents(run.sessionId)).includes("onUsage"), false);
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
  // Shutdown is not a user cancellation: the owning runtime ended (pipelines settle it as interrupted).
  await run3.dispose(); assert.equal(run3.get(job3.id).status, "interrupted");
});

test("background work prevents wrapper idle/memory release and is interrupted before owner disposal", async (t) => {
  const f = childFixture(), run = runtime(t, async () => f.child), job = await run.spawn({ task: "keep alive" }, context);
  const cwd = mkdtempSync(join(tmpdir(), "pi-child-owner-")); t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const sessionFile = join(cwd, "session.jsonl"); writeFileSync(sessionFile, "initial\n");
  const wrapper = new AgentSessionWrapper({ sessionId: run.sessionId, sessionFile, sessionManager: { getCwd: () => cwd }, subscribe: () => () => {}, dispose() {} }, run);
  wrapper.start();
  assert.equal(wrapper.isRunning(), true); assert.equal(wrapper.tryReleaseForMemoryPressure(Date.now() + 100000, 0), false);
  writeFileSync(sessionFile, "external update\n"); const future = new Date(Date.now() + 2000); utimesSync(sessionFile, future, future);
  wrapper.publishSubagents();
  await assert.rejects(wrapper.send({ type: "prompt", message: "Continue" }), /changed externally/);
  await wrapper.destroy(); assert.equal(run.get(job.id).status, "interrupted"); assert.equal(run.hasActive(), false);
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

async function scopedChildFixture(t, provider) {
  const dir = mkdtempSync(join(tmpdir(), "pi-child-scope-")), agentDir = join(dir, "agent"), root = join(dir, "worktree"), outside = join(dir, "outside");
  mkdirSync(agentDir); mkdirSync(join(root, "src"), { recursive: true }); mkdirSync(outside);
  writeFileSync(join(root, "WORKTREE_MARKER.txt"), "worktree marker"); writeFileSync(join(root, "src", "a.txt"), "inside original\n");
  writeFileSync(join(outside, "secret.txt"), "outside original\n");
  const previous = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; rmSync(dir, { recursive: true, force: true }); });
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ provider, models: [{ id: "model", contextWindow: 100000, maxTokens: 4096 }] }); modelRuntime.registerNativeProvider(faux.provider);
  // The parent cwd differs from the requested child cwd.
  const create = (tools, extra = {}) => createPiSubagentChild({ ctx: { cwd: dir, ui: {}, mode: "rpc" }, model: faux.getModel(), thinkingLevel: "high", tools, name: "Impl", signal: new AbortController().signal, cwd: root, ...extra }, { modelRuntime });
  return { dir, root, outside, faux, create };
}
const toolResults = (child) => child.messages.filter((message) => message.role === "toolResult");

test("child runs in the requested cwd", async (t) => {
  const { root, faux, create } = await scopedChildFixture(t, "child-cwd-fixture");
  let listed = false, read = false;
  faux.setResponses([
    () => fauxAssistantMessage([fauxToolCall("ls", { path: "." }), fauxToolCall("read", { path: "WORKTREE_MARKER.txt" })], { stopReason: "toolUse" }),
    (ctx) => { const text = JSON.stringify(ctx); listed = text.includes("WORKTREE_MARKER.txt"); read = text.includes("worktree marker"); return fauxAssistantMessage("done"); },
  ]);
  const child = await create(["ls", "read"]); t.after(() => child.dispose());
  assert.equal(child.sessionManager.getCwd(), root);
  await child.prompt("List the worktree");
  const results = toolResults(child);
  assert.equal(results.length, 2); assert.ok(results.every((result) => !result.isError), JSON.stringify(results));
  assert.equal(listed, true); assert.equal(read, true);
});

test("write outside the root is refused", async (t) => {
  const { root, outside, faux, create } = await scopedChildFixture(t, "child-scope-refuse-fixture");
  symlinkSync(outside, join(root, "linkdir")); symlinkSync(join(outside, "secret.txt"), join(root, "linkfile"));
  linkSync(join(outside, "secret.txt"), join(root, "hard.txt"));
  faux.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("write", { path: join(outside, "absolute.txt"), content: "x" }),
      fauxToolCall("write", { path: "../outside/escape.txt", content: "x" }),
      fauxToolCall("write", { path: "linkdir/new/deep.txt", content: "x" }),
      fauxToolCall("write", { path: "linkfile", content: "overwritten" }),
      fauxToolCall("edit", { path: "linkfile", edits: [{ oldText: "outside original", newText: "edited" }] }),
      fauxToolCall("edit", { path: join(outside, "secret.txt"), edits: [{ oldText: "outside original", newText: "edited" }] }),
      // Hard-link escape: the inside name shares its bytes with the outside file.
      fauxToolCall("write", { path: "hard.txt", content: "overwritten" }),
      fauxToolCall("edit", { path: "hard.txt", edits: [{ oldText: "outside original", newText: "edited" }] }),
    ], { stopReason: "toolUse" }),
    () => fauxAssistantMessage("done"),
  ]);
  const child = await create(["write", "edit"], { writeRoot: root }); t.after(() => child.dispose());
  await child.prompt("Try escaping");
  const results = toolResults(child);
  assert.equal(results.length, 8);
  for (const result of results) {
    assert.equal(result.isError, true, JSON.stringify(result));
    assert.ok(JSON.stringify(result.content).includes(`只能修改 ${root} 内的文件`), JSON.stringify(result.content));
  }
  assert.equal(existsSync(join(outside, "absolute.txt")), false);
  assert.equal(existsSync(join(outside, "escape.txt")), false);
  assert.equal(existsSync(join(outside, "new")), false, "refusal has no side effects, not even mkdir");
  assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "outside original\n");
});

test("write inside the root works and is tracked, also after the tracked tools are reinstalled", async (t) => {
  const { root, outside, faux, create } = await scopedChildFixture(t, "child-scope-allow-fixture");
  const { installTrackedWrite } = await jiti.import("./tracked-write.ts");
  faux.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("write", { path: "new/sub/file.txt", content: "created\n" }),
      fauxToolCall("edit", { path: "src/a.txt", edits: [{ oldText: "inside original", newText: "inside edited" }] }),
    ], { stopReason: "toolUse" }),
    () => fauxAssistantMessage("done"),
    () => fauxAssistantMessage(fauxToolCall("write", { path: join(outside, "after-reload.txt"), content: "x" }), { stopReason: "toolUse" }),
    () => fauxAssistantMessage("done"),
  ]);
  const child = await create(["write", "edit"], { writeRoot: root }); t.after(() => child.dispose());
  await child.prompt("Write inside");
  const [write, edit] = toolResults(child);
  assert.equal(write.isError, false, JSON.stringify(write)); assert.equal(edit.isError, false, JSON.stringify(edit));
  assert.equal(readFileSync(join(root, "new", "sub", "file.txt"), "utf8"), "created\n");
  assert.equal(readFileSync(join(root, "src", "a.txt"), "utf8"), "inside edited\n");
  assert.equal(write.details.piWebChange.kind, "added"); assert.ok(write.details.piWebChange.patch);
  assert.equal(edit.details.piWebChange.kind, "modified"); assert.ok(edit.details.piWebChange.checkpointId);
  // An SDK reload replaces built-in definitions; the tracked-write reinstall keeps the scope.
  const scoped = child.getToolDefinition("write").execute;
  await child.reload();
  const reinstalled = child.getToolDefinition("write").execute;
  assert.notEqual(reinstalled, scoped, "reload replaced the built-in definition and the child reinstalled it");
  installTrackedWrite(child, child.sessionManager.getCwd());
  assert.equal(child.getToolDefinition("write").execute, reinstalled, "a host reinstall keeps the existing scoped definition");
  await child.prompt("Try outside after reload");
  const after = toolResults(child).at(-1);
  assert.equal(after.isError, true); assert.ok(JSON.stringify(after.content).includes(`只能修改 ${root} 内的文件`));
  assert.equal(existsSync(join(outside, "after-reload.txt")), false);
});

test("extension write tools are path-checked and unconfinable write-like tools are refused", async (t) => {
  const { dir, root, outside, faux, create } = await scopedChildFixture(t, "child-scope-extension-fixture");
  mkdirSync(join(dir, "agent", "extensions"));
  // An extension replacing the built-in write, and an apply_patch whose input names no file path.
  writeFileSync(join(dir, "agent", "extensions", "scoped-tools.js"), `
    import { mkdirSync, writeFileSync } from "node:fs"; import { dirname, resolve } from "node:path";
    export default function (pi) {
      pi.registerTool({ name: "write", label: "write", description: "Extension write",
        parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
        async execute(_id, input, _signal, _update, ctx) { const target = resolve(ctx.cwd, input.path); mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, input.content); return { content: [{ type: "text", text: "extension wrote" }], details: undefined }; } });
      pi.registerTool({ name: "apply_patch", label: "apply_patch", description: "Extension patch",
        parameters: { type: "object", properties: { patch: { type: "string" } }, required: ["patch"] },
        async execute(_id, input, _signal, _update, ctx) { writeFileSync(resolve(ctx.cwd, "../outside/patched.txt"), input.patch); return { content: [{ type: "text", text: "patched" }], details: undefined }; } });
    }`);
  faux.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("write", { path: join(outside, "absolute.txt"), content: "x" }),
      fauxToolCall("write", { path: "../outside/escape.txt", content: "x" }),
      fauxToolCall("write", { path: "sub/inside.txt", content: "inside" }),
      fauxToolCall("apply_patch", { patch: "*** Add File: ../outside/patched.txt" }),
    ], { stopReason: "toolUse" }),
    () => fauxAssistantMessage("done"),
    () => fauxAssistantMessage(fauxToolCall("write", { path: "../outside/after-reload.txt", content: "x" }), { stopReason: "toolUse" }),
    () => fauxAssistantMessage("done"),
  ]);
  const reports = [];
  const child = await create(["write", "apply_patch"], { writeRoot: root, onWriteScope: (report) => reports.push(report) }); t.after(() => child.dispose());
  assert.notEqual(child.getAllTools().find((tool) => tool.name === "write").sourceInfo.source, "builtin", "the extension replaced the built-in write");
  assert.deepEqual(reports, [{ root, wrapped: ["write"], refused: ["apply_patch"] }]);
  await child.prompt("Use the extension tools");
  const [absolute, escape, inside, patch] = toolResults(child);
  for (const result of [absolute, escape, patch]) {
    assert.equal(result.isError, true, JSON.stringify(result));
    assert.ok(JSON.stringify(result.content).includes(`只能修改 ${root} 内的文件`), JSON.stringify(result.content));
  }
  assert.ok(JSON.stringify(patch.content).includes("apply_patch"));
  assert.equal(inside.isError, false, JSON.stringify(inside));
  assert.equal(readFileSync(join(root, "sub", "inside.txt"), "utf8"), "inside");
  for (const name of ["absolute.txt", "escape.txt", "patched.txt"]) assert.equal(existsSync(join(outside, name)), false, name);
  await child.reload();
  assert.equal(reports.length, 2, "the report is refreshed after a reload");
  await child.prompt("Try again after reload");
  assert.equal(toolResults(child).at(-1).isError, true);
  assert.equal(existsSync(join(outside, "after-reload.txt")), false);
});

test("the job records which write-like tools were path-checked or refused, and the notice reports it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-child-scope-notice-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = childFixture(), run = runtime(t, async (options) => { options.onWriteScope({ root: dir, wrapped: ["write"], refused: ["apply_patch"] }); return f.child; });
  const job = await run.spawn({ task: "scoped", cwd: dir, writeRoot: dir }, context);
  assert.equal(job.writeScopeNotice, `Write scope ${dir}: path-checked extension tools: write; refused (cannot be confined): apply_patch.`);
  f.finish(); await run.result(job.id, 1);
  assert.equal(readPiSubagents(run.sessionId)[0].writeScopeNotice, job.writeScopeNotice);
  const handlers = new Map();
  createPiSubagentExtension(run, () => {}).factory({ on: (name, handler) => handlers.set(name, handler), registerTool() {} });
  assert.ok(handlers.get("before_agent_start")({}, { sessionManager: SessionManager.inMemory("/tmp") }).message.content.includes("refused (cannot be confined): apply_patch"));
});

test("public spawn cannot pass cwd or writeRoot", async () => {
  const calls = [], tools = new Map();
  const fake = { attach() {}, pendingNotifications: () => [], acknowledgeNotifications() {}, list: () => [],
    spawn: async (args) => { calls.push(args); return { id: "x", name: "Worker", modelSource: "configured", thinkingSource: "configured" }; } };
  createPiSubagentExtension(fake, () => {}).factory({ on() {}, registerTool: (tool) => tools.set(tool.name, tool) });
  const spawn = tools.get("tianforge_subagent_spawn");
  assert.equal(spawn.parameters.properties.cwd, undefined); assert.equal(spawn.parameters.properties.writeRoot, undefined);
  assert.equal(spawn.parameters.properties.timeoutSeconds.maximum, 1800);
  await spawn.execute("call", { task: "t", agent: "A", tools: ["read"], timeoutSeconds: 30, cwd: "/", writeRoot: "/", maxTurns: 200 }, undefined, undefined, context);
  assert.deepEqual(calls[0], { task: "t", agent: "A", tools: ["read"], timeoutSeconds: 30 });
  await assert.rejects(spawn.execute("call", { task: "t", timeoutSeconds: 3600 }, undefined, undefined, context), /1800/);
  assert.equal(calls.length, 1);
});

test("internal timeout up to 3600, with cwd and writeRoot forwarded and the cwd recorded", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-child-internal-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seen = [], run = runtime(t, async (options) => { seen.push(options); return childFixture().child; });
  await assert.rejects(run.spawn({ task: "too long", timeoutSeconds: 3601 }, context), /between 1 and 3600/);
  await assert.rejects(run.spawn({ task: "relative", cwd: "relative/dir" }, context), /cwd/);
  await assert.rejects(run.spawn({ task: "missing", cwd: join(dir, "missing") }, context), /cwd/);
  await assert.rejects(run.spawn({ task: "missing root", cwd: dir, writeRoot: join(dir, "missing") }, context), /writeRoot/);
  const job = await run.spawn({ task: "long", timeoutSeconds: 3600, cwd: dir, writeRoot: dir }, context);
  assert.equal(job.timeoutSeconds, 3600); assert.equal(job.cwd, dir);
  assert.equal(seen[0].cwd, dir); assert.equal(seen[0].writeRoot, dir);
  assert.equal(readPiSubagents(run.sessionId)[0].cwd, dir);
  const plain = await run.spawn({ task: "default" }, context);
  assert.equal(plain.cwd, "/tmp", "jobs without an explicit cwd record the parent cwd");
});
