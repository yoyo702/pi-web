import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { AgentSessionWrapper, synchronizeModelCompat, stopRpcSession, getOrStartRpcSession, getRpcSession, startRpcSession } = await jiti.import("./rpc-manager.ts");
const { errorResponse } = await jiti.import("./http-error.ts");
const { readRequestDiagnostic } = await jiti.import("./request-diagnostics.ts");

test("a wrapper captures the failed provider body before forwarding the error, and releases the payload hook", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-wrapper-request-"));
  let receive;
  const original = async () => ({ system: "effective instructions", messages: [{ role: "user", content: "rejected request" }] });
  const inner = { sessionId: "request-wrapper", sessionFile: join(cwd, "session.jsonl"), agent: { onPayload: original },
    sessionManager: { getCwd: () => cwd }, subscribe(listener) { receive = listener; return () => {}; }, dispose() {} };
  const wrapper = new AgentSessionWrapper(inner);
  t.after(async () => { await wrapper.destroy(); rmSync(cwd, { recursive: true, force: true }); });
  wrapper.start();
  const message = { role: "assistant", provider: "test", model: "model", timestamp: 123,
    content: [], stopReason: "error", errorMessage: "This request was blocked" };
  let forwarded = false;
  wrapper.onEvent((event) => {
    if (event.type !== "message_end") return;
    forwarded = true;
    assert.equal(readRequestDiagnostic(cwd, inner.sessionId, message).payload.system, "effective instructions");
  });
  receive({ type: "turn_start" });
  await inner.agent.onPayload({ system: "before plugin" }, { provider: "test", id: "model" });
  receive({ type: "message_end", message });
  assert.equal(forwarded, true);
  await wrapper.destroy();
  assert.equal(inner.agent.onPayload, original);
});

test("a command owns its session while memory reclamation is pending", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-memory-lease-"));
  let finish;
  const pressure = globalThis.__piWebMemoryPressure;
  t.mock.method(pressure, "prepareForWork", () => new Promise((resolve) => { finish = resolve; }));
  const wrapper = new AgentSessionWrapper({ sessionId: "memory-lease", sessionFile: join(cwd, "session.jsonl"),
    sessionManager: { getCwd: () => cwd }, dispose() {} });
  t.after(async () => { await wrapper.destroy(); rmSync(cwd, { recursive: true, force: true }); });
  const sending = wrapper.send({ type: "prompt", message: "Keep this session alive" });
  assert.equal(wrapper.tryReleaseForMemoryPressure(Date.now() + 61_000), false);
  finish({ allowed: false, snapshot: { heapUsedMB: 95, heapLimitMB: 100 } });
  await assert.rejects(sending, (error) => error.status === 503 && /95 \/ 100 MiB/.test(error.message));
  assert.equal(wrapper.isAlive(), true);
});

test("a rejected prompt does not renew the idle grace period, while urgent cleanup still preserves accepted work", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-memory-refusal-age-"));
  const inner = { sessionId: "refused-age", sessionFile: join(cwd, "session.jsonl"),
    sessionManager: { getCwd: () => cwd }, dispose() {} };
  const wrapper = new AgentSessionWrapper(inner);
  t.after(async () => { await wrapper.destroy(); rmSync(cwd, { recursive: true, force: true }); });
  wrapper.lastWorkAt = Date.now() - 120000;
  const lastWorkAt = wrapper.lastWorkAt;
  t.mock.method(globalThis.__piWebMemoryPressure, "prepareForWork", async () => ({ allowed: false, snapshot: { heapUsedMB: 95, heapLimitMB: 100 } }));
  await assert.rejects(wrapper.send({ type: "prompt", message: "Not accepted" }), (error) => error.status === 503);
  assert.equal(wrapper.lastWorkAt, lastWorkAt);
  wrapper.lastWorkAt = Date.now();
  inner.isStreaming = true;
  assert.equal(wrapper.tryReleaseForMemoryPressure(Date.now(), 0), false);
  inner.isStreaming = false;
  inner.pendingMessageCount = 1;
  assert.equal(wrapper.tryReleaseForMemoryPressure(Date.now(), 0), false);
  inner.pendingMessageCount = 0;
  assert.equal(wrapper.tryReleaseForMemoryPressure(), false);
  assert.equal(wrapper.tryReleaseForMemoryPressure(Date.now(), 0), true);
  await wrapper.destroy();
});

test("memory relief releases old idle SDK history but preserves work, queues and unanswered questions", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-memory-idle-"));
  let disposed = 0;
  let releaseAbort;
  let abortGate = Promise.resolve();
  const inner = {
    sessionId: "memory-idle", sessionFile: join(cwd, "session.jsonl"),
    sessionManager: { getCwd: () => cwd },
    agent: { state: {} },
    getContextUsage: () => null, getSteeringMessages: () => [], getFollowUpMessages: () => [],
    async abort() { await abortGate; },
    dispose() { disposed += 1; },
  };
  const wrapper = new AgentSessionWrapper(inner);
  t.after(async () => { await wrapper.destroy(); rmSync(cwd, { recursive: true, force: true }); });
  const later = () => Date.now() + 61_000;
  assert.equal(wrapper.tryReleaseForMemoryPressure(), false);
  for (const key of ["isStreaming", "isBashRunning", "isCompacting", "pendingMessageCount"]) {
    inner[key] = 1;
    assert.equal(wrapper.tryReleaseForMemoryPressure(later()), false, key);
    inner[key] = 0;
  }
  const answer = wrapper.createExtensionUiContext().confirm("Continue?", "Keep me pending");
  assert.equal(wrapper.tryReleaseForMemoryPressure(later()), false);
  const [{ id }] = wrapper.getPendingUiRequests();
  await wrapper.send({ type: "extension_ui_response", id, confirmed: true });
  assert.equal(await answer, true);

  abortGate = new Promise((resolve) => { releaseAbort = resolve; });
  const aborting = wrapper.send({ type: "abort" });
  assert.equal(wrapper.tryReleaseForMemoryPressure(later()), false, "an awaited command owns the session even without SDK streaming");
  releaseAbort();
  await aborting;
  assert.equal(wrapper.tryReleaseForMemoryPressure(), false, "just-used sessions get a grace period");
  // Status reads must not keep an otherwise idle, large SDK history resident.
  await wrapper.send({ type: "get_state" });
  assert.equal(wrapper.tryReleaseForMemoryPressure(later()), true);
  assert.equal(wrapper.isAlive(), false);
  await wrapper.destroy();
  assert.equal(disposed, 1);
});

