import assert from "node:assert/strict";
import test from "node:test";
import { pollHubTasks } from "./hub-task-poll.ts";

test("task polling keeps one timer, pauses in background and aborts outdated requests", async t => {
  const timers = new Map();
  let counter = 0;
  const page = new EventTarget();
  const browser = new EventTarget();
  browser.setTimeout = (fn, delay) => {
    assert.equal(delay, 15000);
    timers.set(++counter, fn);
    return counter;
  };
  const previous = { document: globalThis.document, window: globalThis.window };
  Object.assign(globalThis, { document: page, window: browser });
  t.after(() => Object.assign(globalThis, previous));
  t.mock.method(globalThis, "clearTimeout", id => timers.delete(id));
  const requests = [];
  const visibility = hidden => {
    page.hidden = hidden;
    page.dispatchEvent(new Event("visibilitychange"));
  };
  page.hidden = true;
  const stop = pollHubTasks(async signal => { requests.push(signal); });
  assert.equal(requests.length, 0);
  visibility(false);
  await Promise.resolve();
  for (let i = 0; i < 500; i++) {
    assert.equal(timers.size, 1);
    const [id, refresh] = timers.entries().next().value;
    timers.delete(id);
    await refresh();
  }
  assert.equal(requests.length, 501);
  visibility(true);
  assert.equal(timers.size, 0);
  visibility(false);
  assert.equal(requests.length, 502);
  browser.dispatchEvent(new Event("online"));
  assert.equal(requests[501].aborted, true);
  assert.equal(requests.length, 503);
  stop();
  await Promise.resolve();
  assert.equal(requests[502].aborted, true);
  assert.equal(timers.size, 0);
  visibility(false);
  assert.equal(requests.length, 503);
});
