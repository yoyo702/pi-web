import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createWorkspaceStatusRefresh } = await jiti.import("./workspace-status-refresh.ts");
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("oversized workspace hints recover state without overwriting newer pushes", async () => {
  let respond;
  let calls = 0;
  const received = [];
  const refresh = createWorkspaceStatusRefresh({
    fetch: async (_url, init) => {
      calls++;
      assert.equal(init.cache, "no-store");
      return new Promise((resolve) => { respond = (messages) => resolve(Response.json({ messages })); });
    },
    onMessage: (message) => received.push(message), onFailure: () => assert.fail("refresh failed"),
  });
  refresh.receive({ type: "workspace_refresh" });
  refresh.receive({ type: "terminals", terminals: ["new push"] });
  respond([{ type: "terminals", terminals: ["old snapshot"] }, { type: "projects", catalog: { id: "shared" } }]);
  await tick();
  assert.equal(calls, 1);
  assert.deepEqual(received, [
    { type: "terminals", terminals: ["new push"] }, { type: "projects", catalog: { id: "shared" } },
  ]);
  refresh.stop();
});

test("a hint arriving during a fetch causes one follow-up, not parallel requests", async () => {
  const responses = [];
  const received = [];
  const refresh = createWorkspaceStatusRefresh({
    fetch: () => new Promise((resolve) => responses.push(resolve)),
    onMessage: (message) => received.push(message), onFailure: () => assert.fail("refresh failed"),
  });
  refresh.receive({ type: "workspace_refresh" });
  for (let i = 0; i < 100; i++) refresh.receive({ type: "workspace_refresh" });
  assert.equal(responses.length, 1);
  responses[0](Response.json({ messages: [{ type: "running", runningSessionIds: ["stale"] }] }));
  await tick();
  assert.equal(responses.length, 2);
  assert.equal(received.length, 0);
  responses[1](Response.json({ messages: [{ type: "running", runningSessionIds: ["latest"] }] }));
  await tick();
  assert.deepEqual(received, [{ type: "running", runningSessionIds: ["latest"] }]);
  refresh.stop();
});

test("disconnect aborts refresh, discards late results, and does not reconnect a released consumer", async () => {
  let respond, signal;
  const refresh = createWorkspaceStatusRefresh({
    fetch: (_url, init) => { signal = init.signal; return new Promise((resolve) => { respond = resolve; }); },
    onMessage: () => assert.fail("disconnected reader received state"), onFailure: () => assert.fail("disconnected reader retried"),
  });
  refresh.receive({ type: "workspace_refresh" });
  refresh.stop();
  assert.equal(signal.aborted, true);
  respond(Response.json({ messages: [{ type: "running", runningSessionIds: [] }] }));
  await tick();
});

test("unavailable or malformed recovery responses request a reconnect once", async () => {
  for (const response of [new Response("", { status: 503 }), Response.json({ messages: [null] })]) {
    let failures = 0;
    const refresh = createWorkspaceStatusRefresh({
      fetch: async () => response, onMessage: () => assert.fail("invalid snapshot applied"), onFailure: () => { failures++; },
    });
    refresh.receive({ type: "workspace_refresh" });
    await tick();
    assert.equal(failures, 1);
    refresh.stop();
  }
});