test("memory pressure refuses new work before history loads but allows state, answers and cancellation", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-memory-admission-"));
  let aborts = 0;
  const wrapper = new AgentSessionWrapper({
    sessionId: "memory-admission", sessionFile: join(cwd, "session.jsonl"),
    sessionManager: { getCwd: () => cwd }, agent: { state: {} },
    getContextUsage: () => null, getSteeringMessages: () => [], getFollowUpMessages: () => [],
    async abort() { aborts += 1; }, dispose() {},
  });
  const originalUsage = process.memoryUsage;
  t.after(async () => { process.memoryUsage = originalUsage; await wrapper.destroy(); rmSync(cwd, { recursive: true, force: true }); });
  const answer = wrapper.createExtensionUiContext().confirm("Continue?", "Still answerable");
  const [{ id }] = wrapper.getPendingUiRequests();
  try {
    process.memoryUsage = () => ({ ...originalUsage(), heapUsed: Number.MAX_SAFE_INTEGER });
    for (const type of ["prompt", "steer", "follow_up", "bash", "compact", "recover_context", "fork", "fork_current", "navigate_tree", "reload"]) {
      await assert.rejects(wrapper.send({ type }), (error) => error.status === 503 && /memory.*pressure/.test(error.message));
    }
    // This nonexistent file would be opened/created by the SDK without the guard.
    let failure;
    try { await startRpcSession("memory-cold", join(cwd, "missing.jsonl"), cwd); }
    catch (error) { failure = error; }
    assert.equal(failure?.status, 503);
    const response = errorResponse(failure);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("retry-after"), "5");
    assert.match((await response.json()).error, /temporarily paused/);
    assert.equal((await wrapper.send({ type: "get_state" })).sessionId, "memory-admission");
    await wrapper.send({ type: "extension_ui_response", id, confirmed: true });
    assert.equal(await answer, true);
    await wrapper.send({ type: "abort" });
    assert.equal(aborts, 1);
    await wrapper.send({ type: "abort_compaction" });
    process.memoryUsage = originalUsage;
    // An invalid branch request now reaches ordinary validation, rather than 503.
    await assert.rejects(wrapper.send({ type: "fork_current", leafId: 12 }), (error) => error.status === 400);
  } finally { process.memoryUsage = originalUsage; }
});

test("RPC session startup preloads extension-registered providers before restoring models", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));

  assert.match(startupSource, /createAgentSessionServices\(/);
  assert.match(startupSource, /createAgentSessionFromServices\(/);
  assert.doesNotMatch(startupSource, /await createAgentSession\(/);
});

test("custom extension UI receives the fixed headless terminal facade", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const customUiSource = source.slice(
    source.indexOf("private requestExtensionCustomUi"),
    source.indexOf("private requestExtensionUi"),
  );

  assert.match(customUiSource, /createHeadlessCustomUiTui\(/);
  assert.match(customUiSource, /width,/);
});

test("recoverable overflow stays hidden until recovery succeeds or the SDK finally settles", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-overflow-events-"));
  let receive;
  const wrapper = new AgentSessionWrapper({
    sessionId: "overflow-events", sessionFile: join(cwd, "session.jsonl"), autoCompactionEnabled: true,
    sessionManager: { getCwd: () => cwd, getSessionName: () => "Recovery", getEntries: () => [] },
    subscribe: (listener) => { receive = listener; return () => {}; }, dispose() {},
  });
  t.after(async () => { await wrapper.destroy(); rmSync(cwd, { recursive: true, force: true }); });
  const emitted = [];
  wrapper.onEvent((event) => emitted.push(event));
  wrapper.start();
  const failure = { role: "assistant", stopReason: "error", errorMessage: "Your input exceeds the context window of this model.", content: [] };
  receive({ type: "agent_start" });
  receive({ type: "message_start", message: failure });
  receive({ type: "message_end", message: failure });
  receive({ type: "agent_end", messages: [failure] });
  assert.deepEqual(emitted.map((event) => event.type), ["agent_start"]);
  receive({ type: "compaction_start", reason: "overflow" });
  receive({ type: "agent_start" });
  receive({ type: "agent_end", messages: [{ role: "assistant", stopReason: "aborted" }] });
  receive({ type: "agent_settled" });
  assert.ok(!emitted.some((event) => event.message === failure));

  emitted.length = 0;
  receive({ type: "agent_start" });
  receive({ type: "message_start", message: failure });
  receive({ type: "message_end", message: failure });
  receive({ type: "agent_end", messages: [failure] });
  receive({ type: "agent_settled" });
  assert.ok(emitted.some((event) => event.type === "message_end" && event.message === failure));
  assert.ok(emitted.some((event) => event.type === "agent_end"));
});

