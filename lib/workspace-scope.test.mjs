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
