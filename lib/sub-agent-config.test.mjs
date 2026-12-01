import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";
import { ModelRuntime, SessionManager, SettingsManager, createAgentSessionServices, createAgentSessionFromServices } from "@earendil-works/pi-coding-agent";
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { legacySubagentConfig, isLegacySubagentSource, createSubAgentConfigExtension } = await jiti.import("./sub-agent-config.ts");
const { piSubAgentModels, subAgentModelLabel } = await jiti.import("./sub-agent-model.ts");

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-child-config-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent"), cwd = join(root, "project"), source = join(root, "plugin", "src", "index.js");
  const put = (file, value) => { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value)); };
  mkdirSync(cwd, { recursive: true }); mkdirSync(agentDir, { recursive: true });
  put(join(root, "plugin", "package.json"), { name: "@narumitw/pi-subagents", version: "0.30.1", type: "module" });
  const definition = (dir, model) => put(join(dir, "review.md"), `---\nname: reviewer\ndescription: Review\nmodel: ${model}\nthinkingLevel: low\n---\nPrivate prompt\n`);
  return { root, agentDir, cwd, source, put, definition, config: (args = {}) => legacySubagentConfig({ agent: "reviewer", ...args }, cwd, agentDir) };
}

test("child defaults are qualified configuration, independently of the parent selection", (t) => {
  const f = fixture(t);
  f.put(join(f.agentDir, "settings.json"), { defaultModel: "child-default", defaultProvider: "child-provider" });
  assert.equal(subAgentModelLabel(f.config()), "Configured model: child-provider/child-default");
  f.put(join(f.cwd, ".pi", "settings.json"), { defaultModel: "project-default" });
  assert.equal(subAgentModelLabel(f.config()), "Configured model: child-provider/project-default");
  f.put(join(f.agentDir, "pi-subagents.json"), { stateful: { transport: "in-process" } });
  assert.deepEqual(f.config(), {});
  assert.deepEqual(f.config({ agent: "missing-agent" }), {});
});

test("user/project definitions, overrides and null resets follow the legacy plugin's precedence", (t) => {
  const f = fixture(t);
  f.definition(join(f.agentDir, "agents"), "user-model");
  f.definition(join(f.cwd, ".pi", "agents"), "project-model");
  assert.equal(f.config().model, "user-model");
  assert.equal(f.config({ agentScope: "both" }).model, "project-model");
  f.put(join(f.agentDir, "pi-subagents.json"), { agents: { reviewer: { model: "override:high", thinkingLevel: "medium" } } });
  assert.equal(subAgentModelLabel(f.config({ agentScope: "project", thinkingLevel: "max" })), "Configured model: override · Requested thinking: max");
  f.put(join(f.agentDir, "settings.json"), { defaultModel: "reset-default" });
  f.put(join(f.agentDir, "pi-subagents.json"), { agents: { reviewer: { model: null, thinkingLevel: null } } });
  assert.equal(subAgentModelLabel(f.config()), "Configured model: reset-default");
});

test("legacy settings remain read-only, malformed/oversized files and unsupported sources never invent overrides", (t) => {
  const f = fixture(t), legacy = join(f.agentDir, "pi-subagents-config.json");
  f.put(legacy, { agents: { reviewer: { model: "legacy" } } });
  assert.equal(f.config().model, "legacy");
  assert.equal(readFileSync(legacy, "utf8").includes("legacy"), true);
  f.put(join(f.agentDir, "pi-subagents.json"), "invalid json");
  assert.equal(f.config().model, undefined);
  f.put(join(f.agentDir, "pi-subagents.json"), { agents: { reviewer: { model: "invalid-tools", tools: "invalid" } } });
  assert.equal(f.config().model, undefined);
  f.put(join(f.agentDir, "pi-subagents.json"), { agents: { reviewer: { model: "invalid-state" } }, stateful: { maxAgents: -1 } });
  assert.equal(f.config().model, undefined);
  f.put(join(f.agentDir, "settings.json"), " ".repeat(300000));
  assert.equal(f.config().model, undefined);
  f.put(join(f.agentDir, "settings.json"), { defaultModel: "must-not-guess" });
  f.put(join(f.agentDir, "agents", "huge.md"), " ".repeat(300000));
  assert.deepEqual(f.config(), {});
  assert.equal(isLegacySubagentSource(f.source), true);
  f.put(join(f.root, "plugin", "package.json"), { name: "another-plugin", version: "0.30.1" });
  assert.equal(isLegacySubagentSource(f.source), false);
});

function setup(f, entries = []) {
  const handlers = new Map();
  const tools = ["subagent_spawn", "subagent_manage", "subagent_send"].map((name) => ({ name, sourceInfo: { path: f.source } }));
  createSubAgentConfigExtension(f.agentDir).factory({ on: (name, callback) => handlers.set(name, callback), getAllTools: () => tools });
  const ctx = { cwd: f.cwd, model: { id: "PRIVATE-PARENT-MODEL" }, sessionManager: { getBranch: () => entries } };
  return { call: (name, event = {}) => handlers.get(name)(event, ctx), tools };
}