test("an extension question is recoverable on another device and closes on both", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-ui-sync-"));
  const wrapper = new AgentSessionWrapper({
    sessionId: "session", sessionFile: join(cwd, "session.jsonl"),
    sessionManager: { getCwd: () => cwd },
    agent: { state: { thinkingLevel: "off" } },
    getContextUsage: () => null,
    getSteeringMessages: () => [],
    getFollowUpMessages: () => [],
    dispose() {},
  });
  t.after(async () => { await wrapper.destroy(); rmSync(cwd, { recursive: true, force: true }); });

  const firstDevice = [];
  const secondDevice = [];
  wrapper.onEvent((event) => firstDevice.push(event));
  const answer = wrapper.createExtensionUiContext().confirm("Continue?", "Approve the action");
  const pending = wrapper.getPendingUiRequests();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].method, "confirm");
  wrapper.onEvent((event) => secondDevice.push(event));
  assert.equal(secondDevice[0].id, pending[0].id);
  assert.deepEqual((await wrapper.send({ type: "get_state" })).pendingExtensionUiRequests, pending);

  await wrapper.send({ type: "extension_ui_response", id: pending[0].id, confirmed: true });
  assert.equal(await answer, true);
  assert.deepEqual(wrapper.getPendingUiRequests(), []);
  assert.equal(firstDevice.at(-1).type, "extension_ui_closed");
  assert.equal(secondDevice.at(-1).type, "extension_ui_closed");
});

test("an idle model gets updated once across concurrent requests and a running turn is preserved", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-model-sync-"));
  let calls = 0;
  const inner = {
    sessionId: "session", sessionFile: join(cwd, "session.jsonl"),
    sessionManager: { getCwd: () => cwd },
    model: { id: "gpt-5.5", provider: "custom", api: "openai-responses", contextWindow: 128000, maxTokens: 16384 },
    isStreaming: false,
    async setModel(model) { calls += 1; await Promise.resolve(); this.model = model; },
    dispose() {},
  };
  const wrapper = new AgentSessionWrapper(inner);
  t.after(async () => { await wrapper.destroy(); rmSync(cwd, { recursive: true, force: true }); });
  const config = { providers: { custom: { api: "openai-responses", models: [{ id: "gpt-5.5" }] } } };
  await Promise.all([synchronizeModelCompat(wrapper, config), synchronizeModelCompat(wrapper, config)]);
  assert.equal(calls, 1);
  assert.equal(inner.model.contextWindow, 1_050_000);
  assert.equal(inner.model.maxTokens, 128000);
  await synchronizeModelCompat(wrapper, config);
  assert.equal(calls, 1);
  inner.isStreaming = true;
  const changed = { providers: { custom: { models: [{ id: "gpt-5.5", contextWindow: 200000 }] } } };
  await synchronizeModelCompat(wrapper, changed);
  assert.equal(inner.model.contextWindow, 1_050_000);
  inner.isStreaming = false;
  await synchronizeModelCompat(wrapper, changed);
  assert.equal(inner.model.contextWindow, 200000);
  await wrapper.destroy();
  const countAtClose = calls;
  await synchronizeModelCompat(wrapper, config);
  assert.equal(calls, countAtClose);
});

test("a registry retained by hot reload gains the server shutdown hook", async (t) => {
  const registry = globalThis.__piSessions;
  const shutdown = globalThis.__piShutdownSessions;
  t.after(() => {
    globalThis.__piSessions = registry;
    globalThis.__piShutdownSessions = shutdown;
  });
  globalThis.__piSessions = new Map();
  globalThis.__piShutdownSessions = undefined;
  getRpcSession("missing");
  assert.equal(typeof globalThis.__piShutdownSessions, "function");
  await globalThis.__piShutdownSessions();
});

test("hot reload does not replace old wrappers that still own a question or queued message", async (t) => {
  const previous = globalThis.__piSessions;
  t.after(() => { globalThis.__piSessions = previous; });
  let questions = [{ id: "pending" }];
  const wrapper = { contextRecoveryVersion: 5, sessionId: "old-with-work", inner: { pendingMessageCount: 0 },
    start() {}, isAlive: () => true, isRunning: () => false, getPendingUiRequests: () => questions,
    destroy: () => assert.fail("hot reload discarded accepted work") };
  globalThis.__piSessions = new Map([[wrapper.sessionId, wrapper]]);
  assert.equal(await getOrStartRpcSession(wrapper.sessionId), wrapper);
  questions = [];
  wrapper.inner.pendingMessageCount = 1;
  assert.equal(await getOrStartRpcSession(wrapper.sessionId), wrapper);
});

