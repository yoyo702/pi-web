"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

const test = require("node:test");
const assert = require("node:assert/strict");
const { createSubAgents } = require("./codex-subagents.cjs");

test("preserves requested model metadata, upgrades to the resolved child model and never replaces it with a late request", () => {
  const agents = createSubAgents("parent", () => 5);
  const spawn = { method: "item/completed", params: { threadId: "parent", item: { id: "spawn", type: "collabAgentToolCall", tool: "spawnAgent", senderThreadId: "parent", receiverThreadIds: ["child"], model: "requested", reasoningEffort: "max" } } };
  agents.observe(spawn);
  assert.deepEqual([agents.list()[0].model, agents.list()[0].modelSource], ["requested", "configured"]);
  assert.equal(agents.observe({ method: "item/completed", params: { threadId: "parent", item: { id: "creation", type: "subAgentActivity", kind: "started", agentThreadId: "child", model: "resolved", reasoningEffort: "medium" } } }), true);
  agents.observe(spawn);
  assert.deepEqual([agents.list()[0].model, agents.list()[0].thinkingLevel, agents.list()[0].modelSource], ["resolved", "medium", "reported"]);
  agents.observe({ method: "item/completed", params: { threadId: "parent", item: { id: "other", type: "subAgentActivity", agentThreadId: "child", model: "new-resolved" } } });
  assert.equal(agents.list()[0].thinkingLevel, undefined);
});
const appServer = require("./codex-app-server.cjs");

const spawnCall = (status, extra = {}) => ({ method: status === "inProgress" ? "item/started" : "item/completed", params: { threadId: "parent", item: { type: "collabAgentToolCall", id: "call-1", tool: "spawnAgent", status, senderThreadId: "parent", receiverThreadIds: status === "inProgress" ? [] : ["child-1"], prompt: "Audit the tests", agentsStates: status === "inProgress" ? {} : { "child-1": { status: "pendingInit", message: null } }, ...extra } } });
const childThread = (id, parentThreadId, source = { subAgent: { thread_spawn: { parent_thread_id: parentThreadId, depth: 1, agent_path: "/root/audit", agent_nickname: null, agent_role: null } } }) => ({ method: "thread/started", params: { thread: { id, parentThreadId, agentNickname: "Mendel", source } } });

test("follows a spawned agent from its spawn call through its own events to its result", () => {
  let now = 1_000;
  const agents = createSubAgents("parent", () => now);
  assert.equal(agents.observe(spawnCall("inProgress")), false);
  assert.equal(agents.observe(spawnCall("completed")), true);
  assert.deepEqual(agents.list(), [{ id: "child-1", name: "Agent child-1", status: "running", task: "Audit the tests", startedAt: 1_000, updatedAt: 1_000 }]);
  assert.equal(agents.observe(childThread("child-1", "parent")), true);
  assert.equal(agents.list()[0].name, "Mendel");
  // The task path does not replace the nickname.
  agents.observe({ method: "item/started", params: { threadId: "parent", item: { type: "subAgentActivity", id: "a1", kind: "started", agentThreadId: "child-1", agentPath: "/root/audit" } } });
  assert.equal(agents.list()[0].name, "Mendel");

  now = 2_000;
  assert.equal(agents.isChild("child-1"), true);
  assert.equal(agents.observe({ method: "item/started", params: { threadId: "child-1", item: { type: "commandExecution", id: "c1", command: "npm   test" } } }), true);
  assert.equal(agents.list()[0].activity, "Running npm test");
  assert.equal(agents.list()[0].updatedAt, 2_000);
  // The same action again only moves the time, published at most every 30 s.
  now = 3_000;
  assert.equal(agents.observe({ method: "item/started", params: { threadId: "child-1", item: { type: "commandExecution", id: "c2", command: "npm test" } } }), false);
  assert.equal(agents.list()[0].updatedAt, 3_000);
  now = 40_000;
  assert.equal(agents.observe({ method: "item/started", params: { threadId: "child-1", item: { type: "commandExecution", id: "c3", command: "npm test" } } }), true);

  assert.equal(agents.running(), true);
  // One that has sent nothing for 30 minutes (a crashed one) no longer keeps the runtime up.
  assert.equal(agents.quietAt(), 40_000 + 30 * 60_000);
  now = 40_000 + 30 * 60_000;
  assert.equal(agents.running(), false);
  now = 50_000;
  agents.observe({ method: "turn/completed", params: { threadId: "child-1", turn: { id: "t", status: "completed" } } });
  assert.equal(agents.list()[0].status, "completed");
  assert.equal(agents.running(), false);
  // The wait call reports the agent's final message.
  agents.observe({ method: "item/completed", params: { threadId: "parent", item: { type: "collabAgentToolCall", id: "call-2", tool: "wait", status: "completed", senderThreadId: "parent", receiverThreadIds: ["child-1"], prompt: null, agentsStates: { "child-1": { status: "completed", message: "All   green" } } } } });
  assert.equal(agents.list()[0].activity, "All green");
  assert.equal(agents.pruneFinished(), true);
  assert.deepEqual(agents.list(), []);
});

