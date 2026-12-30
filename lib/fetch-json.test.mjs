import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
const { fetchJsonWithTimeout } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./fetch-json.ts");

test("framework HTML errors retain the HTTP status without leaking HTML or the query", async t => {
  t.mock.method(globalThis,"fetch",async()=>new Response("<!DOCTYPE html>private",{status:500,headers:{"content-type":"text/html; charset=utf-8"}}));
  await assert.rejects(fetchJsonWithTimeout("/api/sessions?cwd=private"), {message:"HTTP 500 · /api/sessions · HTML"});
});

function withoutModernAbort(t) {
  for (const [target, key] of [[AbortSignal, "any"], [AbortSignal, "timeout"], [AbortSignal.prototype, "throwIfAborted"], [AbortSignal.prototype, "reason"]]) {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, value: undefined });
    t.after(() => { if (descriptor) Object.defineProperty(target, key, descriptor); else delete target[key]; });
  }
}
test("JSON fetches work without modern AbortSignal helpers and preserve error bodies and POST options", async (t) => {
  withoutModernAbort(t);
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "/memory"); assert.equal(init.method, "POST"); assert.equal(init.body, "{}");
    assert.equal(init.cache, "no-store"); assert.equal(init.headers["Content-Type"], "application/json");
    return Response.json({ memory: { heapUsedMB: 50 }, error: "Unavailable" }, { status: 503 });
  });
  const { response, body } = await fetchJsonWithTimeout("/memory", { method: "POST", body: "{}", cache: "no-store", headers: { "Content-Type": "application/json" } });
  assert.equal(response.status, 503); assert.equal(body.error, "Unavailable");
});
for (const phase of ["headers", "body"]) test(`legacy-browser ${phase} reception times out even when transport ignores abort`, async (t) => {
  withoutModernAbort(t);
  let signal;
  t.mock.method(globalThis, "fetch", async (_, init) => {
    signal = init.signal;
    if (phase === "headers") return new Promise(() => {});
    return { json: () => new Promise(() => {}) };
  });
  await assert.rejects(fetchJsonWithTimeout("/stalled", {}, 20), /timed out/);
  assert.equal(signal.aborted, true);
});
test("closing a legacy-browser read cancels it, ignores late JSON and cleans parent listeners", async (t) => {
  withoutModernAbort(t);
  let finish;
  t.mock.method(globalThis, "fetch", async () => ({ json: () => new Promise((resolve) => { finish = resolve; }) }));
  const controller = new AbortController();
  const remove = t.mock.method(controller.signal, "removeEventListener");
  const pending = fetchJsonWithTimeout("/diagnostics", { signal: controller.signal });
  while (!finish) await Promise.resolve();
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  finish({ stale: true });
  assert.equal(remove.mock.callCount(), 1);
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ current: true }));
  await assert.rejects(fetchJsonWithTimeout("/already-cancelled", { signal: controller.signal }), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 0);
});