test("shutdown clears a plugin's captured-ctx timer before SDK invalidation and blocks reopening", async (t) => {
  const { ExtensionRunner, createExtensionRuntime } = await import("@earendil-works/pi-coding-agent");
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-shutdown-"));
  const id = "shutdown-test";
  const order = [];
  const staleErrors = [];
  let timer;
  let captured;
  let releaseShutdown;
  const shutdownGate = new Promise((resolve) => { releaseShutdown = resolve; });
  const extension = {
    path: "test-timer-extension",
    handlers: new Map([
      ["session_start", [(_event, ctx) => {
        captured = ctx;
        timer = setInterval(() => {
          try { void captured.model; }
          catch (error) { staleErrors.push(error.message); }
        }, 5);
      }]],
      ["session_shutdown", [async (event, ctx) => {
        assert.equal(event.reason, "quit");
        clearInterval(timer);
        order.push("shutdown");
        await shutdownGate;
        void ctx.model;
        order.push("cleanup-done");
      }]],
    ]),
  };
  const manager = { getCwd: () => cwd };
  const runner = new ExtensionRunner([extension], createExtensionRuntime(), cwd, manager, {});
  await runner.emit({ type: "session_start", reason: "startup" });
  const wrapper = new AgentSessionWrapper({
    sessionId: id, sessionFile: join(cwd, "session.jsonl"), sessionManager: manager,
    extensionRunner: runner,
    abortBash() { order.push("abort-bash"); },
    async abort() { order.push("abort"); },
    dispose() { order.push("dispose"); runner.invalidate(); },
  });
  getRpcSession(id); // Install the real registry's cleanup hooks.
  globalThis.__piSessions.set(id, wrapper);
  wrapper.onDestroy(() => globalThis.__piSessions.delete(id));
  t.after(async () => {
    releaseShutdown();
    await wrapper.destroy();
    clearInterval(timer);
    globalThis.__piSessions.delete(id);
    rmSync(cwd, { recursive: true, force: true });
  });
  const closing = wrapper.destroy();
  assert.equal(wrapper.destroy(), closing);
  assert.equal(wrapper.isAlive(), false);
  await assert.rejects(wrapper.send({ type: "prompt", message: "Must not write after closing" }), /Session is closing/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(order, ["abort-bash", "abort", "shutdown"]);
  // An already-unregistered closing wrapper must still stop reads/deletes
  // and a replacement writer until all extension cleanup has finished.
  let stopped = false;
  let reopened = false;
  const stop = stopRpcSession(id).then(() => { stopped = true; });
  const replacement = { isAlive: () => true, inner: {}, isRunning: () => false };
  globalThis.__piSessions.set(id, replacement);
  const reopen = getOrStartRpcSession(id).then((value) => { reopened = true; return value; });
  await Promise.resolve();
  assert.equal(stopped, false);
  assert.equal(reopened, false);
  releaseShutdown();
  await Promise.all([closing, stop]);
  assert.equal(await reopen, replacement);
  assert.deepEqual(order, ["abort-bash", "abort", "shutdown", "cleanup-done", "dispose"]);
  assert.throws(() => captured.model, /ctx is stale/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(staleErrors, []);
  assert.equal(globalThis.__piStopLocks.has(id), false);
});

test("a failed extension shutdown still disposes the writer exactly once", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-shutdown-failed-"));
  const errors = [];
  t.mock.method(console, "error", (...args) => errors.push(args));
  let disposed = 0;
  let shutdown = 0;
  const wrapper = new AgentSessionWrapper({
    sessionId: "failed-shutdown", sessionFile: join(cwd, "session.jsonl"),
    sessionManager: { getCwd: () => cwd },
    async abort() { throw new Error("abort failed"); },
    extensionRunner: { async emit() { shutdown += 1; throw new Error("cleanup failed"); } },
    dispose() { disposed += 1; },
  });
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  await Promise.all([wrapper.destroy(), wrapper.destroy()]);
  assert.equal(disposed, 1);
  assert.equal(shutdown, 1);
  assert.equal(errors.length, 2);
  assert.match(errors[0][1].message, /abort failed/);
  assert.match(errors[1][1].message, /cleanup failed/);
});

test("a stuck abort is bounded and cannot emit shutdown after the ctx was disposed", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-shutdown-timeout-"));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(console, "error", () => {});
  let releaseAbort;
  const abortGate = new Promise((resolve) => { releaseAbort = resolve; });
  let disposed = 0;
  let shutdown = 0;
  const wrapper = new AgentSessionWrapper({
    sessionId: "stuck-shutdown", sessionFile: join(cwd, "session.jsonl"),
    sessionManager: { getCwd: () => cwd },
    abort: () => abortGate,
    extensionRunner: { async emit() { shutdown += 1; } },
    dispose() { disposed += 1; },
  });
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const closing = wrapper.destroy();
  t.mock.timers.tick(5_000);
  await closing;
  assert.equal(disposed, 1);
  releaseAbort();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(shutdown, 0);
});

test("ordinary idle prompts reload changed instructions and active turns are left intact", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-instruction-reload-"));
  const path = join(cwd, "AGENTS.md");
  writeFileSync(path, "Initial rules");
  let loaded = "Initial rules";
  let reloads = 0;
  const seen = [];
  const inner = {
    sessionId: "instruction-reload", sessionManager: { getCwd: () => cwd },
    isStreaming: false,
    extensionRunner: { setUIContext() {} },
    async reload() { reloads += 1; loaded = readFileSync(path, "utf8"); },
    async prompt() { seen.push(loaded); },
    dispose() {},
  };
  const wrapper = new AgentSessionWrapper(inner);
  t.after(async () => { await wrapper.destroy(); rmSync(cwd, { recursive: true, force: true }); });
  await wrapper.send({ type: "prompt", message: "First" });
  assert.equal(reloads, 0);
  writeFileSync(path, "Updated project rules");
  assert.equal(wrapper.resourcesChanged, true);
  await wrapper.send({ type: "prompt", message: "Use new rules" });
  assert.equal(reloads, 1);
  assert.equal(wrapper.resourcesChanged, false);
  assert.equal(seen.at(-1), "Updated project rules");
  inner.isStreaming = true;
  writeFileSync(path, "Rules saved during a running turn");
  await wrapper.send({ type: "prompt", message: "Queued", streamingBehavior: "steer" });
  assert.equal(reloads, 1);
  assert.equal(seen.at(-1), "Updated project rules");
  inner.isStreaming = false;
  await wrapper.send({ type: "prompt", message: "Next idle prompt" });
  assert.equal(reloads, 2);
  assert.equal(seen.at(-1), "Rules saved during a running turn");
});

