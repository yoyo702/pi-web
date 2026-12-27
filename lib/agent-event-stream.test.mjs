import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const { GET } = await jiti.import("../app/api/agent/[id]/events/route.ts");
const { GET: workspaceSnapshot } = await jiti.import("../app/api/agent/running/route.ts");

test("workspace reconciliation reads status without starting a Pi runtime", async () => {
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map([["active", { isRunning: () => true, sessionId: "active" }]]);
  try {
    const response = await workspaceSnapshot();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const { messages } = await response.json();
    assert.deepEqual(messages.find((message) => message.type === "running"), { type: "running", runningSessionIds: ["active"] });
    assert.ok(messages.some((message) => message.type === "projects"));
    assert.equal(globalThis.__piSessions.size, 1);
  } finally { globalThis.__piSessions = previous; }
});

test("an SSE cold-start refusal exposes memory pressure as JSON with a retry interval", async () => {
  const previous = globalThis.__piSessions;
  const originalUsage = process.memoryUsage;
  globalThis.__piSessions = new Map();
  try {
    process.memoryUsage = () => ({ ...originalUsage(), heapUsed: Number.MAX_SAFE_INTEGER });
    // The guard runs before resolving/scanning any real user's session files.
    const response = await GET(new Request("http://localhost/api/agent/cold-memory/events"), { params: Promise.resolve({ id: "cold-memory" }) });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("retry-after"), "5");
    assert.match((await response.json()).error, /memory.*pressure/);
  } finally { process.memoryUsage = originalUsage; globalThis.__piSessions = previous; }
});

test("idle memory cleanup tells readers to retain displayed history without an immediate reload", async (t) => {
  const previous = globalThis.__piSessions;
  let destroyListener;
  const session = {
    sessionId: "idle-memory", inner: {}, isAlive: () => true, isRunning: () => false,
    releasedForMemoryPressure: true,
    onEvent() { return () => {}; },
    onDestroy(callback) { destroyListener = callback; return () => {}; },
    getPendingUiRequests: () => [],
  };
  globalThis.__piSessions = new Map([[session.sessionId, session]]);
  const controller = new AbortController();
  t.after(() => { controller.abort(); globalThis.__piSessions = previous; });
  const response = await GET(new Request("http://localhost/api/agent/idle-memory/events", { signal: controller.signal }), { params: Promise.resolve({ id: session.sessionId }) });
  destroyListener();
  const frames = (await response.text()).trim().split("\n\n").map((frame) => JSON.parse(frame.slice(6)));
  assert.deepEqual(frames.at(-1), { type: "session_closed", sessionId: session.sessionId, reason: "memory_pressure" });
});

test("a real agent SSE route releases slow-client subscriptions without stopping the background session", async (t) => {
  const previous = globalThis.__piSessions;
  const listeners = new Set();
  const destroyListeners = new Set();
  let aborted = false;
  const session = {
    sessionId: "sse-memory-test", inner: {}, isAlive: () => true, isRunning: () => true,
    onEvent(callback) { listeners.add(callback); return () => listeners.delete(callback); },
    onDestroy(callback) { destroyListeners.add(callback); return () => destroyListeners.delete(callback); },
    getPendingUiRequests: () => [],
    abort() { aborted = true; },
  };
  globalThis.__piSessions = new Map([[session.sessionId, session]]);
  const controller = new AbortController();
  t.after(() => { controller.abort(); globalThis.__piSessions = previous; });
  const response = await GET(new Request("http://localhost/api/agent/sse-memory-test/events", { signal: controller.signal }), { params: Promise.resolve({ id: session.sessionId }) });
  assert.equal(response.status, 200);
  assert.equal(listeners.size, 1);
  const reader = response.body.getReader();
  for (let i = 0; i < 1000; i++) {
    for (const listener of [...listeners]) listener({ type: "tool_execution_end", output: "x".repeat(32768) });
  }
  assert.equal(listeners.size, 0);
  assert.equal(destroyListeners.size, 0);
  assert.equal(aborted, false);
  assert.equal(session.isRunning(), true);
  await assert.rejects(reader.read(), /stopped reading/);
});

test("Inbox stop only targets a matching live Pi turn and never creates a session", async t=>{
  const { POST }=await jiti.import("../app/api/agent/[id]/route.ts");
  const old=globalThis.__piSessions;
  t.after(()=>{globalThis.__piSessions=old;});
  const calls=[];
  globalThis.__piSessions=new Map([["active",{isAlive:()=>true,taskProgress:()=>({stopToken:"now"}),send:cmd=>calls.push(cmd)}]]);
  const stop=(id,stopToken)=>POST(new Request("http://localhost/api/agent/"+id,{method:"POST",body:JSON.stringify({type:"abort_turn",stopToken})}),{params:Promise.resolve({id})});
  assert.equal((await stop("missing","now")).status,409);
  assert.equal((await stop("active","old")).status,409);
  assert.equal(calls.length,0);
  assert.equal((await stop("active","now")).status,200);
  assert.deepEqual(calls,[{type:"abort"}]);
  assert.equal(globalThis.__piSessions.size,1);
});
