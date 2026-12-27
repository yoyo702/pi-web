import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { fileURLToPath } from "node:url";
import { scoped, voiceChange, toggleFavorite } from "./hub-voice-preferences.ts";
const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const { watchTasks, refreshTasks } = await jiti.import("./hub-task-store.ts");
const launch = await jiti.import("./hub-launch-service.ts");
const machines = ["a", "b"].map((id) => ({
  id,
  name: id,
  connection: "online",
  projects: [{ cwd: "/repo", projectRoot: "/repo", label: "repo" }],
}));

test("offline and missing launch targets never fall back to another machine or project", () => {
  assert.equal(launch.initialJob(machines, "b", JSON.stringify(["b", "/missing"])).key, "");
  assert.equal(
    launch.initialJob([machines[0], { ...machines[1], connection: "offline" }], "b", JSON.stringify(["b", "/repo"])).key,
    "",
  );
  assert.equal(launch.initialJob([machines[0]], "", JSON.stringify(["b", "/repo"])).key, "");
  assert.equal(launch.initialJob(machines, "b", JSON.stringify(["b", "/repo"])).key, launch.destinations(machines)[1].key);
});

test("partial launch keeps failed task and prevents silent retries without losing other drafts", async (t) => {
  const storage = new Map();
  const old = globalThis.sessionStorage;
  globalThis.sessionStorage = {
    setItem: (k, v) => storage.set(k, v),
    removeItem: (k) => storage.delete(k),
    getItem: (k) => storage.get(k),
  };
  t.after(() => {
    globalThis.sessionStorage = old;
  });
  const destinations = launch.destinations(machines);
  const rows = destinations.map(({ key }, i) => ({ key, text: "job" + i, kind: i ? "claude" : "codex" }));
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push([url, JSON.parse(options.body).text]);
    if (requests.length === 2) throw Error("timeout");
    return Response.json({ threadId: "one", sessionId: "two" });
  });
  await launch.submitJobs(rows, destinations);
  const failed = launch.getDraft();
  assert.deepEqual(failed, [{ ...rows[1], unconfirmed: true }]);
  assert.deepEqual(JSON.parse([...storage.values()][0]), failed);
  await launch.submitJobs(failed, [destinations[1]]);
  assert.equal(requests.length, 2);
  await launch.submitJobs(rows, destinations, 1);
  assert.deepEqual(launch.getDraft(), [rows[0]]);
  assert.deepEqual(
    requests.map((r) => r[1]),
    ["job0", "job1", "job1"],
  );
  launch.edit([]);
  assert.equal(storage.size, 0);
});

test("one machine snapshot feeds all task subscribers, including refresh and teardown", async (t) => {
  const old = { document: globalThis.document, window: globalThis.window };
  const win = Object.assign(new EventTarget(), { setTimeout });
  Object.assign(globalThis, { document: new EventTarget(), window: win });
  const stops = [];
  t.after(() => {
    stops.forEach((stop) => stop());
    Object.assign(globalThis, old);
  });
  const signals = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    if (url.endsWith("running?tasks=1")) signals.push(opts.signal);
    return Response.json({ messages: [], projects: [] });
  });
  const calls = [];
  for (let i = 0; i < 3; i++) stops.push(watchTasks("a", (data) => calls.push(data)));
  await new Promise((r) => setImmediate(r));
  assert.equal(signals.length, 1);
  assert.equal(calls.length, 3);
  assert.ok(calls[0]?.rows);
  stops.pop()();
  refreshTasks("a");
  await new Promise((r) => setImmediate(r));
  assert.equal(signals.length, 2);
  assert.equal(calls.length, 5);
  stops.pop()();
  assert.equal(signals[1].aborted, false);
  stops.pop()();
  assert.equal(signals[1].aborted, true);
});

test("project voice inherits machine and global preferences after overrides are cleared", () => {
  let p = { voices: { approval: "default" }, volume: 60, muted: [] };
  function update(key, value) {
    p = { ...p, ...voiceChange(p, key, "approval", value) };
  }
  update("m:a", "machine");
  update("p:hash", "project");
  assert.equal(scoped(p, "a", "hash").voices.approval, "project");
  update("p:hash", "");
  assert.equal(scoped(p, "a", "hash").voices.approval, "machine");
  update("m:a", "");
  assert.equal(scoped(p, "a", "hash").voices.approval, "default");
  assert.deepEqual(p.overrides, {});
  assert.deepEqual(toggleFavorite(toggleFavorite([], "phrase"), "phrase"), []);
});
