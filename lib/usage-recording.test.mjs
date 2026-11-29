import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { ModelRuntime, SessionManager, SettingsManager, createAgentSessionServices, createAgentSessionFromServices, convertToLlm, estimateTokens } from "@earendil-works/pi-coding-agent";
import { fauxProvider, fauxAssistantMessage, fauxToolCall, getCurrentSystemMessage } from "@earendil-works/pi-ai";

const jiti = createJiti(import.meta.url);
const { createUsageRecordingExtension } = await jiti.import("./usage-recording.ts");
function setup() {
  let clock = 100;
  const handlers = new Map();
  const records = [];
  createUsageRecordingExtension(() => clock).factory({ on: (name, callback) => handlers.set(name, callback), appendEntry: (...args) => records.push(args) });
  return { call: (name, event = {}, ctx = {}) => handlers.get(name)(event, ctx), advance: (ms) => { clock += ms; }, records };
}

test("records actual request elapsed time including waiting and preserves the SDK message", () => {
  const { call, advance } = setup();
  const message = { role: "assistant", timestamp: 5, content: [{ type: "text", text: "answer" }], provider: "test", model: "m", usage: { output: 20 }, stopReason: "stop", customExtensionField: 7 };
  call("turn_start", {}, { model: { contextWindow: 10000 } });
  advance(1500);
  call("message_start", { message });
  advance(500);
  const result = call("message_end", { message });
  assert.deepEqual(result.message.piWebUsage, { version: 1, requestMs: 2000, contextWindow: 10000 });
  assert.deepEqual({ ...result.message, piWebUsage: undefined }, { ...message, piWebUsage: undefined });
  assert.equal(message.piWebUsage, undefined);
  assert.equal(call("message_end", { message }), undefined);
});

test("each tool-loop request gets independent timing; aborted/session boundaries clear pending state", () => {
  for (const boundary of ["agent_end", "session_start", "session_shutdown", "session_before_compact"]) {
    const { call, advance } = setup();
    const message = { role: "assistant", timestamp: 2 };
    call("turn_start", {}, { model: null });
    call("message_start", { message });
    call(boundary);
    assert.equal(call("message_end", { message }), undefined);
    call("turn_start", {}, { model: null });
    advance(400);
    call("message_start", { message });
    advance(600);
    assert.equal(call("message_end", { message }).message.piWebUsage.requestMs, 1000);
  }
});

test("does not record a mismatched message or retain transcript data in compaction receipts", () => {
  const { call, records } = setup();
  call("turn_start", {}, { model: null });
  call("message_start", { message: { role: "assistant", timestamp: 1 } });
  assert.equal(call("message_end", { message: { role: "assistant", timestamp: 2 } }), undefined);
  const compaction = { type: "compaction", id: "c" };
  call("session_compact", { compactionEntry: compaction }, { sessionManager: { getBranch: () => [compaction], buildSessionProjection: () => ({ messages: [{ role: "user", content: "secret words", timestamp: 1 }] }) } });
  assert.equal(records.length, 1);
  assert.equal(records[0][0], "pi-web-compaction-usage");
  assert.equal(records[0][1].compactionId, "c");
  assert.equal(typeof records[0][1].estimatedTokensAfter, "number");
  assert.equal(JSON.stringify(records).includes("secret"), false);
});

test("compaction receipts exclude hidden shell output and replay the complete system state", () => {
  const { call, records } = setup();
  const compaction = { type: "compaction", id: "c" };
  const messages = [
    { role: "system", content: "Base instructions ".repeat(300), sections: { keep: "Kept section", replaced: "old" }, toolsAdded: [{ name: "tool", description: "Schema ".repeat(200), parameters: { type: "object", properties: {} } }], timestamp: 1 },
    { role: "system", content: "", sections: { replaced: "new" }, timestamp: 2 },
    { role: "user", content: "Summary", timestamp: 3 },
    { role: "bashExecution", command: "hidden", output: "x".repeat(100000), excludeFromContext: true, timestamp: 4 },
    { role: "bashExecution", command: "visible", output: "Visible output", timestamp: 5 },
  ];
  call("session_compact", { compactionEntry: compaction }, { sessionManager: { getBranch: () => [compaction], buildSessionProjection: () => ({ messages }) } });
  const converted = convertToLlm(messages);
  const expected = estimateTokens(getCurrentSystemMessage(converted)) + converted.filter((message) => message.role !== "system").reduce((sum, message) => sum + estimateTokens(message), 0);
  assert.equal(records[0][1].estimatedTokensAfter, expected);
});

