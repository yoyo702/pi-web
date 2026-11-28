import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const { GET, POST } = await jiti.import("../app/api/server-memory/attribution/route.ts");
const attribution = createRequire(import.meta.url)("../server/memory-attribution.cjs");
const reactAsync = createRequire(import.meta.url)("../server/react-async-debugging.cjs");
const request = (body, extraHeaders = {}) => new Request("http://localhost/api/server-memory/attribution", {
  method: "POST", headers: { "content-type": "application/json", origin: "http://localhost", ...extraHeaders }, body,
});

test("attribution reads never start capture, collect memory or create sessions", async (t) => {
  t.mock.method(attribution, "startProfile", () => assert.fail("read started profiling"));
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map();
  t.after(() => { globalThis.__piSessions = previous; });
  const response = await GET();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const data = await response.json();
  assert.ok(data.interpretation.operations.includes("concurrent"));
  assert.ok(data.interpretation.allocations.includes("Not retaining paths"));
  assert.equal(globalThis.__piSessions.size, 0);
});

test("profiling mutations reject cross-origin requests, invalid JSON/actions and unsafe durations", async () => {
  assert.equal((await POST(request('{"action":"start"}', { origin: "https://other.example" }))).status, 403);
  assert.equal((await POST(request('{"action":"start"}', { "sec-fetch-site": "cross-site" }))).status, 403);
  assert.equal((await POST(request('{}', { "content-type": "text/plain" }))).status, 415);
  assert.equal((await POST(request('invalid'))).status, 400);
  assert.equal((await POST(request('null'))).status, 400);
  assert.equal((await POST(request('{"action":"gc"}'))).status, 400);
  assert.equal((await POST(request('{"action":"start","durationSeconds":0}'))).status, 400);
  assert.equal((await POST(request('{"action":"start","durationSeconds":"60"}'))).status, 400);
});

test("explicit capture shares one profiler, conflicts are visible and stop returns bounded results", async (t) => {
  t.after(() => attribution.stopProfile());
  const response = await POST(request('{"action":"start","durationSeconds":1}'));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).profile.active.phase, "sampling");
  assert.equal((await POST(request('{"action":"start"}'))).status, 409);
  const stopped = await POST(request('{"action":"stop"}'));
  assert.equal(stopped.status, 200);
  const data = await stopped.json();
  assert.equal(data.profile.active, null);
  assert.ok(data.profile.last.topAllocations.length <= 100);
  assert.ok(data.profile.last.topFiles.length <= 50);
  assert.equal(stopped.headers.get("cache-control"), "no-store");
});

test("React debug release requires same-origin JSON, stays explicit and handles unavailable diagnostics", async (t) => {
  const calls = [];
  let failure = null;
  t.mock.method(reactAsync, "inspect", async (options) => {
    if (failure) throw failure;
    calls.push(options);
    return { installed: true, hooks: [] };
  });
  const body = JSON.stringify({ action: "release_react_async_debug" });
  assert.equal((await POST(request(body, { origin: "https://other.example" }))).status, 403);
  assert.equal((await POST(request(body, { "sec-fetch-site": "cross-site" }))).status, 403);
  assert.equal((await POST(request(body, { "content-type": "text/plain" }))).status, 415);
  await GET();
  assert.deepEqual(calls, []);
  const inspected = await GET(new Request("http://localhost/api/server-memory/attribution?reactAsync=1"));
  assert.equal(inspected.status, 200);
  assert.deepEqual(calls, [undefined]);
  const released = await POST(request(body));
  assert.equal(released.status, 200);
  assert.equal(released.headers.get("cache-control"), "no-store");
  assert.deepEqual(calls, [undefined, { release: true }]);
  failure = new Error("private implementation details");
  for (const response of [await GET(new Request("http://localhost/api/server-memory/attribution?reactAsync=1")),
    await POST(request(JSON.stringify({ action: "release_react_async_debug" })))]) {
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "React async diagnostics unavailable" });
  }
  failure = Object.assign(new Error("busy"), { status: 409 });
  assert.equal((await POST(request(body))).status, 409);
});