test("reports failures, ignores guardian threads and hides encrypted prompts", () => {
  const agents = createSubAgents("parent", () => 5);
  assert.equal(agents.observe(childThread("guardian", "parent", { subAgent: { other: "guardian" } })), false);
  assert.equal(agents.observe(childThread("someone-else", "other-parent")), false);
  agents.observe(spawnCall("completed", { prompt: `gAAAAA${"x".repeat(60)}==` }));
  assert.equal(agents.list()[0].task, undefined);
  agents.observe({ method: "turn/completed", params: { threadId: "child-1", turn: { id: "t", status: "failed", error: { message: "Model overloaded" } } } });
  assert.deepEqual([agents.list()[0].status, agents.list()[0].activity], ["failed", "Model overloaded"]);
  // A wait on an agent this runtime never saw adds nothing.
  agents.observe({ method: "item/completed", params: { threadId: "parent", item: { type: "collabAgentToolCall", id: "w", tool: "wait", status: "completed", senderThreadId: "parent", receiverThreadIds: ["stranger"], agentsStates: { stranger: { status: "running" } } } } });
  assert.deepEqual(agents.list().map((agent) => agent.id), ["child-1"]);
});

test("a sub-agent's events stay out of the parent's turn and chat, its approvals do not", () => {
  const received = [];
  const state = { threadId: "parent", pending: new Map(), incoming: new Map(), listeners: new Set([(event) => received.push(event.method)]), events: [], nextEventSeq: 1, activeTurnId: "turn-1", idleTimer: null };
  appServer.handleProtocolMessage(state, spawnCall("completed"));
  appServer.handleProtocolMessage(state, { method: "turn/started", params: { threadId: "child-1", turn: { id: "child-turn" } } });
  appServer.handleProtocolMessage(state, { method: "item/completed", params: { threadId: "child-1", item: { type: "agentMessage", id: "m", text: "child reply" } } });
  appServer.handleProtocolMessage(state, { jsonrpc: "2.0", id: 9, method: "item/commandExecution/requestApproval", params: { threadId: "child-1", command: "rm -rf build" } });
  appServer.handleProtocolMessage(state, { method: "turn/completed", params: { threadId: "child-1", turn: { id: "child-turn", status: "completed" } } });
  assert.equal(state.activeTurnId, "turn-1");
  assert.equal(state.incoming.has("9"), true);
  assert.deepEqual(received, ["item/completed", "item/commandExecution/requestApproval"]);
  appServer.handleProtocolMessage(state, { method: "serverRequest/resolved", params: { threadId: "child-1", requestId: 9 } });
  assert.equal(state.incoming.has("9"), false);
  assert.deepEqual(state.agents.list().map((agent) => [agent.id, agent.status, agent.activity]), [["child-1", "completed", "child reply"]]);
});

test("a sub-agent's open approval outlives the parent's turn and is sent to the chat again", () => {
  const received = [];
  const state = { threadId: "parent", pending: new Map(), incoming: new Map(), listeners: new Set([(event) => received.push([event.method, event.id, event.piSeq])]), events: [], nextEventSeq: 1, activeTurnId: "turn-1", idleTimer: null };
  appServer.handleProtocolMessage(state, spawnCall("completed"));
  appServer.handleProtocolMessage(state, { jsonrpc: "2.0", id: 8, method: "item/commandExecution/requestApproval", params: { threadId: "parent", command: "ls" } });
  appServer.handleProtocolMessage(state, { jsonrpc: "2.0", id: 9, method: "item/commandExecution/requestApproval", params: { threadId: "child-1", command: "rm -rf build" } });
  appServer.handleProtocolMessage(state, { method: "turn/completed", params: { threadId: "parent", turn: { id: "turn-1", status: "completed" } } });
  assert.deepEqual([...state.incoming.keys()], ["9"]);
  assert.deepEqual(received.slice(-2), [["turn/completed", undefined, 4], ["item/commandExecution/requestApproval", 9, 5]]);
});
