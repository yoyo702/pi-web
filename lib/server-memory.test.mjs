import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { fileURLToPath } from "node:url";

const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const { memoryFromRefusal, readServerMemory, SERVER_MEMORY_EVENT } = await jiti.import("./server-memory.ts");
const { sendAgentCommand } = await jiti.import("./agent-client.ts");
const { createWorkspaceStatusStore } = await jiti.import("./workspace-status-store.ts");
const { GET, POST } = await jiti.import("../app/api/server-memory/route.ts");

test("memory refusals from old and new servers produce validated banner state", () => {
  assert.equal(memoryFromRefusal({ error: "HTTP 503" }), null);
  assert.equal(readServerMemory({ heapUsedMB: -1, heapLimitMB: 100, sampledAt: 1, acceptingNewWork: false }), null);
  const legacy = memoryFromRefusal({ error: "Server memory pressure: 7618 / 8384 MiB heap. New work is temporarily paused" });
  assert.equal(legacy.heapUsedMB, 7618);
  assert.equal(legacy.acceptingNewWork, false);
  const memory = { heapUsedMB: 95, heapLimitMB: 100, sampledAt: 1, acceptingNewWork: false };
  assert.deepEqual(memoryFromRefusal({ code: "server_memory_pressure", memory }), memory);
});

test("a refused send publishes the memory state before rejecting, independently of transient notices", async (t) => {
  const oldWindow = globalThis.window;
  globalThis.window = new EventTarget();
  t.after(() => { if (oldWindow === undefined) delete globalThis.window; else globalThis.window = oldWindow; });
  const events = [];
  window.addEventListener(SERVER_MEMORY_EVENT, (event) => events.push(event.detail));
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: "Server memory pressure: 95 / 100 MiB heap" }, { status: 503 }));
  await assert.rejects(sendAgentCommand("session", { type: "prompt", message: "Keep the draft" }), /memory pressure/);
  assert.equal(events.length, 1);
  assert.equal(events[0].acceptingNewWork, false);
});

test("pushed memory recovery replaces pressure without starting or retrying a task", () => {
  const store = createWorkspaceStatusStore();
  store.apply({ type: "server_memory", memory: { heapUsedMB: 95, heapLimitMB: 100, sampledAt: 1, acceptingNewWork: false } });
  assert.equal(store.getSnapshot().serverMemory.acceptingNewWork, false);
  store.apply({ type: "server_memory", memory: { heapUsedMB: 40, heapLimitMB: 100, sampledAt: 2, acceptingNewWork: true } });
  assert.equal(store.getSnapshot().serverMemory.acceptingNewWork, true);
  store.apply({ type: "server_memory", memory: { invalid: true } });
  assert.equal(store.getSnapshot().serverMemory.heapUsedMB, 40);
});

test("memory endpoints stay available without a Pi runtime and reject cross-origin cleanup", async (t) => {
  const sessions = globalThis.__piSessions;
  globalThis.__piSessions = new Map();
  t.after(() => { globalThis.__piSessions = sessions; });
  const response = await GET();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.ok(readServerMemory((await response.json()).memory));
  const crossOrigin = await POST(new Request("http://localhost/api/server-memory", { method: "POST", headers: { origin: "https://other.example", "content-type": "application/json" }, body: "{}" }));
  assert.equal(crossOrigin.status, 403);
  const wrongContent = await POST(new Request("http://localhost/api/server-memory", { method: "POST" }));
  assert.equal(wrongContent.status, 415);
  const pressure = globalThis.__piWebMemoryPressure;
  let calls = 0;
  t.mock.method(pressure, "reclaimNow", async () => { calls++; });
  const reclaimed = await POST(new Request("http://localhost/api/server-memory", { method: "POST", headers: { origin: "http://localhost", "content-type": "application/json" }, body: "{}" }));
  assert.equal(reclaimed.status, 200);
  assert.equal(calls, 1);
  assert.equal(globalThis.__piSessions.size, 0);
});

test("opt-in V8 diagnostics are bounded counters and do not load or reclaim a session", async (t) => {
  const sessions = globalThis.__piSessions;
  const marker = { isRunning: () => false };
  globalThis.__piSessions = new Map([["private-session", marker]]);
  t.after(() => { globalThis.__piSessions = sessions; });
  t.mock.method(globalThis.__piWebMemoryPressure, "reclaimNow", () => assert.fail("diagnosis must not collect or dispose"));
  assert.equal((await (await GET()).json()).diagnostics, undefined);
  const response = await GET(new Request("http://localhost/api/server-memory?diagnostics=1"));
  const data = await response.json();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.ok(data.diagnostics.current.oldSpaceMB > 0);
  assert.ok(data.diagnostics.current.codeMB > 0);
  assert.ok(data.diagnostics.current.nativeContexts > 0);
  assert.ok(data.diagnostics.current.loadedModules >= data.diagnostics.current.loadedNextBuildModules);
  assert.ok(JSON.stringify(data).length < 8192);
  assert.doesNotMatch(JSON.stringify(data), /private-session|"(?:sessionFile|systemPrompt)"/);
  assert.equal(globalThis.__piSessions.get("private-session"), marker);
});
