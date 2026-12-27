import test from "node:test";
import assert from "node:assert/strict";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { createWorkspaceScope, standalone } = await jiti.import("./workspace-scope.ts");
const { chatStorageFor } = await jiti.import("./chat-storage.ts");

test("deferred work keeps its original gateway and storage after a node switch", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async path => { calls.push(path); return new Response(); });
  const a = createWorkspaceScope("node-a");
  const later = () => a.fetch("/api/sessions/same-id");
  const b = createWorkspaceScope("node-b");
  await b.fetch("/api/sessions/same-id");
  await later();
  await b.fetch("/api/auth/session");
  await standalone.fetch("/api/projects");
  assert.deepEqual(calls, ["/api/hub/nodes/node-b/api/sessions/same-id", "/api/hub/nodes/node-a/api/sessions/same-id", "/api/auth/session", "/api/projects"]);
  assert.notEqual(a.workspaceKey("draft"), b.workspaceKey("draft"));
  assert.equal(a.workspaceKey("pi-sidebar-module"), b.workspaceKey("pi-sidebar-module"));
  assert.equal(chatStorageFor(a), chatStorageFor(a));
  assert.notEqual(chatStorageFor(a), chatStorageFor(b));
  assert.notEqual(chatStorageFor(a), chatStorageFor(createWorkspaceScope("node-a")));
});

test("the same sequence on another runtime never confirms delivery", async () => {
  const { comparePosition } = await jiti.import("./chat-position.ts");
  const head = { runtimeId: "a", lastEventSeq: 10 };
  assert.equal(comparePosition(head, "b:10"), "replaced");
  assert.equal(comparePosition(head, "a:10"), "synced");
  assert.equal(comparePosition(head, "a:11"), "newer");
  assert.equal(comparePosition(head, "a:9"), "behind");
  assert.equal(comparePosition({ ...head, expired: true }, "a:9"), "expired");
  assert.equal(comparePosition({runtimeId:null}, "a:9"), "replaced");
});

test("replay detects partial catch-up without recovering a new runtime or counting messages as events", async () => {
  const { positionGap, eventsBehind } = await jiti.import("./chat-position.ts");
  const server = { runtimeId: "a", lastEventSeq: 12, missingMessages: 1 };
  assert.equal(positionGap(server, "a:3", "a:7"), "behind");
  assert.equal(eventsBehind(server, "a:7"), 5);
  for (const current of ["a:12", "a:13", "b:1", "", "a:", "a:1:2"]) {
    assert.equal(positionGap(server, "a:3", current), undefined);
    assert.equal(eventsBehind(server, current), undefined);
  }
  assert.equal(positionGap({ ...server, runtimeId: "b" }, "a:3", "a:3"), "replaced");
});

test("gap diagnostics only confirm recovery on the same runtime", async () => {
  const { eventRange, recoveryResult } = await jiti.import("./chat-position.ts");
  const server = { runtimeId: "a", lastEventSeq: 12, expired: true };
  const gap = eventRange(server, "a:7");
  assert.deepEqual(gap, { runtime: "a", from: 8, to: 12 });
  assert.equal(eventRange(server, "b:7"), undefined);
  assert.equal(recoveryResult(gap, "b:30"), "Unverified");
  assert.equal(recoveryResult(gap, "a:11"), "Pending");
  assert.equal(recoveryResult(gap, "a:12"), "Caught up");
});
