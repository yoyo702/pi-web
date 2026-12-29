"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

const test = require("node:test");
const assert = require("node:assert/strict");

test("conversation reducer merges command output and completion", async () => {
  const { reduceCodexEvent } = await import("../../lib/agents/codex-conversation.ts");
  let items = reduceCodexEvent([], { method: "item/started", params: { item: { id: "cmd-1", type: "commandExecution", command: "npm test" } } });
  items = reduceCodexEvent(items, { method: "item/commandExecution/outputDelta", params: { itemId: "cmd-1", delta: "ok\n" } });
  items = reduceCodexEvent(items, { method: "item/completed", params: { item: { id: "cmd-1", type: "commandExecution", command: "npm test", aggregatedOutput: "ok\n", exitCode: 0, durationMs: 1250, status: "completed" } } });
  assert.equal(items.length, 1);
  assert.deepEqual(items[0], { id: "cmd-1", kind: "command", command: "npm test", cwd: undefined, output: "ok\n", exitCode: 0, durationMs: 1250, status: "completed", done: true });
});

test("conversation reducer reconciles optimistic user messages by client id", async () => {
  const { reduceCodexEvent } = await import("../../lib/agents/codex-conversation.ts");
  const pending = [{ id: "client-1", kind: "message", role: "user", text: "hello", pending: true }];
  const items = reduceCodexEvent(pending, { method: "item/completed", params: { item: { id: "server-1", clientId: "client-1", type: "userMessage", content: [{ type: "text", text: "hello" }] } } });
  assert.deepEqual(items, [{ id: "client-1", kind: "message", role: "user", text: "hello" }]);
});

test("file changes carry a unified diff built from Codex's per-file changes", async () => {
  const { reduceCodexEvent } = await import("../../lib/agents/codex-conversation.ts");
  // The shapes Codex 0.155 sends: whole content for add/delete, bare hunks for update.
  const changes = [
    { path: "/w/new.txt", kind: { type: "add" }, diff: "a\nb\n" },
    { path: "/w/old.txt", kind: { type: "delete" }, diff: "x\n" },
    { path: "/w/app.ts", kind: { type: "update", move_path: "/w/main.ts" }, diff: "@@ -1,2 +1,2 @@\n a\n-b\n+c\n" },
  ];
  const [item] = reduceCodexEvent([], { method: "item/completed", params: { turnId: "t1", item: { id: "fc-1", type: "fileChange", status: "completed", changes } } });
  assert.deepEqual(item.files, ["/w/new.txt", "/w/old.txt", "/w/app.ts"]);
  assert.equal(item.diff, [
    "--- /dev/null", "+++ b//w/new.txt", "@@ -0,0 +1,2 @@", "+a", "+b",
    "--- a//w/old.txt", "+++ /dev/null", "@@ -1,1 +0,0 @@", "-x",
    "--- a//w/app.ts", "+++ b//w/main.ts", "@@ -1,2 +1,2 @@", " a", "-b", "+c",
  ].join("\n"));
  const empty = reduceCodexEvent([], { method: "item/started", params: { item: { id: "fc-2", type: "fileChange", changes: [{ path: "/w/a", kind: { type: "update" }, diff: "" }] } } });
  assert.equal(empty[0].diff, undefined);
});

test("plan updates become one task list per turn at the latest position", async () => {
  const { reduceCodexEvent } = await import("../../lib/agents/codex-conversation.ts");
  let items = reduceCodexEvent([], { method: "turn/plan/updated", params: { turnId: "t1", explanation: "Two steps", plan: [{ step: "Read", status: "inProgress" }, { step: "Fix", status: "pending" }] } });
  items = reduceCodexEvent(items, { method: "item/completed", params: { turnId: "t1", item: { id: "msg-1", type: "agentMessage", text: "Reading" } } });
  items = reduceCodexEvent(items, { method: "turn/plan/updated", params: { turnId: "t1", explanation: null, plan: [{ step: "Read", status: "completed" }, { step: "Fix", status: "inProgress" }] } });
  assert.deepEqual(items.map((item) => item.id), ["msg-1", "todo:t1"]);
  assert.deepEqual(items[1], { id: "todo:t1", kind: "todo", steps: [{ text: "Read", status: "completed" }, { text: "Fix", status: "inProgress" }] });
});

