import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { readSessionJson } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./session-read.ts");

test("session reads bypass HTTP caches and preserve response data", async (t) => {
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "/api/sessions/example");
    assert.equal(options.cache, "no-store");
    assert.ok(options.signal instanceof AbortSignal);
    return Response.json({ context: { messages: ["latest"] } });
  });
  assert.deepEqual(await readSessionJson("/api/sessions/example"), { context: { messages: ["latest"] } });
});

for (const phase of ["headers", "body"]) test(`a stalled ${phase} read times out and permits a subsequent sync`, async (t) => {
  let signal;
  t.mock.method(globalThis, "fetch", async (_, options) => {
    signal = options.signal;
    if (phase === "headers") return new Promise(() => {});
    return { ok: true, json: () => new Promise(() => {}) };
  });
  await assert.rejects(readSessionJson("/stalled", undefined, 20), /sync timed out/);
  assert.equal(signal.aborted, true);
  globalThis.fetch.mock.mockImplementation(async () => Response.json({ latest: true }));
  assert.deepEqual(await readSessionJson("/recovered"), { latest: true });
});

test("superseding a read cancels it even if the old transport ignores abort", async (t) => {
  let finish;
  t.mock.method(globalThis, "fetch", () => new Promise((resolve) => { finish = resolve; }));
  const controller = new AbortController();
  const pending = readSessionJson("/old", controller.signal);
  await Promise.resolve();
  controller.abort(new Error("Superseded"));
  await assert.rejects(pending, /Superseded/);
  finish(Response.json({ stale: true }));
  globalThis.fetch.mock.mockImplementation(async () => Response.json({ latest: true }));
  assert.deepEqual(await readSessionJson("/new"), { latest: true });
});

test("an already cancelled read never invokes fetch and HTTP failures remain explicit", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(readSessionJson("/cancelled", controller.signal), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(readSessionJson("/unavailable"), /HTTP 503/);
});

test("session reads retain timeout and cancellation errors on Safari without AbortSignal reason or throwIfAborted", async (t) => {
  for (const key of ["reason", "throwIfAborted"]) {
    const descriptor = Object.getOwnPropertyDescriptor(AbortSignal.prototype, key);
    Object.defineProperty(AbortSignal.prototype, key, { configurable: true, value: undefined });
    t.after(() => Object.defineProperty(AbortSignal.prototype, key, descriptor));
  }
  t.mock.method(globalThis, "fetch", () => new Promise(() => {}));
  await assert.rejects(readSessionJson("/stalled", undefined, 20), /sync timed out/);
  const controller = new AbortController();
  const pending = readSessionJson("/cancelled", controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
});
