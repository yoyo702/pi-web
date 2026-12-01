import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { piSubAgentModels, piSubAgentModelUpdate, currentPiSubAgentModels, readSubAgentModel, subAgentModelLabel } = await jiti.import("./sub-agent-model.ts");
const { reduceCodexEvent } = await jiti.import("./agents/codex-conversation.ts");

test("Pi plugin actual provider/model take precedence over configured models for each parallel child", () => {
  const rows = piSubAgentModels("subagent", { tasks: [{ agent: "reviewer", model: "requested-one" }, { agent: "coder", model: "requested-two" }] }, { results: [
    { agent: "reviewer", model: "alias", actualModel: "resolved-one", actualProvider: "provider-one", thinkingLevel: "high" },
    { agent: "coder", model: "requested-two" },
  ] });
  assert.equal(subAgentModelLabel(rows[0]), "Model: provider-one/resolved-one · Requested thinking: high");
  assert.equal(subAgentModelLabel(rows[1]), "Configured model: requested-two");
  assert.equal(rows[0].modelSource, "reported");
  assert.equal(rows[1].modelSource, "configured");
});

test("explicit runtime model and child assistant responses are used without borrowing a parent model", () => {
  const child = { messages: [{ role: "assistant", model: "requested", responseModel: "response-model", provider: "child-provider" }] };
  assert.equal(subAgentModelLabel(readSubAgentModel(child, { model: "parent-looking-alias" })), "Model: child-provider/response-model");
  assert.equal(readSubAgentModel({ ...child, modelId: "new-effective-model" }).model, "new-effective-model");
  assert.equal(readSubAgentModel({ ...child, modelId: "new-effective-model" }).provider, undefined);
  assert.equal(subAgentModelLabel(readSubAgentModel({})), "Model not reported");
});

test("runtime thinking and requested thinking retain their different meanings", () => {
  assert.equal(subAgentModelLabel(readSubAgentModel({ modelId: "m", thinkingLevel: "max", effectiveThinkingLevel: "medium" })), "Model: m · Thinking: medium");
  assert.equal(readSubAgentModel({}, { thinkingLevel: "invented" }).thinkingLevel, undefined);
});

test("managed result/cancel cards use runtime metadata while the dedicated panel owns their composer roster", () => {
  const row = piSubAgentModels("tianforge_subagent_result", { id: "child" }, { id: "child", name: "Audit", model: "selected", provider: "test", modelSource: "reported", thinkingLevel: "medium", thinkingSource: "reported" })[0];
  assert.equal(row.name, "Audit"); assert.equal(subAgentModelLabel(row), "Model: test/selected · Thinking: medium");
  const messages = [{ role: "user", content: "delegate" }, { role: "assistant", content: [{ type: "toolCall", toolCallId: "call", toolName: "tianforge_subagent_spawn", input: { task: "work" } }] }];
  assert.deepEqual(currentPiSubAgentModels(messages), []);
});

test("stateful plugin summaries do not invent a model missing from their payload", () => {
  const rows = piSubAgentModels("subagent_spawn", { agent: "auditor", thinkingLevel: "high" }, { agent: { id: "child", agent: "auditor", state: "running", thinkingLevel: "high" } });
  assert.equal(rows[0].id, "child");
  assert.equal(subAgentModelLabel(rows[0]), "Model not reported · Requested thinking: high");
  assert.deepEqual(piSubAgentModels("read", { model: "not-a-subagent" }), []);
});

test("partial progress keeps only bounded model metadata even without text output", () => {
  const update = piSubAgentModelUpdate("subagent", { details: { results: Array.from({ length: 100 }, (_, index) => ({ agent: `a${index}`, actualModel: "m".repeat(500), messages: [{ role: "assistant", model: "m", content: "PRIVATE CHILD TRANSCRIPT" }] })) } });
  assert.equal(update.length, 20);
  assert.equal(update[0].model.length, 200);
  assert.equal(JSON.stringify(update).includes("PRIVATE CHILD TRANSCRIPT"), false);
  assert.equal(piSubAgentModelUpdate("subagent", { content: [{ type: "text", text: "progress only" }] }), undefined);
});

test("saved background metadata keeps actual models ahead of aliases and drops stale thinking on a model change", () => {
  const details = { agent: { id: "child", agent: "review", thinkingLevel: "max" }, piWebSubAgents: [{ id: "child", model: "actual", provider: "provider", modelSource: "reported", thinkingLevel: "medium", thinkingSource: "reported" }] };
  assert.equal(subAgentModelLabel(piSubAgentModels("subagent_manage", { model: "alias" }, details)[0]), "Model: provider/actual · Thinking: medium");
  assert.equal(subAgentModelLabel(piSubAgentModels("subagent_spawn", {}, { ...details, agent: { id: "child", actualModel: "changed" } })[0]), "Model: changed");
});

test("the composer roster uses the latest turn and live child metadata overrides a partial saved call", () => {
  const call = { role: "assistant", content: [{ type: "toolCall", toolCallId: "child", toolName: "subagent", input: { agent: "review", model: "configured" } }] };
  const old = [{ role: "user", content: "old" }, call];
  assert.deepEqual(currentPiSubAgentModels([...old, { role: "user", content: "new" }]), []);
  const active = [{ id: "child", subAgents: [{ id: "0", name: "review", model: "resolved", modelSource: "reported" }] }];
  const rows = currentPiSubAgentModels([...old, { role: "user", content: "new" }, call], active);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].model, "resolved");
  assert.deepEqual(currentPiSubAgentModels([call]), []);
});

test("Codex recorded creation resolves the requested model, and wait cards retain the actual model", () => {
  const event = (item) => ({ method: "item/completed", params: { item } });
  let items = reduceCodexEvent([], event({ id: "spawn", type: "collabAgentToolCall", tool: "spawnAgent", receiverThreadIds: ["child"], model: "requested", reasoningEffort: "max", agentsStates: { child: { status: "running" } } }));
  assert.equal(items[0].agents[0].modelSource, "configured");
  items = reduceCodexEvent(items, event({ id: "creation", type: "subAgentActivity", kind: "started", agentThreadId: "child", agentPath: "/root/auditor", model: "resolved", reasoningEffort: "medium" }));
  assert.equal(subAgentModelLabel(items[0].agents[0]), "Model: resolved · Thinking: medium");
  items = reduceCodexEvent(items, event({ id: "wait", type: "collabAgentToolCall", tool: "wait", receiverThreadIds: ["child"], agentsStates: { child: { status: "completed" } } }));
  assert.equal(subAgentModelLabel(items[1].agents[0]), "Model: resolved · Thinking: medium");
  items = reduceCodexEvent(items, event({ id: "creation2", type: "subAgentActivity", agentThreadId: "child", model: "another" }));
  assert.equal(items[1].agents[0].thinkingLevel, undefined);
});