// Dev-task auto-advance wakes (lib/dev-tasks-wake.ts) are marked with this process-local symbol.
const WAKE = Symbol.for("pi-web.dev-task-wake");
function wakeInner(cwd, sessionId) {
  const prompts = [];
  let finish;
  const inner = {
    sessionId, sessionManager: { getCwd: () => cwd }, isStreaming: false,
    extensionRunner: { setUIContext() {} }, async reload() {}, dispose() {},
    async prompt(message, options = {}) {
      prompts.push({ message, streamingBehavior: options.streamingBehavior });
      if (inner.isStreaming) {
        if (!options.streamingBehavior) throw new Error("Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.");
        return; // queued
      }
      inner.isStreaming = true;
      await new Promise((resolve) => { finish = resolve; });
      inner.isStreaming = false;
    },
  };
  return { inner, prompts, finish: () => finish?.() };
}
// Wall-clock waits for the wrapper to react to a fake session: generous, because a busy machine (a browser, other test files) made 5 ms and 30 ms flaky.
const tick = () => new Promise((resolve) => setTimeout(resolve, 25));

test("a user prompt racing a wake is queued behind it; both survive and the wake reports its own sequence", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-wrapper-wake-"));
  const fake = wakeInner(cwd, "wake-race");
  const wrapper = new AgentSessionWrapper(fake.inner);
  t.after(async () => { await wrapper.destroy(); rmSync(cwd, { recursive: true, force: true }); });
  const events = [];
  wrapper.onEvent((event) => events.push(event));
  const sent = await wrapper.send({ type: "prompt", message: "【自动推进】wake", streamingBehavior: "followUp", [WAKE]: true });
  assert.equal(typeof sent.promptSequence, "number");
  await tick();
  assert.equal(wrapper.wakeState(), "streaming");
  // The browser believed the chat idle and sent a plain prompt.
  assert.equal(await wrapper.send({ type: "prompt", message: "user question" }), null);
  await tick();
  assert.deepEqual(fake.prompts.map((item) => [item.message, item.streamingBehavior]), [["【自动推进】wake", "followUp"], ["user question", "followUp"]]);
  assert.equal(events.filter((event) => event.type === "prompt_error").length, 0);
  fake.finish();
  await tick();
  assert.deepEqual(events.filter((event) => event.type === "prompt_done").map((event) => event.promptSequence), [sent.promptSequence]);
  assert.equal(wrapper.wakeState(), "idle");
});

test("a wake prompt never clears the pending-reply reminder; the user's own prompt does", async (t) => {
  const notifications = createRequire(import.meta.url)("../server/notifications.cjs");
  const cwd = mkdtempSync(join(tmpdir(), "pi-wrapper-wake-reply-"));
  const fake = wakeInner(cwd, "wake-reply");
  const wrapper = new AgentSessionWrapper(fake.inner);
  t.after(async () => { await wrapper.destroy(); rmSync(cwd, { recursive: true, force: true }); });
  notifications.add({ kind: "pi", event: "completed", targetId: "wake-reply", cwd, title: "t", detail: "确认吗？", replyPending: true });
  const pending = () => notifications.list().some((entry) => entry.targetId === "wake-reply" && entry.replyPending);
  assert.equal(pending(), true);
  await wrapper.send({ type: "prompt", message: "【自动推进】wake", streamingBehavior: "followUp", [WAKE]: true });
  await tick();
  assert.equal(pending(), true);
  fake.finish();
  await tick();
  const replyToNotice = notifications.list().find(n => n.targetId === "wake-reply" && n.replyPending).id;
  await assert.rejects(wrapper.send({ type: "prompt", message: "old", replyToNotice: "expired" }), /no longer pending/);
  await wrapper.send({ type: "prompt", message: "yes", replyToNotice });
  assert.equal(pending(), false);
  await assert.rejects(wrapper.send({ type: "prompt", message: "again", replyToNotice }), /no longer pending/);
  await tick();
  fake.finish();
});

test("the wrapper reports the user's Stop and ordinary prompts (not wakes) to the wake dispatcher", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-wrapper-wake-actions-"));
  const fake = wakeInner(cwd, "wake-actions");
  fake.inner.abort = async () => { fake.finish(); };
  fake.inner.steer = async () => {};
  fake.inner.followUp = async () => {};
  const wrapper = new AgentSessionWrapper(fake.inner);
  const previous = globalThis.__piDevTaskWakes;
  const actions = [];
  globalThis.__piDevTaskWakes = { userAction: (sessionId, kind) => actions.push([sessionId, kind]) };
  t.after(async () => { globalThis.__piDevTaskWakes = previous; await wrapper.destroy(); rmSync(cwd, { recursive: true, force: true }); });
  await wrapper.send({ type: "prompt", message: "【自动推进】wake", streamingBehavior: "followUp", [WAKE]: true });
  await tick();
  assert.deepEqual(actions, []);
  await wrapper.send({ type: "abort" });
  await wrapper.send({ type: "prompt", message: "go on" });
  await tick();
  await wrapper.send({ type: "steer", message: "also this" });
  await wrapper.send({ type: "follow_up", message: "and then" });
  assert.deepEqual(actions, [["wake-actions", "abort"], ["wake-actions", "prompt"], ["wake-actions", "prompt"], ["wake-actions", "prompt"]]);
  fake.finish();
});

