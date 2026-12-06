import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const store = await createJiti(import.meta.url).import("./dev-tasks-last-result.ts");

test("keeps the latest control result per task and notifies subscribers", () => {
  let calls = 0;
  const stop = store.subscribeTaskResults(() => { calls++; });
  store.recordTaskResult("t1", "任务已取消。");
  assert.equal(store.taskResult("t1"), "任务已取消。");
  assert.equal(store.taskResult("t2"), null);
  store.recordTaskResult("t1", "已撤回");
  assert.equal(store.taskResult("t1"), "已撤回");
  store.clearTaskResult("t1");
  assert.equal(store.taskResult("t1"), null);
  assert.equal(calls, 3);
  stop();
  store.recordTaskResult("t1", "x");
  assert.equal(calls, 3);
  store.clearTaskResult("t1");
});

test("is bounded to the newest results", () => {
  for (let index = 0; index < store.MAX_TASK_RESULTS + 5; index++) store.recordTaskResult(`k${index}`, String(index));
  assert.equal(store.taskResult("k0"), null);
  assert.equal(store.taskResult(`k${store.MAX_TASK_RESULTS + 4}`), String(store.MAX_TASK_RESULTS + 4));
  // Recording again moves an entry to the newest position.
  store.recordTaskResult("k5", "again");
  for (let index = 0; index < store.MAX_TASK_RESULTS - 1; index++) store.recordTaskResult(`n${index}`, "n");
  assert.equal(store.taskResult("k5"), "again");
});
