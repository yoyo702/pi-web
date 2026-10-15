import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { AgentSessionWrapper, synchronizeModelCompat, stopRpcSession, getOrStartRpcSession, getRpcSession } = await jiti.import("./rpc-manager.ts");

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