test("a queued wake's failure carries its own sequence and leaves the running prompt's state alone", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-wrapper-wake-error-"));
  const fake = wakeInner(cwd, "wake-error");
  const wrapper = new AgentSessionWrapper(fake.inner);
  t.after(async () => { await wrapper.destroy(); rmSync(cwd, { recursive: true, force: true }); });
  const events = [];
  wrapper.onEvent((event) => events.push(event));
  await wrapper.send({ type: "prompt", message: "running" });
  await tick();
  const original = fake.inner.prompt;
  fake.inner.prompt = async () => { throw new Error("input handler failed"); };
  const sent = await wrapper.send({ type: "prompt", message: "【自动推进】wake", streamingBehavior: "followUp", [WAKE]: true });
  await tick();
  assert.deepEqual(events.filter((event) => event.type === "prompt_error").map((event) => event.promptSequence), [sent.promptSequence]);
  assert.equal(events.filter((event) => event.type === "prompt_done").length, 0, "the running prompt keeps its state");
  assert.equal(wrapper.wakeState(), "streaming");
  fake.inner.prompt = original;
  fake.finish();
});

// Final review I1: a run started by a dev-task wake posts no plain "completed" notice (and so no push);
// failures and reply hints stay; ordinary runs are unchanged.
function noticeInner(cwd, sessionId) {
  const fake = wakeInner(cwd, sessionId);
  let receive;
  Object.assign(fake.inner, {
    sessionFile: join(cwd, `${sessionId}.jsonl`),
    subscribe(listener) { receive = listener; return () => {}; },
  });
  fake.inner.sessionManager = { getCwd: () => cwd, getSessionName: () => "Notice", getEntries: () => [] };
  return { ...fake, receive: (event) => receive(event) };
}
async function runEnds(fake, last) {
  fake.receive({ type: "agent_start" });
  fake.receive({ type: "agent_end", messages: [{ role: "user", content: "x" }, last] });
  fake.receive({ type: "agent_settled" });
  fake.finish();
  await new Promise((resolve) => setTimeout(resolve, 120));
}
const said = (text) => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] });
function noticeHarness(t, sessionId) {
  const require = createRequire(import.meta.url);
  const notifications = require("../server/notifications.cjs");
  const push = require("../server/web-push.cjs");
  const pushed = [];
  t.mock.method(push, "send", async (entry) => { pushed.push(entry); });
  const cwd = mkdtempSync(join(tmpdir(), "pi-wrapper-wake-notice-"));
  const fake = noticeInner(cwd, sessionId);
  const wrapper = new AgentSessionWrapper(fake.inner);
  t.after(async () => { await wrapper.destroy(); rmSync(cwd, { recursive: true, force: true }); });
  wrapper.start();
  const of = () => notifications.list().filter((entry) => entry.targetId === sessionId);
  return { notifications, pushed, fake, wrapper, of, cwd };
}

test("I1: a run started by a wake records no completed notice and sends no push", async (t) => {
  const h = noticeHarness(t, "wake-notice-quiet");
  await h.wrapper.send({ type: "prompt", message: "【自动推进】wake", streamingBehavior: "followUp", [WAKE]: true });
  await tick();
  await runEnds(h.fake, said("Spec alpha dispatched."));
  assert.deepEqual(h.of(), []);
  assert.equal(h.pushed.filter((entry) => entry.targetId === "wake-notice-quiet").length, 0);
});

test("a progress update remains a completed notification without a reply request or input push", async (t) => {
  const h = noticeHarness(t, "progress-not-a-question");
  await h.wrapper.send({ type: "prompt", message: "progress" });
  await tick();
  await runEnds(h.fake, said("我会先核对，再请你确认合并。\n\n现在不需要你操作，可以继续试玩。"));
  assert.equal(h.of()[0]?.event, "completed");
  assert.equal(h.of()[0]?.replyPending, undefined);
  assert.equal(h.pushed.length, 1);
  assert.equal(h.pushed[0].replyPending, undefined);
});

test("I1: an ordinary run still records its completed notice and push exactly as before", async (t) => {
  const h = noticeHarness(t, "wake-notice-plain");
  await h.wrapper.send({ type: "prompt", message: "hello" });
  await tick();
  await runEnds(h.fake, said("Done."));
  const entries = h.of();
  assert.equal(entries.length, 1);
  assert.deepEqual({ kind: entries[0].kind, event: entries[0].event, title: entries[0].title, read: entries[0].read, cwd: entries[0].cwd },
    { kind: "pi", event: "completed", title: "Notice", read: false, cwd: h.cwd });
  assert.ok(entries[0].elapsedMs >= 0);
  assert.equal(entries[0].replyPending, undefined);
  assert.equal(h.pushed.filter((entry) => entry.targetId === "wake-notice-plain").length, 1);
  // An ordinary run after a wake run is not affected by the earlier wake.
  await h.wrapper.send({ type: "prompt", message: "【自动推进】wake", streamingBehavior: "followUp", [WAKE]: true });
  await tick();
  await runEnds(h.fake, said("quiet"));
  await h.wrapper.send({ type: "prompt", message: "again" });
  await tick();
  await runEnds(h.fake, said("Done again."));
  assert.equal(h.of().length, 2);
  assert.equal(h.of()[0].event, "completed");
  assert.equal(h.pushed.filter((entry) => entry.targetId === "wake-notice-plain").length, 2);
});