test("user messages remember the turn they started, live and optimistic", async () => {
  const { reduceCodexEvent } = await import("../../lib/agents/codex-conversation.ts");
  const pending = [{ id: "client-1", kind: "message", role: "user", text: "hello", pending: true }];
  const items = reduceCodexEvent(pending, { method: "item/started", params: { turnId: "turn-9", item: { id: "server-1", clientId: "client-1", type: "userMessage", content: [{ type: "text", text: "hello" }] } } });
  assert.deepEqual(items, [{ id: "client-1", kind: "message", role: "user", text: "hello", turnId: "turn-9" }]);
});

test("sub-agent tool calls become cards that name their agents and hide encrypted prompts", async () => {
  const { reduceCodexEvent, agentsCallTitle } = await import("../../lib/agents/codex-conversation.ts");
  const call = (id, tool, status, extra) => ({ method: status === "inProgress" ? "item/started" : "item/completed", params: { item: { type: "collabAgentToolCall", id, tool, status, senderThreadId: "parent", receiverThreadIds: [], agentsStates: {}, prompt: null, ...extra } } });
  let items = reduceCodexEvent([], call("spawn", "spawnAgent", "inProgress", { prompt: "Audit the tests" }));
  assert.equal(agentsCallTitle(items[0]), "Starting a sub-agent…");
  items = reduceCodexEvent(items, call("spawn", "spawnAgent", "completed", { prompt: "Audit the tests", receiverThreadIds: ["child-1"], agentsStates: { "child-1": { status: "pendingInit", message: null } } }));
  items = reduceCodexEvent(items, { method: "item/completed", params: { item: { type: "subAgentActivity", id: "act", kind: "started", agentThreadId: "child-1", agentPath: "/root/audit" } } });
  assert.deepEqual(items, [{ id: "spawn", kind: "agents", tool: "spawnAgent", task: "Audit the tests", agents: [{ id: "child-1", name: "audit", status: "pendingInit" }], done: true }]);
  // A later wait on the same agent reuses its name and shows its result.
  items = reduceCodexEvent(items, call("wait", "wait", "completed", { receiverThreadIds: ["child-1"], agentsStates: { "child-1": { status: "completed", message: "All green" } } }));
  assert.deepEqual(items[1], { id: "wait", kind: "agents", tool: "wait", agents: [{ id: "child-1", name: "audit", status: "completed", message: "All green" }], done: true });
  assert.equal(agentsCallTitle(items[1]), "Waited for sub-agents");
  items = reduceCodexEvent(items, call("spawn-2", "spawnAgent", "failed", { prompt: `gAAAAA${"x".repeat(60)}==` }));
  assert.equal(items[2].task, undefined);
  assert.equal(agentsCallTitle(items[2]), "Starting a sub-agent failed");
});

test("a tool of another program shows its name, what it was given and what came of it", async () => {
  const { reduceCodexEvent, shellCommand } = await import("../../lib/agents/codex-conversation.ts");
  const item = { id: "m", type: "mcpToolCall", server: "tianforge_bot", tool: "bot_start_work", arguments: { project: "shop" }, status: "inProgress" };
  let items = reduceCodexEvent([], { method: "item/started", params: { item } });
  assert.deepEqual(items[0], { id: "m", kind: "toolCall", toolName: "bot_start_work", input: { project: "shop" }, output: "", done: false });
  items = reduceCodexEvent(items, { method: "item/completed", params: { item: { ...item, status: "completed", result: { content: [{ type: "text", text: "queued" }, { type: "image" }] } } } });
  assert.deepEqual([items[0].output, items[0].done, items[0].isError], ["queued\n[image]", true, undefined]);
  items = reduceCodexEvent(items, { method: "item/completed", params: { item: { ...item, status: "failed", error: { message: "no such project" } } } });
  assert.deepEqual([items[0].output, items[0].isError], ["no such project", true]);
  assert.deepEqual([`/bin/zsh -lc 'npm test'`, `/bin/bash -c "echo \\"a\\""`, `bash -lc 'it'"'"'s'`, `zsh -lc "node <<'E'\\n"'$x'"\\nE"`, "npm test", "zsh script.sh", "sh -c echo hi", "bash -c 'open"].map(shellCommand), ["npm test", 'echo "a"', "it's", "node <<'E'\\n$x\\nE", "npm test", "zsh script.sh", "sh -c echo hi", "bash -c 'open"]);
});