test("real SDK persists timing through both requests of a tool loop and restores it from JSONL", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-usage-recording-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let clock = 0;
  const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ provider: "usage-recording-test", models: [{ id: "test-model", contextWindow: 100000, maxTokens: 4096 }] });
  runtime.registerNativeProvider(faux.provider);
  const manager = SessionManager.create(dir, dir);
  const services = await createAgentSessionServices({ cwd: dir, agentDir: dir, modelRuntime: runtime,
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, extensionFactories: [createUsageRecordingExtension(() => clock)] },
  });
  const { session } = await createAgentSessionFromServices({ services, sessionManager: manager, model: faux.getModel(), tools: ["noop"], customTools: [{
    name: "noop", label: "Continue", description: "A scripted local tool", parameters: Type.Object({}),
    async execute() { clock += 5000; return { content: [{ type: "text", text: "Done" }], details: {} }; },
  }] });
  t.after(() => session.dispose());
  await session.bindExtensions({ mode: "rpc" });
  faux.setResponses([
    () => { clock += 1500; return fauxAssistantMessage(fauxToolCall("noop", {}), { stopReason: "toolUse" }); },
    () => { clock += 2000; return fauxAssistantMessage("Task finished"); },
  ]);
  await session.prompt("Complete the task with one tool call");
  const messages = SessionManager.open(manager.getSessionFile()).getEntries().filter((entry) => entry.type === "message" && entry.message.role === "assistant");
  assert.equal(messages.length, 2);
  assert.deepEqual(messages.map((entry) => entry.message.piWebUsage), [
    { version: 1, requestMs: 1500, contextWindow: 100000 }, { version: 1, requestMs: 2000, contextWindow: 100000 },
  ]);
  assert.equal(readFileSync(manager.getSessionFile(), "utf8").includes("piWebUsage"), true);
});

test("real SDK compaction saves a numeric receipt without adding it to model context", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-usage-compaction-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  const faux = fauxProvider({ provider: "usage-compaction-test", models: [{ id: "test-model", contextWindow: 100000, maxTokens: 4096 }] });
  runtime.registerNativeProvider(faux.provider);
  const manager = SessionManager.create(dir, dir);
  for (let i = 0; i < 4; i++) {
    manager.appendMessage({ role: "user", content: "Saved facts to compact. ".repeat(1000), timestamp: 1 });
    manager.appendMessage(fauxAssistantMessage("Saved answer. ".repeat(1000)));
  }
  const services = await createAgentSessionServices({ cwd: dir, agentDir: dir, modelRuntime: runtime,
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 50 }, retry: { enabled: false } }),
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, extensionFactories: [
      createUsageRecordingExtension(),
      { name: "scripted-summary", factory: (pi) => { pi.on("session_before_compact", (event) => ({ compaction: { summary: "A short saved summary.", firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } })); } },
    ] },
  });
  const { session } = await createAgentSessionFromServices({ services, sessionManager: manager, model: faux.getModel(), tools: [] });
  t.after(() => session.dispose());
  await session.bindExtensions({ mode: "rpc" });
  await session.compact();
  const entries = SessionManager.open(manager.getSessionFile()).getEntries();
  const receipt = entries.find((entry) => entry.type === "custom" && entry.customType === "pi-web-compaction-usage");
  const compaction = entries.find((entry) => entry.type === "compaction");
  assert.ok(receipt);
  assert.equal(receipt.data.compactionId, compaction.id);
  assert.ok(receipt.data.estimatedTokensAfter > 0);
  assert.equal(manager.buildSessionProjection().messages.some((message) => JSON.stringify(message).includes("pi-web-compaction-usage")), false);
  const { readSessionUsage } = await jiti.import("./session-usage-reader.ts");
  const details = readSessionUsage(entries, receipt.id);
  assert.equal(details.compaction.estimatedTokensAfter, receipt.data.estimatedTokensAfter);
  assert.equal(details.context.source, "estimate");
});