test("I1: a wake run keeps failed outcomes and reply-pending hints", async (t) => {
  const h = noticeHarness(t, "wake-notice-kept");
  await h.wrapper.send({ type: "prompt", message: "【自动推进】wake", streamingBehavior: "followUp", [WAKE]: true });
  await tick();
  await runEnds(h.fake, { role: "assistant", stopReason: "error", errorMessage: "429 rate limited", content: [] });
  assert.equal(h.of()[0]?.event, "failed");
  await h.wrapper.send({ type: "prompt", message: "【自动推进】wake", streamingBehavior: "followUp", [WAKE]: true });
  await tick();
  await runEnds(h.fake, said("要我现在合并 alpha 吗？请确认。"));
  assert.equal(h.of()[0]?.event, "completed");
  assert.equal(h.of()[0]?.replyPending, true);
});

test("I1: a user prompt queued into a wake's run makes it the user's run again (completed notice kept)", async (t) => {
  const h = noticeHarness(t, "wake-notice-joined");
  await h.wrapper.send({ type: "prompt", message: "【自动推进】wake", streamingBehavior: "followUp", [WAKE]: true });
  await tick();
  await h.wrapper.send({ type: "prompt", message: "user question" });
  await tick();
  await runEnds(h.fake, said("Answered."));
  assert.equal(h.of()[0]?.event, "completed");
});

test("I1: a dev-task notice stays unread when a later ordinary entry for the chat arrives", (t) => {
  const require = createRequire(import.meta.url);
  const notifications = require("../server/notifications.cjs");
  t.mock.method(require("../server/web-push.cjs"), "send", async () => {});
  const target = "dev-task-unread";
  const approval = notifications.add({ kind: "pi", event: "approval", targetId: target, cwd: "/tmp/x", title: "需要你确认", source: "dev-task" });
  const older = notifications.add({ kind: "pi", event: "completed", targetId: target, cwd: "/tmp/x", title: "first" });
  notifications.add({ kind: "pi", event: "completed", targetId: target, cwd: "/tmp/x", title: "second" });
  const byId = new Map(notifications.list().map((entry) => [entry.id, entry]));
  assert.equal(byId.get(approval.id).read, false, "the dev-task notice waits for the user");
  assert.equal(byId.get(older.id).read, true, "ordinary entries are still superseded");
});

// Final review I3(b): the wake's own user message is marked even when an input extension rewrote its text.
test("I3: the user message of a run a wake started carries the wake's sequence (symbol key, never serialized)", async (t) => {
  const h = noticeHarness(t, "wake-mark");
  const events = [];
  h.wrapper.onEvent((event) => events.push(event));
  const sent = await h.wrapper.send({ type: "prompt", message: "【自动推进】wake", streamingBehavior: "followUp", [WAKE]: true });
  await tick();
  h.fake.receive({ type: "agent_start" });
  h.fake.receive({ type: "message_end", message: { role: "user", content: "rewritten by an input extension" } });
  h.fake.receive({ type: "message_end", message: { role: "user", content: "a later user message" } });
  await runEnds(h.fake, said("ok"));
  const users = events.filter((event) => event.type === "message_end" && event.message.role === "user");
  assert.equal(users[0][WAKE], sent.promptSequence);
  assert.equal(users[1][WAKE], undefined);
  assert.equal(JSON.stringify(users[0]).includes(String(WAKE.description)), false);
  // An ordinary run's user message is never marked.
  await h.wrapper.send({ type: "prompt", message: "plain" });
  await tick();
  h.fake.receive({ type: "message_end", message: { role: "user", content: "plain" } });
  await runEnds(h.fake, said("ok"));
  assert.equal(events.filter((event) => event.type === "message_end" && event.message.role === "user").at(-1)[WAKE], undefined);
});

