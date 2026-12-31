import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const { ABORT_SIGNAL_POLYFILL } = await jiti.import("./abort-signal-polyfill.ts");

test("old browsers get AbortSignal.timeout, any and throwIfAborted, and newer ones keep their own", async (t) => {
  const saved = { timeout: AbortSignal.timeout, any: AbortSignal.any, throwIfAborted: AbortSignal.prototype.throwIfAborted };
  t.after(() => { AbortSignal.timeout = saved.timeout; AbortSignal.any = saved.any; AbortSignal.prototype.throwIfAborted = saved.throwIfAborted; });
  delete AbortSignal.timeout; delete AbortSignal.any; delete AbortSignal.prototype.throwIfAborted;
  vm.runInThisContext(`var window = globalThis;\n${ABORT_SIGNAL_POLYFILL}`);

  const timed = AbortSignal.timeout(10);
  assert.equal(timed.aborted, false);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(timed.aborted, true);
  assert.equal(timed.reason.name, "TimeoutError");
  assert.throws(() => timed.throwIfAborted(), { name: "TimeoutError" });

  const first = new AbortController(), second = new AbortController(), both = AbortSignal.any([first.signal, second.signal]);
  assert.equal(both.aborted, false);
  second.abort("gone");
  assert.equal(both.reason, "gone");
  assert.equal(AbortSignal.any([AbortSignal.any([timed])]).aborted, true);
  assert.doesNotThrow(() => new AbortController().signal.throwIfAborted());

  // Where they exist, nothing is replaced.
  const own = () => "own";
  AbortSignal.timeout = own;
  vm.runInThisContext(`var window = globalThis;\n${ABORT_SIGNAL_POLYFILL}`);
  assert.equal(AbortSignal.timeout, own);
});