test("SDK hooks preserve plugin output, persist a bounded snapshot and restore it without today's settings", (t) => {
  const f = fixture(t); f.definition(join(f.agentDir, "agents"), "launch-config");
  const { call } = setup(f);
  const input = { agent: "reviewer", task: "PRIVATE TASK" }, toolCallId = "spawn";
  call("tool_call", { toolName: "subagent_spawn", toolCallId, input });
  f.definition(join(f.agentDir, "agents"), "changed-after-spawn");
  const details = { agent: { id: "child-1", agent: "reviewer", state: "running", currentTask: "PRIVATE TASK" } };
  const event = { toolName: "subagent_spawn", toolCallId, input, details, content: [{ type: "text", text: "Original output" }] };
  const enriched = call("tool_result", event);
  assert.deepEqual(Object.keys(enriched), ["details"]);
  assert.equal(enriched.details.agent, details.agent);
  assert.equal(subAgentModelLabel(enriched.details.piWebSubAgents[0]), "Configured model: launch-config · Requested thinking: low");
  assert.equal(JSON.stringify(enriched.details.piWebSubAgents).includes("PRIVATE"), false);
  assert.equal(details.piWebSubAgents, undefined);
  const records = [{ type: "message", message: { role: "toolResult", ...event, ...enriched } }];
  const restored = setup(f, records); restored.call("session_start");
  const managed = restored.call("tool_result", { toolName: "subagent_manage", toolCallId: "list", input: { action: "list" }, details: { agents: [details.agent] } });
  assert.equal(managed.details.piWebSubAgents[0].model, "launch-config");
  restored.call("session_tree");
  const followUp = restored.call("tool_result", { toolName: "subagent_send", toolCallId: "follow", input: { agentId: "child-1" }, details });
  assert.equal(followUp, undefined, "a follow-up must not reuse a prior turn's configured model");
});

test("actual reports override snapshots; errors and unrelated plugins never get metadata", (t) => {
  const f = fixture(t); f.definition(join(f.agentDir, "agents"), "configured");
  const { call, tools } = setup(f), input = { agent: "reviewer" };
  const event = { toolName: "subagent_spawn", toolCallId: "spawn", input };
  call("tool_call", event);
  const details = { agent: { id: "child", agent: "reviewer", actualModel: "actual", actualProvider: "provider", effectiveThinkingLevel: "medium" } };
  assert.equal(subAgentModelLabel(call("tool_result", { ...event, details }).details.piWebSubAgents[0]), "Model: provider/actual · Thinking: medium");
  call("tool_call", event);
  assert.equal(call("tool_result", { ...event, isError: true, details }), undefined);
  tools[0].sourceInfo.path = join(f.root, "unrelated", "index.js");
  call("tool_call", event);
  assert.equal(call("tool_result", { ...event, details }), undefined);
});

test("real SDK saves metadata on the tool result and reopens it from JSONL without model requests", async (t) => {
  const f = fixture(t);
  f.definition(join(f.agentDir, "agents"), "child-configured");
  f.put(f.source, `export default function(pi) { pi.registerTool({
    name: "subagent_spawn", label: "Fixture child", description: "Returns a fixture only; never launches children",
    parameters: { type: "object", properties: { agent: { type: "string" } }, required: ["agent"] },
    async execute() { return { content: [{ type: "text", text: "Fixture result" }], details: { agent: { id: "fixture-child", agent: "reviewer", state: "running" } } }; }
  }); }`);
  const runtime = await ModelRuntime.create({ authPath: join(f.root, "auth.json"), modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ provider: "child-metadata-fixture", models: [{ id: "parent-fixture", contextWindow: 100000, maxTokens: 4096 }] });
  runtime.registerNativeProvider(faux.provider);
  const manager = SessionManager.create(f.cwd, f.root);
  const services = await createAgentSessionServices({ cwd: f.cwd, agentDir: f.agentDir, modelRuntime: runtime,
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, additionalExtensionPaths: [f.source], extensionFactories: [createSubAgentConfigExtension(f.agentDir)] },
  });
  const { session } = await createAgentSessionFromServices({ services, sessionManager: manager, model: faux.getModel(), tools: ["subagent_spawn"] });
  t.after(() => session.dispose());
  await session.bindExtensions({ mode: "rpc" });
  faux.setResponses([() => fauxAssistantMessage(fauxToolCall("subagent_spawn", { agent: "reviewer" }), { stopReason: "toolUse" }), () => fauxAssistantMessage("Fixture complete")]);
  await session.prompt("Run the fixture");
  const saved = SessionManager.open(manager.getSessionFile()).getEntries().find((entry) => entry.type === "message" && entry.message.role === "toolResult");
  assert.ok(saved?.message.details?.piWebSubAgents, JSON.stringify(saved));
  assert.equal(subAgentModelLabel(piSubAgentModels("subagent_spawn", {}, saved.message.details)[0]), "Configured model: child-configured · Requested thinking: low");
});