// Phase 4 T1: a run's wake attribution is captured when it starts, so a wake that becomes the owner
// between the user's run ending (agent_end) and its agent_settled cannot silence the user's notice.
test("T1: a user run whose settle arrives after a wake became the owner still records its completed notice", async (t) => {
  const h = noticeHarness(t, "wake-gap-user");
  await h.wrapper.send({ type: "prompt", message: "hello" });
  await tick();
  h.fake.receive({ type: "agent_start" });
  h.fake.receive({ type: "agent_end", messages: [{ role: "user", content: "hello" }, said("Done.")] });
  h.fake.finish();
  await tick();
  // The wake starts the next run before the user's run settled.
  await h.wrapper.send({ type: "prompt", message: "【自动推进】wake", streamingBehavior: "followUp", [WAKE]: true });
  await tick();
  h.fake.receive({ type: "agent_settled" });
  // Recording awaits project resolution, which can outlast a fixed delay under load.
  const deadline = Date.now() + 2000;
  while (!h.of().length && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(h.of().length, 1, "the user's run notifies");
  assert.equal(h.of()[0].event, "completed");
  // The wake's own run stays quiet.
  await runEnds(h.fake, said("wake step"));
  assert.equal(h.of().length, 1);
  assert.equal(h.pushed.filter((entry) => entry.targetId === "wake-gap-user").length, 1);
});

test("T1: a wake run that Pi retries or continues (a second agent_start before it settles) stays quiet", async (t) => {
  const h = noticeHarness(t, "wake-retry");
  await h.wrapper.send({ type: "prompt", message: "【自动推进】wake", streamingBehavior: "followUp", [WAKE]: true });
  await tick();
  h.fake.receive({ type: "agent_start" });
  h.fake.receive({ type: "agent_end", messages: [{ role: "assistant", stopReason: "error", errorMessage: "overloaded", content: [] }] });
  await runEnds(h.fake, said("wake step after retry"));
  assert.deepEqual(h.of(), []);
  // The next ordinary run notifies as before.
  await h.wrapper.send({ type: "prompt", message: "plain" });
  await tick();
  await runEnds(h.fake, said("Done."));
  assert.equal(h.of().length, 1);
});

test("T1: a wake run whose settle arrives after a user prompt started the next run stays quiet; the user's run notifies", async (t) => {
  const h = noticeHarness(t, "wake-gap-wake");
  await h.wrapper.send({ type: "prompt", message: "【自动推进】wake", streamingBehavior: "followUp", [WAKE]: true });
  await tick();
  h.fake.receive({ type: "agent_start" });
  h.fake.receive({ type: "agent_end", messages: [{ role: "user", content: "w" }, said("wake step")] });
  h.fake.finish();
  await tick();
  await h.wrapper.send({ type: "prompt", message: "user next" });
  await tick();
  h.fake.receive({ type: "agent_settled" });
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(h.of().length, 0, "the wake's run stays quiet");
  await runEnds(h.fake, said("Answered."));
  assert.equal(h.of().length, 1);
  assert.equal(h.of()[0].event, "completed");
});

test("after a save, an idle session drops removed overrides using local SDK defaults once", async t => {
  const { markModelsConfigSaved } = await jiti.import("./models-config-file.ts");
  const oldRevision = globalThis.__piModelsConfigRevision;
  t.after(() => { globalThis.__piModelsConfigRevision = oldRevision; });
  let reads = 0;
  const model = { provider: "relay", id: "custom", contextWindow: 500000, maxTokens: 1234 };
  const inner = {
    model,
    modelRuntime: {
      async refresh(options) { assert.equal(options.allowNetwork, false); reads++; },
      getModel() { return { ...model, maxTokens: 16384 }; },
    },
    async setModel(next) { this.model = next; },
  };
  let busy = true;
  const session = { inner, isAlive: () => true, isRunning: () => busy, modelConfigRevision: oldRevision ?? 0 };
  const config = { providers: { relay: { models: [{ id: "custom", contextWindow: 500000 }] } } };
  markModelsConfigSaved();
  await synchronizeModelCompat(session, config);
  assert.equal(inner.model.maxTokens, 1234);
  busy = false;
  await synchronizeModelCompat(session, config);
  await synchronizeModelCompat(session, config);
  assert.equal(inner.model.maxTokens, 16384);
  assert.equal(reads, 1);
});

test("concurrent resume requests dispatch one Pi prompt and reject stale tokens", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-resume-"));
  const fake = wakeInner(cwd, "recovered");
  const wrapper = new AgentSessionWrapper(fake.inner);
  const previous = globalThis.__piReserveInterrupted;
  t.after(async () => {
    globalThis.__piReserveInterrupted = previous;
    await wrapper.destroy();
    rmSync(cwd, { recursive: true, force: true });
  });
  let available = true;
  globalThis.__piReserveInterrupted = (kind, id, token) => {
    if (!available || kind !== "pi" || id !== "recovered" || token !== "once") return false;
    available = false;
    return accepted => { available = !accepted; };
  };
  const request = () => wrapper.send({ type: "prompt", message: "resume", resumeToken: "once" });
  const results = await Promise.allSettled([request(), request()]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  await tick();
  fake.finish();
  await tick();
  await assert.rejects(request(), /no longer available/);
});

test("a Pi prompt rejected before agent_start releases its resume reservation", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-resume-failed-"));
  const fake = wakeInner(cwd, "recovered");
  const wrapper = new AgentSessionWrapper(fake.inner);
  const previous = globalThis.__piReserveInterrupted;
  t.after(async () => {
    globalThis.__piReserveInterrupted = previous;
    await wrapper.destroy();
    rmSync(cwd, { recursive: true, force: true });
  });
  const results = [];
  globalThis.__piReserveInterrupted = () => accepted => results.push(accepted);
  fake.inner.prompt = async () => { throw new Error("start failed"); };
  await wrapper.send({ type: "prompt", message: "resume", resumeToken: "retry" });
  await tick();
  assert.deepEqual(results, [false]);
});

test("node queue receives rejection before start and acceptance on prompt completion", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-wrapper-queue-"));
  const fake = wakeInner(cwd, "queue");
  const wrapper = new AgentSessionWrapper(fake.inner);
  t.after(async () => { await wrapper.destroy(); rmSync(cwd, { recursive: true, force: true }); });
  const send = () => new Promise((resolve, reject) => {
    wrapper.send({ type:"prompt", message:"next", queueAccepted:resolve, queueRejected:reject }).catch(reject);
  });
  fake.inner.prompt = async () => { throw Error("not started"); };
  await assert.rejects(send(), /not started/);
  fake.inner.prompt = async () => {};
  await send();
});
