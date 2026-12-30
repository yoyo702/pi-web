import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { createJiti } from "jiti";
import { ModelRuntime, SessionManager, SettingsManager, createAgentSessionServices, createAgentSessionFromServices } from "@earendil-works/pi-coding-agent";
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";

const { AgentSessionWrapper } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./rpc-manager.ts");

test("real Pi SDK keeps the in-flight reasoning setting and applies a running change to the next request", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-live-reasoning-"));
  let wrapper;
  let releaseFirst;
  let prompt;
  t.after(async () => {
    releaseFirst?.();
    await prompt;
    await wrapper?.destroy();
    rmSync(dir, { recursive: true, force: true });
  });
  const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, modelsStorePath: join(dir, "models.json"), refreshOnCreate: false });
  const faux = fauxProvider({ provider: "live-reasoning-test", models: [{ id: "reasoning-model", reasoning: true, contextWindow: 128000, maxTokens: 8192 }] });
  runtime.registerNativeProvider(faux.provider);
  const manager = SessionManager.create(dir, dir);
  const services = await createAgentSessionServices({ cwd: dir, agentDir: dir, modelRuntime: runtime,
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true },
  });
  let toolCalls = 0;
  const { session } = await createAgentSessionFromServices({ services, sessionManager: manager, model: faux.getModel(), tools: ["noop"], customTools: [{
    name: "noop", label: "Continue", description: "Continue the scripted task", parameters: Type.Object({}),
    async execute() { toolCalls++; return { content: [{ type: "text", text: "Done" }], details: {} }; },
  }] });
  await session.bindExtensions({ mode: "rpc" });
  wrapper = new AgentSessionWrapper(session);
  wrapper.start();
  session.setThinkingLevel("high");
  let requestStarted;
  const started = new Promise((resolve) => { requestStarted = resolve; });
  const gate = new Promise((resolve) => { releaseFirst = resolve; });
  const optionsSeen = [];
  faux.setResponses([
    async (_context, options) => {
      optionsSeen.push(options);
      requestStarted();
      await gate;
      return fauxAssistantMessage(fauxToolCall("noop", {}), { stopReason: "toolUse" });
    },
    (_context, options) => { optionsSeen.push(options); return fauxAssistantMessage("Task finished"); },
  ]);
  prompt = session.prompt("Continue after one tool call");
  await started;
  assert.equal(wrapper.isRunning(), true);
  assert.equal(optionsSeen[0].reasoning, "high");
  await wrapper.send({ type: "set_thinking_level", level: "medium" });
  assert.equal(session.thinkingLevel, "medium");
  assert.equal(wrapper.isRunning(), true);
  assert.equal(optionsSeen[0].reasoning, "high");
  assert.equal(optionsSeen[0].signal?.aborted, false);
  releaseFirst();
  await prompt;
  assert.equal(optionsSeen.length, 2);
  assert.equal(optionsSeen[1].reasoning, "medium");
  assert.equal(toolCalls, 1);
  assert.equal(manager.getSessionId(), session.sessionId);
  assert.equal(manager.getEntries().filter((entry) => entry.type === "thinking_level_change").at(-1).thinkingLevel, "medium");
  assert.equal(session.messages.at(-1).content[0].text, "Task finished");
});
