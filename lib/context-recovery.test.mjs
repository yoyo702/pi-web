import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";
import { SessionManager, ModelRuntime, SettingsManager, createAgentSessionServices, createAgentSessionFromServices } from "@earendil-works/pi-coding-agent";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { execFileSync } from "node:child_process";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { createContextRecovery, createContextRecoveryExtension, summarizeBoundedTranscript, transcriptText, takeTextChunk, estimateRequestTokens, contextInputBudget, contextRequestLimit, preparationContextTokens, readLiveContextUsage, recoveryTimeBudget } = await jiti.import("./context-recovery.ts");
const { createContextRecoveryBackup } = await jiti.import("./context-recovery-backup.ts");
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const { contextCompactionLabel } = await jiti.import("./context-recovery-status.ts");
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const assistant = (text) => ({ role: "assistant", content: [{ type: "text", text }], api: "test", provider: "test", model: "test", usage, stopReason: "stop", timestamp: 1 });
const user = (text) => ({ role: "user", content: text, timestamp: 1 });

function fixture(t, { magic = true, failure, cancel = true, unrelatedCancel = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pi-context-recovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manager = SessionManager.create(dir, dir);
  manager.appendMessage(user("Old implementation and requirements. ".repeat(7000)));
  manager.appendMessage(assistant("Old successful response"));
  const keep = manager.appendMessage(user("Latest pending question"));
  const requests = [];
  let compactions = 0;
  const extension = { path: magic ? "/node_modules/@cortexkit/pi-magic-context/dist/index.js" : "/other-extension.js", handlers: new Map([["session_before_compact", [async () => cancel ? { cancel: true } : undefined]]]) };
  const runner = {
    getRegisteredCommands: () => magic ? [{ invocationName: "ctx-wrapup" }] : [],
    async emit(event) { return unrelatedCancel ? { cancel: true } : extension.handlers.get("session_before_compact")[0](event); },
  };
  const session = {
    model: { provider: "test", id: "test", contextWindow: 100000, maxTokens: 8192 },
    modelRuntime: { async completeSimple(model, context, options) {
      requests.push({ model, context, options });
      if (failure) return { ...assistant("Incomplete"), stopReason: failure, errorMessage: "Summary failed" };
      return assistant("Goal: finish the existing implementation. Preserve the latest pending question and exact paths. Remaining work: verify and deploy.");
    } },
    agent: { transformContext: async (messages) => messages },
    extensionRunner: runner, sessionManager: manager, autoCompactionEnabled: true,
    resourceLoader: { getExtensions: () => ({ extensions: [extension] }) },
    async compact() {
      compactions++;
      const entries = manager.getBranch();
      const preparation = {
        firstKeptEntryId: keep, messagesToSummarize: entries.filter((entry) => entry.type === "message" && entry.id !== keep).map((entry) => entry.message),
        turnPrefixMessages: [], isSplitTurn: false, tokensBefore: estimateRequestTokens(manager.buildSessionProjection().messages),
        fileOps: { read: new Set(["/repo/a.ts"]), edited: new Set(["/repo/b.ts"]), written: new Set() },
      };
      const result = await runner.emit({ type: "session_before_compact", reason: "manual", willRetry: false, preparation, signal: new AbortController().signal });
      if (result?.cancel) throw new Error("Compaction cancelled");
      if (result?.compaction) {
        const next = result.compaction;
        manager.appendCompaction(next.summary, next.firstKeptEntryId, next.tokensBefore, next.details, true);
      }
      return result;
    },
  };
  return { session, manager, requests, keep, compactions: () => compactions };
}

async function sdkFixture(t, hooks = () => {}, initialMessages = []) {
  const dir = mkdtempSync(join(tmpdir(), "pi-recovery-pipeline-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, modelsStorePath: join(dir, "models.json"), refreshOnCreate: false });
  const faux = fauxProvider({ provider: "pipeline-test", models: [{ id: "test", contextWindow: 100000, maxTokens: 4096 }] });
  runtime.registerNativeProvider(faux.provider);
  faux.setResponses(Array.from({ length: 100 }, () => fauxAssistantMessage("Valid recovery summary.")));
  const manager = SessionManager.create(dir, dir);
  manager.appendModelChange(faux.getModel().provider, faux.getModel().id);
  for (const message of initialMessages) manager.appendMessage(message);
  const appendHistory = () => {
    for (let i = 0; i < 4; i++) {
      manager.appendMessage(user("Original facts. ".repeat(1000)));
      manager.appendMessage(fauxAssistantMessage("Previous answer."));
    }
    manager.appendMessage(user("Latest pending question"));
  };
  appendHistory();
  const services = await createAgentSessionServices({
    cwd: dir, agentDir: dir, modelRuntime: runtime,
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: true, reserveTokens: 4096, keepRecentTokens: 1000 } }),
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, extensionFactories: [
      { name: "recovery-regression-hooks", factory: hooks }, createContextRecoveryExtension(),
    ] },
  });
  const { session } = await createAgentSessionFromServices({ services, sessionManager: manager, model: faux.getModel(), tools: [] });
  t.after(() => session.dispose());
  await session.bindExtensions({ mode: "rpc" });
  return { session, manager, runtime, faux, appendHistory };
}

test("bounded summaries preserve SDK header hooks and disable summary cache writes", async (t) => {
  const { session, runtime } = await sdkFixture(t, (pi) => {
    pi.on("before_provider_headers", (event) => { event.headers["x-required-routing"] = "test-route"; });
  });
  const requests = [];
  const original = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = (model, context, options) => {
    requests.push({ options, headers: options.transformHeaders?.({ "x-existing": "keep" }) });
    return original(model, context, options);
  };
  await createContextRecovery(session).compact();
  assert.ok(requests.length > 1);
  const ids = new Set();
  for (const { options, headers } of requests) {
    assert.deepEqual(await headers, { "x-existing": "keep", "x-required-routing": "test-route" });
    assert.equal(options.cacheRetention, "none");
    assert.ok(options.sessionId);
    assert.notEqual(options.sessionId, session.sessionId, "summary must not replace the live session cache");
    ids.add(options.sessionId);
  }
  assert.equal(ids.size, requests.length);
});

test("SDK compaction never sends excluded shell commands or output to summary requests", async (t) => {
  const hidden = { role: "bashExecution", command: "hidden-command-marker", output: "hidden-output-marker".repeat(5000), excludeFromContext: true, timestamp: 1 };
  const visible = { role: "bashExecution", command: "visible-command-marker", output: "visible-output-marker", excludeFromContext: false, exitCode: 7, timestamp: 2 };
  const { session, manager, faux } = await sdkFixture(t, undefined, [hidden, visible]);
  const requests = [];
  faux.setResponses(Array.from({ length: 100 }, () => (context) => {
    requests.push(JSON.stringify(context));
    return fauxAssistantMessage("Validated visible facts only.");
  }));
  await createContextRecovery(session).compact();
  assert.ok(requests.length > 1);
  assert.doesNotMatch(requests.join("\n"), /hidden-command-marker|hidden-output-marker/);
  assert.match(requests.join("\n"), /visible-command-marker/);
  assert.match(requests.join("\n"), /visible-output-marker/);
  assert.match(requests.join("\n"), /exited with code 7/);
  const summaries = manager.getEntries().filter((entry) => entry.type === "compaction");
  assert.ok(summaries.length > 0);
  assert.doesNotMatch(JSON.stringify(summaries), /hidden-command-marker|hidden-output-marker/);
  assert.match(readFileSync(manager.getSessionFile(), "utf8"), /hidden-output-marker/, "local history remains intact");
});

test("summary serialization applies SDK conversion before reading custom-role contents", () => {
  const text = transcriptText([
    { role: "branchSummary", summary: "Visible branch facts", fromId: "branch", timestamp: 1 },
    { role: "custom", customType: "note", content: "Visible custom facts", timestamp: 1 },
    { role: "unknown-extension-role", content: "Hidden unsupported role", timestamp: 1 },
    { role: "bashExecution", command: "Hidden truthy command", output: "Hidden truthy output", excludeFromContext: true, timestamp: 1 },
    { ...assistant("Done"), content: [{ type: "toolCall", id: "t", name: "write", arguments: { data: "Visible tool argument" } }] },
  ]);
  assert.match(text, /Visible branch facts/);
  assert.match(text, /Visible custom facts/);
  assert.match(text, /Visible tool argument/);
  assert.doesNotMatch(text, /Hidden/);
});

test("every summary request preserves asynchronous payload mutations and replacement hooks", async (t) => {
  let hookCalls = 0;
  const { session, faux } = await sdkFixture(t, (pi) => {
    pi.on("before_provider_request", async (event) => {
      await Promise.resolve();
      event.payload.mutated = "required-mutation";
    });
    pi.on("before_provider_request", async (event) => {
      hookCalls++;
      return { ...event.payload, replaced: "required-replacement" };
    });
  });
  const payloads = [];
  faux.setResponses(Array.from({ length: 100 }, () => async (context, options, _state, model) => {
    assert.equal(options.onPayload, session.agent.onPayload);
    const payload = await options.onPayload({ messages: context.messages, keep: "original" }, model);
    payloads.push(payload);
    return fauxAssistantMessage("Valid recovery summary.");
  }));
  await createContextRecovery(session).compact();
  assert.ok(payloads.length > 1);
  assert.equal(hookCalls, payloads.length);
  for (const payload of payloads) {
    assert.equal(payload.keep, "original");
    assert.equal(payload.mutated, "required-mutation");
    assert.equal(payload.replaced, "required-replacement");
  }
});

for (const hook of ["session_compact", "session_compact_failed"]) {
  for (const end of ["timeout", "cancel"]) test(`${end} unwinds the SDK writer when ${hook} ignores cancellation`, async (t) => {
    let entered, release;
    let calls = 0;
    const started = new Promise((resolve) => { entered = resolve; });
    const { session, manager, faux, appendHistory } = await sdkFixture(t, (pi) => {
      pi.on(hook, async () => {
        if (++calls !== 1) return;
        entered();
        await new Promise((resolve) => { release = resolve; });
      });
    });
    t.after(() => release?.());
    if (hook === "session_compact_failed") faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "Permanent summary failure" })]);
    const recovery = createContextRecovery(session, { timeoutMs: end === "timeout" ? 200 : 2000 });
    const pending = recovery.compact();
    const rejected = assert.rejects(pending, hook === "session_compact_failed" ? /Permanent summary failure/ : end === "timeout" ? /exceeded/ : /cancelled/);
    await started;
    if (end === "cancel") recovery.cancel();
    await rejected;
    assert.equal(session.isCompacting, false, "SDK cleanup must finish before recovery releases its writer");
    assert.equal(recovery.getStatus().status, end === "cancel" ? "cancelled" : "failed");
    // A new operation is safe before the abandoned extension Promise resolves.
    faux.setResponses(Array.from({ length: 100 }, () => fauxAssistantMessage("New valid summary.")));
    appendHistory();
    await recovery.compact();
    const committed = readFileSync(manager.getSessionFile(), "utf8");
    release();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(session.isCompacting, false);
    assert.equal(recovery.getStatus().status, "completed");
    assert.equal(readFileSync(manager.getSessionFile(), "utf8"), committed, "late hook completion must not write another checkpoint");
  });
}

test("oversized fork history is checkpointed before a normal request; original entries and pending question survive", async (t) => {
  const { session, manager, requests, keep, compactions } = fixture(t);
  const original = readFileSync(manager.getSessionFile(), "utf8");
  const originalId = manager.getSessionId();
  const recovery = createContextRecovery(session);
  await Promise.all([recovery.prepare(), recovery.prepare()]);
  assert.equal(compactions(), 1);
  assert.equal(manager.getSessionId(), originalId);
  assert.ok(readFileSync(manager.getSessionFile(), "utf8").startsWith(original));
  assert.equal(manager.getEntry(keep).message.content, "Latest pending question");
  assert.ok(manager.buildSessionProjection().messages.some((message) => message.role === "user" && message.content === "Latest pending question"));
  assert.ok(estimateRequestTokens(manager.buildSessionProjection().messages) < contextInputBudget(session.model));
  assert.ok(requests.length > 1);
  await recovery.prepare();
  assert.equal(compactions(), 1);
});

test("a 28% live context is not forcibly compacted because a plugin retains 65%+ raw history", async (t) => {
  let transforms = 0;
  const { session, manager, faux } = await sdkFixture(t, (pi) => {
    pi.on("context", (event) => {
      transforms++;
      return { messages: event.messages.filter((message) => !(message.role === "user" && typeof message.content === "string" && message.content.startsWith("Already reclaimed tool history"))) };
    });
  });
  await session.setModel({ ...faux.getModel(), contextWindow: 1000000, maxTokens: 128000 });
  manager.appendMessage(user("Already reclaimed tool history. " + "x".repeat(2300000)));
  manager.appendMessage({ ...fauxAssistantMessage("Last measured reply"), provider: session.model.provider, model: session.model.id, usage: { ...usage, input: 2, cacheRead: 279544, cacheWrite: 522, output: 871, totalTokens: 280939 } });
  const raw = estimateRequestTokens(manager.buildSessionProjection().messages);
  assert.ok(raw > contextInputBudget(session.model));
  assert.equal(session.getContextUsage().tokens, 280939);
  assert.deepEqual(preparationContextTokens(session), { tokens: 280939, source: "provider_usage" });
  const original = readFileSync(manager.getSessionFile(), "utf8");
  const recovery = createContextRecovery(session);
  await recovery.prepare();
  assert.equal(recovery.getStatus(), null);
  assert.equal(transforms, 0, "preflight must not run extension context hooks a second time");
  assert.equal(readFileSync(manager.getSessionFile(), "utf8"), original);
  const requests = [];
  faux.setResponses([(context) => { requests.push(context); return fauxAssistantMessage("Continued without a summary."); }]);
  await session.prompt("Continue");
  assert.equal(requests.length, 1);
  assert.ok(transforms > 0);
  assert.ok(!JSON.stringify(requests[0]).includes("Already reclaimed tool history"));
  assert.equal(manager.getEntries().some((entry) => entry.type === "compaction"), false);
});

test("edited projections and a different model cannot reuse an old low context reading", async (t) => {
  for (const invalidation of ["edit", "model", "unknown"]) {
    const { session, manager, compactions } = fixture(t);
    const measured = manager.appendMessage({ ...assistant("Measured reply"), usage: { ...usage, input: 28000, output: 100, totalTokens: 28100 } });
    session.getContextUsage = () => ({ tokens: 28100, percent: 28.1, contextWindow: 100000 });
    assert.equal(preparationContextTokens(session).source, "provider_usage");
    if (invalidation === "edit") manager.appendContextEdit(measured, { role: "assistant", content: [{ type: "text", text: "Replacement" }] });
    if (invalidation === "model") session.model = { ...session.model, id: "another-model" };
    if (invalidation === "unknown") session.getContextUsage = () => ({ tokens: null, percent: null, contextWindow: 100000 });
    assert.equal(preparationContextTokens(session).source, "text_estimate");
    await createContextRecovery(session).prepare();
    assert.equal(compactions(), 1, invalidation);
  }
});

test("pending messages count toward the live meter and still trigger early compaction", async (t) => {
  const { session, manager, compactions } = fixture(t);
  manager.appendMessage({ ...assistant("Measured reply"), usage: { ...usage, input: 28000, output: 100, totalTokens: 28100 } });
  manager.appendMessage(user("New pending request. ".repeat(10000)));
  session.getContextUsage = () => ({ tokens: 80000, percent: 80, contextWindow: 100000 });
  assert.deepEqual(preparationContextTokens(session), { tokens: 80000, source: "provider_usage" });
  await createContextRecovery(session).prepare();
  assert.equal(compactions(), 1);
});

test("explicit recovery can still compact retained history below the live usage threshold", async (t) => {
  const { session, manager, compactions } = fixture(t);
  manager.appendMessage({ ...assistant("Measured reply"), usage: { ...usage, input: 28000, output: 100, totalTokens: 28100 } });
  session.getContextUsage = () => ({ tokens: 28100, percent: 28.1, contextWindow: 100000 });
  await createContextRecovery(session).prepare(true);
  assert.equal(compactions(), 1);
});

test("every summary request stays bounded including previous summaries, Chinese and emoji", async (t) => {
  const { session, requests } = fixture(t);
  await summarizeBoundedTranscript(session, "中文🙂项目计划与验证步骤。".repeat(8000));
  assert.ok(requests.length > 1);
  for (const { context, options } of requests) {
    assert.ok(Buffer.byteLength(context.systemPrompt + context.messages[0].content, "utf8") < session.model.contextWindow * 0.45);
    assert.ok(!context.messages[0].content.includes("\uFFFD"));
    assert.equal(options.maxTokens, 8192);
    assert.match(context.systemPrompt, /under 2000 tokens/);
  }
  const [part, rest] = takeTextChunk("甲🙂乙", 7);
  assert.equal(part + rest, "甲🙂乙");
  assert.equal(part, "甲🙂");
});

test("failed, empty or aborted summaries never write a checkpoint or consume the pending question", async (t) => {
  for (const failure of ["error", "length", "aborted"]) {
    const { session, manager } = fixture(t, { failure });
    const original = readFileSync(manager.getSessionFile(), "utf8");
    await assert.rejects(createContextRecovery(session).prepare(), /Summary failed/);
    assert.equal(readFileSync(manager.getSessionFile(), "utf8"), original);
  }
  const { session } = fixture(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(summarizeBoundedTranscript(session, "Transcript", controller.signal), /abort/i);
});

test("a later summary hitting the output limit retries from the last valid cursor with more output room", async (t) => {
  const { session } = fixture(t);
  session.model.maxTokens = 32768;
  const dir = mkdtempSync(join(tmpdir(), "pi-summary-length-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkpointPath = join(dir, "progress.json");
  const requests = [];
  let firstCursor;
  session.modelRuntime.completeSimple = async (_model, context, options) => {
    requests.push({ text: context.messages[0].content, maxTokens: options.maxTokens });
    if (requests.length === 1) return assistant("First valid summary");
    if (requests.length === 2) {
      firstCursor = JSON.parse(readFileSync(checkpointPath, "utf8")).consumedChars;
      return { ...assistant("TRUNCATED SUMMARY MUST NOT BE KEPT"), stopReason: "length" };
    }
    if (requests.length === 3) {
      const checkpoint = JSON.parse(readFileSync(checkpointPath, "utf8"));
      assert.equal(checkpoint.consumedChars, firstCursor);
      assert.equal(checkpoint.segmentsCompleted, 1);
      assert.equal(checkpoint.summary, "First valid summary");
    }
    return assistant("Complete rolling summary");
  };
  const result = await summarizeBoundedTranscript(session, "Implementation facts. ".repeat(6000), undefined, { checkpointPath });
  assert.equal(result, "Complete rolling summary");
  assert.equal(requests[1].maxTokens, 8192);
  assert.equal(requests[2].maxTokens, 16384);
  assert.equal(requests[1].text, requests[2].text);
  assert.ok(!requests.some((request) => request.text.includes("TRUNCATED SUMMARY")));
  assert.doesNotMatch(readFileSync(checkpointPath, "utf8"), /TRUNCATED SUMMARY/);
});

test("at the model's output cap, length retries reduce input and are bounded without a checkpoint", async (t) => {
  const { session } = fixture(t);
  session.model.maxTokens = 1024;
  const dir = mkdtempSync(join(tmpdir(), "pi-summary-length-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkpointPath = join(dir, "progress.json");
  const requests = [];
  session.modelRuntime.completeSimple = async (_model, context, options) => {
    requests.push({ bytes: Buffer.byteLength(context.messages[0].content), maxTokens: options.maxTokens });
    return { ...assistant("Incomplete"), stopReason: "length" };
  };
  await assert.rejects(summarizeBoundedTranscript(session, "Dense facts. ".repeat(10000), undefined, { checkpointPath }), /segment 1, output limit 1024 tokens, 3 attempts/);
  assert.equal(requests.length, 3);
  assert.ok(requests.every((request) => request.maxTokens === 1024));
  assert.ok(requests[0].bytes > requests[1].bytes && requests[1].bytes > requests[2].bytes);
  assert.equal(existsSync(checkpointPath), false);
});

test("a provider can finish after a smaller segment retry when no larger output budget is available", async (t) => {
  const { session } = fixture(t);
  session.model.maxTokens = 4096;
  let attempts = 0;
  const progress = [];
  session.modelRuntime.completeSimple = async () => ++attempts === 1
    ? { ...assistant("Incomplete"), stopReason: "length" }
    : assistant("Complete concise summary");
  assert.equal(await summarizeBoundedTranscript(session, "Facts. ".repeat(10000), undefined, { onProgress: (value) => progress.push(value) }), "Complete concise summary");
  assert.ok(progress.some((value) => value.summaryAttempt === 2 && value.summaryMaxTokens === 4096));
});

test("length retries reserve the previous rolling summary before shrinking new transcript", async (t) => {
  const { session, manager } = fixture(t);
  session.model.contextWindow = 20000;
  session.model.maxTokens = 4096;
  const checkpointPath = join(manager.getCwd(), "small-window-progress.json");
  const requests = [];
  const previous = "word ".repeat(1200).trim();
  session.modelRuntime.completeSimple = async (_model, context, options) => {
    const text = context.messages[0].content;
    requests.push(text);
    assert.ok(Buffer.byteLength(context.systemPrompt + text) < 9000);
    assert.ok(Buffer.byteLength(context.systemPrompt + text) + options.maxTokens < 20000);
    if (requests.length === 1) return assistant(previous);
    if (requests.length === 2 || requests.length === 3) return { ...assistant("TRUNCATED"), stopReason: "length" };
    return assistant("Complete compact summary");
  };
  assert.equal(await summarizeBoundedTranscript(session, "History facts. ".repeat(4000), undefined, { checkpointPath }), "Complete compact summary");
  const chunks = requests.slice(1, 4).map((text) => {
    assert.ok(text.startsWith(`Previous rolling summary:\n${previous}\n\nNext transcript segment:\n`));
    return text.split("Next transcript segment:\n")[1];
  });
  assert.ok(chunks[0].length > chunks[1].length && chunks[1].length > chunks[2].length);
  assert.ok(chunks[0].startsWith(chunks[1]) && chunks[1].startsWith(chunks[2]), "all retries start at the same unconsumed cursor");
  assert.doesNotMatch(readFileSync(checkpointPath, "utf8"), /TRUNCATED/);
});

test("larger summary output allowances still leave room for input on a small-context model", async (t) => {
  const { session } = fixture(t);
  session.model.contextWindow = 10000;
  session.model.maxTokens = 9000;
  session.modelRuntime.completeSimple = async (_model, context, options) => {
    const inputBytes = Buffer.byteLength(context.systemPrompt + context.messages[0].content);
    assert.ok(inputBytes + options.maxTokens < session.model.contextWindow);
    assert.ok(options.maxTokens <= session.model.maxTokens);
    return assistant("Concise complete summary");
  };
  assert.equal(await summarizeBoundedTranscript(session, "Facts. ".repeat(2000)), "Concise complete summary");
});

test("a provider ignoring abort times out without committing its late summary, and recovery can retry", async (t) => {
  const { session, manager } = fixture(t);
  const original = readFileSync(manager.getSessionFile(), "utf8");
  const complete = session.modelRuntime.completeSimple;
  let resolveLate;
  let requestSignal;
  session.modelRuntime.completeSimple = async (_model, _context, options) => {
    requestSignal = options.signal;
    return new Promise((resolve) => { resolveLate = resolve; });
  };
  const recovery = createContextRecovery(session, { requestTimeoutMs: 15 });
  await assert.rejects(recovery.prepare(true), /summary timed out/);
  assert.equal(requestSignal.aborted, true);
  assert.equal(recovery.getStatus().status, "failed");
  assert.equal(readFileSync(manager.getSessionFile(), "utf8"), original);
  resolveLate(assistant("Late summary must never be saved"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(readFileSync(manager.getSessionFile(), "utf8"), original);
  session.modelRuntime.completeSimple = complete;
  await recovery.prepare(true);
  assert.equal(recovery.getStatus().status, "completed");
});

test("segment five retries a connection failure without replaying the four saved segments", async (t) => {
  const { session, manager } = fixture(t);
  const checkpointPath = join(manager.getCwd(), "connection-progress.json");
  const requests = [];
  const progress = [];
  const text = "Implementation facts. ".repeat(11000);
  session.modelRuntime.completeSimple = async (_model, context) => {
    requests.push(context.messages[0].content);
    if (requests.length === 5) throw new Error("Connection error.", { cause: Object.assign(new Error("private endpoint and headers must not be logged"), { code: "ECONNRESET" }) });
    if (requests.length === 6) {
      assert.equal(JSON.parse(readFileSync(checkpointPath, "utf8")).segmentsCompleted, 4);
      assert.equal(requests[5], requests[4]);
    }
    return assistant("Valid summary");
  };
  assert.equal(await summarizeBoundedTranscript(session, text, undefined, { checkpointPath, retryDelayMs: 0, onProgress: (value) => progress.push(value) }), "Valid summary");
  const retry = progress.find((value) => value.requestStage === "retry_wait");
  assert.equal(retry.segmentsCompleted, 4);
  assert.equal(retry.summaryAttempt, 1);
  assert.equal(retry.requestErrorCode, "ECONNRESET");
  assert.ok(progress.some((value) => value.summaryAttempt === 2 && value.requestStage === "requesting"));
  assert.equal(JSON.parse(readFileSync(checkpointPath, "utf8")).consumedChars, text.length);
});

test("streamed connection errors retry the same segment and discard partial summary output", async (t) => {
  const { session } = fixture(t);
  const inputs = [];
  session.modelRuntime.streamSimple = (_model, context) => {
    inputs.push(context.messages[0].content);
    const failed = inputs.length === 1;
    return {
      async *[Symbol.asyncIterator]() { yield { type: "text_delta", delta: failed ? "Partial summary" : "Valid summary" }; },
      result: async () => failed ? { ...assistant("Partial summary"), stopReason: "error", errorMessage: "Connection error." } : assistant("Valid summary"),
    };
  };
  assert.equal(await summarizeBoundedTranscript(session, "Facts", undefined, { retryDelayMs: 0 }), "Valid summary");
  assert.equal(inputs.length, 2);
  assert.equal(inputs[0], inputs[1]);
  assert.doesNotMatch(inputs[1], /Partial summary/);
});

test("connection retry exhaustion preserves the saved cursor and resumes it in a new recovery", async (t) => {
  const { session, manager } = fixture(t);
  const checkpointPath = join(manager.getCwd(), "connection-progress.json");
  let attempts = 0;
  const text = "Facts about the project. ".repeat(3000);
  session.modelRuntime.completeSimple = async () => {
    if (++attempts === 1) return assistant("Saved summary");
    return { ...assistant("Must not save"), stopReason: "error", errorMessage: "Connection error." };
  };
  await assert.rejects(summarizeBoundedTranscript(session, text, undefined, { checkpointPath, retryDelayMs: 0 }), /Connection error/);
  assert.equal(attempts, 4);
  const checkpoint = JSON.parse(readFileSync(checkpointPath, "utf8"));
  assert.equal(checkpoint.segmentsCompleted, 1);
  assert.equal(checkpoint.summary, "Saved summary");
  const progress = [];
  session.modelRuntime.completeSimple = async (_model, context) => {
    assert.ok(context.messages[0].content.startsWith("Previous rolling summary:\nSaved summary\n"));
    return assistant("Complete");
  };
  await summarizeBoundedTranscript(session, text, undefined, { checkpointPath, onProgress: (value) => progress.push(value) });
  assert.equal(progress[0].resumedSegments, 1);
});

test("permanent HTTP and billing failures do not retry even if their text mentions connection errors", async (t) => {
  for (const [status, message] of [[400, "Connection error."], [401, "Connection error."], [403, "Connection error."], [429, "insufficient_quota"], [undefined, "Authentication failed: internal server error"], [undefined, "context_length_exceeded: retry with less input"], [undefined, "Summary failed"]]) {
    const { session } = fixture(t);
    let attempts = 0;
    session.modelRuntime.completeSimple = async (_model, _context, options) => {
      attempts++;
      if (status) options.onResponse({ status });
      return { ...assistant(""), stopReason: "error", errorMessage: message };
    };
    await assert.rejects(summarizeBoundedTranscript(session, "Facts", undefined, { retryDelayMs: 0 }));
    assert.equal(attempts, 1, `HTTP ${status}: ${message}`);
  }
});

test("temporary HTTP failures retry, and the retry budget resets only after a successful segment", async (t) => {
  const { session } = fixture(t);
  let attempts = 0;
  let acceptedSegments = 0;
  session.modelRuntime.completeSimple = async (_model, _context, options) => {
    if (++attempts % 2 === 1) {
      options.onResponse({ status: 503 });
      return { ...assistant(""), stopReason: "error", errorMessage: "Upstream unavailable" };
    }
    acceptedSegments++;
    return assistant("Valid");
  };
  await summarizeBoundedTranscript(session, "Facts. ".repeat(20000), undefined, { retryDelayMs: 0 });
  assert.ok(acceptedSegments > 2);
  assert.equal(attempts, acceptedSegments * 2);
});

test("cancelling retry backoff stops promptly without another request or checkpoint", async (t) => {
  const { session, manager } = fixture(t);
  const checkpointPath = join(manager.getCwd(), "connection-progress.json");
  const controller = new AbortController();
  let attempts = 0;
  session.modelRuntime.completeSimple = async () => { attempts++; throw new Error("Connection error."); };
  await assert.rejects(summarizeBoundedTranscript(session, "Facts", controller.signal, {
    checkpointPath, retryDelayMs: 10000,
    onProgress: (value) => { if (value.requestStage === "retry_wait") controller.abort(new Error("User cancelled")); },
  }), /User cancelled/);
  assert.equal(attempts, 1);
  assert.equal(existsSync(checkpointPath), false);
});

test("the overall deadline during retry backoff retains the original request failure", async (t) => {
  const { session } = fixture(t);
  let attempts = 0;
  session.modelRuntime.completeSimple = async () => { attempts++; throw new Error("Connection error."); };
  await assert.rejects(summarizeBoundedTranscript(session, "Facts", undefined, { timeoutMs: 25, retryDelayMs: 10000 }), /Connection error/);
  assert.equal(attempts, 1);
});

test("alternating connection failures and truncated output share a finite per-segment attempt count", async (t) => {
  const { session } = fixture(t);
  let attempts = 0;
  session.modelRuntime.completeSimple = async () => {
    attempts++;
    return { ...assistant("Partial"), stopReason: attempts % 2 ? "error" : "length", errorMessage: attempts % 2 ? "Connection error." : "Output truncated" };
  };
  await assert.rejects(summarizeBoundedTranscript(session, "Facts", undefined, { retryDelayMs: 0 }), /Connection error/);
  assert.equal(attempts, 5);
});

test("cancelling a non-cooperative summary promptly settles and preserves the original checkpoint", async (t) => {
  const { session, manager } = fixture(t);
  const original = readFileSync(manager.getSessionFile(), "utf8");
  let requestStarted;
  const started = new Promise((resolve) => { requestStarted = resolve; });
  session.modelRuntime.completeSimple = async () => { requestStarted(); return new Promise(() => {}); };
  const recovery = createContextRecovery(session);
  const pending = recovery.prepare(true);
  const rejection = assert.rejects(pending, /cancelled/);
  await started;
  recovery.cancel();
  await rejection;
  assert.equal(recovery.getStatus().status, "cancelled");
  assert.equal(readFileSync(manager.getSessionFile(), "utf8"), original);
});

test("the total deadline stops a multi-segment recovery and progress advances by completed bytes", async (t) => {
  const { session, manager } = fixture(t);
  const original = readFileSync(manager.getSessionFile(), "utf8");
  session.modelRuntime.completeSimple = async () => { await new Promise((resolve) => setTimeout(resolve, 15)); return assistant("Summary"); };
  const progress = [];
  const recovery = createContextRecovery(session, { timeoutMs: 40, requestTimeoutMs: 1000, onProgress: (next) => progress.push(next) });
  await assert.rejects(recovery.prepare(true), /exceeded|timeout/i);
  assert.equal(recovery.getStatus().status, "failed");
  assert.ok(progress.some((item) => item.completedBytes > 0 && item.status === "running"));
  assert.equal(readFileSync(manager.getSessionFile(), "utf8"), original);
});

test("a stuck extension hook can be cancelled before any summary or checkpoint", async (t) => {
  const { session, manager, requests } = fixture(t);
  const original = readFileSync(manager.getSessionFile(), "utf8");
  let hookStarted;
  const started = new Promise((resolve) => { hookStarted = resolve; });
  session.extensionRunner.emit = async () => { hookStarted(); return new Promise(() => {}); };
  const recovery = createContextRecovery(session);
  const pending = recovery.prepare(true);
  const rejection = assert.rejects(pending, /cancelled/);
  await started;
  recovery.cancel();
  await rejection;
  assert.equal(requests.length, 0);
  assert.equal(readFileSync(manager.getSessionFile(), "utf8"), original);
});

test("background recovery returns before the model, exposes progress to another caller, and can be cancelled", async (t) => {
  const { session, manager } = fixture(t);
  const original = readFileSync(manager.getSessionFile(), "utf8");
  Object.assign(session, { sessionId: manager.getSessionId(), sessionFile: manager.getSessionFile(), isStreaming: false, isCompacting: false, isBashRunning: false, getContextUsage: () => null,
    getSteeringMessages: () => [], getFollowUpMessages: () => [], dispose() {} });
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = manager.getCwd();
  t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; });
  let requestStarted;
  const started = new Promise((resolve) => { requestStarted = resolve; });
  session.modelRuntime.completeSimple = async () => { requestStarted(); return new Promise(() => {}); };
  const wrapper = new AgentSessionWrapper(session);
  const pushed = [];
  wrapper.onEvent((event) => { if (event.type === "context_recovery") pushed.push(event); });
  t.after(() => wrapper.destroy());
  assert.deepEqual(await wrapper.send({ type: "recover_context", background: true }), { started: true });
  await started;
  const state = await wrapper.send({ type: "get_state" });
  assert.equal(state.contextRecovery.status, "running");
  assert.equal(state.contextRecovery.phase, "summarizing");
  assert.ok(pushed.some((event) => event.isCompacting && event.progress.phase === "summarizing"));
  assert.ok(state.contextRecovery.backup.endsWith(".bak"));
  await assert.rejects(wrapper.send({ type: "recover_context", background: true }), /running turn/);
  await wrapper.send({ type: "abort_compaction" });
  for (let i = 0; i < 20 && wrapper.isRunning(); i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(wrapper.isRunning(), false);
  assert.equal((await wrapper.send({ type: "get_state" })).contextRecovery.status, "cancelled");
  assert.equal(pushed.at(-1).isCompacting, false);
  session.isCompacting = true;
  assert.equal((await wrapper.send({ type: "get_state" })).contextRecovery, null);
  session.isCompacting = false;
  assert.equal(readFileSync(manager.getSessionFile(), "utf8"), original);
});

test("chat labels distinguish preparation, summary progress, saving and cleanup from Thinking", () => {
  const progress = { status: "running", phase: "summarizing", startedAt: 1, updatedAt: 1, totalBytes: 1000, completedBytes: 800, segmentsCompleted: 4 };
  assert.equal(contextCompactionLabel(null), "Compacting context...");
  assert.equal(contextCompactionLabel(progress), "Compacting context · 80% saved · segment 5");
  assert.equal(contextCompactionLabel({ ...progress, requestStage: "retry_wait", summaryAttempt: 1 }), "Retrying context summary · 80% saved · segment 5 · attempt 2");
  assert.equal(contextCompactionLabel({ ...progress, requestStage: "receiving_summary", outputChars: 1200 }), "Compacting context · 80% saved · segment 5 · 1,200 chars received");
  assert.equal(contextCompactionLabel({ ...progress, requestStage: "receiving_summary", outputChars: 1500 }), "Compacting context · 80% saved · segment 5 · 1,500 chars received");
  assert.equal(contextCompactionLabel({ ...progress, requestStage: "requesting" }), "Compacting context · 80% saved · segment 5 · waiting for provider");
  assert.equal(contextCompactionLabel({ ...progress, requestStage: "response_received" }), "Compacting context · 80% saved · segment 5 · waiting for summary output");
  assert.equal(contextCompactionLabel({ ...progress, phase: "preparing" }), "Preparing context compaction...");
  assert.equal(contextCompactionLabel({ ...progress, phase: "saving" }), "Saving compacted context...");
  assert.equal(contextCompactionLabel({ ...progress, status: "failed" }), "Context compaction failed; finishing cleanup...");
});

test("a background failure before summarization becomes a terminal error instead of staying in recovery", async (t) => {
  const { session, manager } = fixture(t);
  Object.assign(session, { sessionId: manager.getSessionId(), sessionFile: join(manager.getCwd(), "missing.jsonl"),
    isStreaming: false, isCompacting: false, isBashRunning: false, getContextUsage: () => null,
    getSteeringMessages: () => [], getFollowUpMessages: () => [], dispose() {} });
  const wrapper = new AgentSessionWrapper(session);
  t.after(() => wrapper.destroy());
  assert.deepEqual(await wrapper.send({ type: "recover_context", background: true }), { started: true });
  for (let i = 0; i < 20 && wrapper.isRunning(); i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(wrapper.isRunning(), false);
  const state = await wrapper.send({ type: "get_state" });
  assert.equal(state.contextRecovery.status, "failed");
  assert.match(state.contextRecovery.error, /ENOENT/);
});

test("long histories reserve time for streaming requests while keeping the total within 15–60 minutes", () => {
  assert.equal(recoveryTimeBudget(10000, 225000), 900000);
  assert.ok(recoveryTimeBudget(2_000_000, 225000) > 900000);
  assert.ok(recoveryTimeBudget(2_000_000, 225000, 600000) > recoveryTimeBudget(2_000_000, 225000, 120000));
  assert.equal(recoveryTimeBudget(100_000_000, 225000), 3600000);
});

test("completed segments persist privately across a failed recovery and are skipped on retry", async (t) => {
  const { session, manager } = fixture(t);
  const file = join(manager.getCwd(), "progress", "checkpoint.json");
  const original = readFileSync(manager.getSessionFile(), "utf8");
  const complete = session.modelRuntime.completeSimple;
  let calls = 0;
  session.modelRuntime.completeSimple = async (...args) => {
    if (++calls === 3) throw new Error("Transient failure on segment 3");
    return complete(...args);
  };
  const recovery = createContextRecovery(session, { checkpointPath: file });
  await assert.rejects(recovery.prepare(true), /Transient failure/);
  const checkpoint = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(checkpoint.segmentsCompleted, 2);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(join(manager.getCwd(), "progress")).mode & 0o777, 0o700);
  assert.equal(readFileSync(manager.getSessionFile(), "utf8"), original);
  const nextProgress = [];
  // A fresh summarizer reads the disk cursor; no in-memory summary is reused.
  session.modelRuntime.completeSimple = async (_model, context) => {
    nextProgress.push(context.messages[0].content);
    return assistant("Resumed summary");
  };
  await recovery.prepare(true);
  assert.equal(recovery.getStatus().resumedSegments, 2);
  assert.ok(nextProgress[0].startsWith(`Previous rolling summary:\n${checkpoint.summary}`));
  assert.equal(existsSync(file), false);
  assert.ok(readFileSync(manager.getSessionFile(), "utf8").startsWith(original));
});

test("a checkpoint is ignored after history or model changes", async (t) => {
  const { session, manager } = fixture(t);
  const file = join(manager.getCwd(), "checkpoint.json");
  const text = "History facts and paths. ".repeat(10000);
  let calls = 0;
  session.modelRuntime.completeSimple = async () => {
    if (++calls === 2) throw new Error("Interrupted");
    return assistant("First rolling summary");
  };
  await assert.rejects(summarizeBoundedTranscript(session, text, undefined, { checkpointPath: file }), /Interrupted/);
  const checkpoint = readFileSync(file, "utf8");
  const requests = [];
  session.modelRuntime.completeSimple = async (_model, context) => { requests.push(context.messages[0].content); return assistant("Changed history summary"); };
  await summarizeBoundedTranscript(session, text + "New user requirement", undefined, { checkpointPath: file });
  assert.ok(requests[0].startsWith("Transcript:\n"));
  // Restore the old journal to check a model change independently.
  const { writeFileSync } = await import("node:fs");
  writeFileSync(file, checkpoint);
  requests.length = 0;
  session.model.id = "another-model";
  await summarizeBoundedTranscript(session, text, undefined, { checkpointPath: file });
  assert.ok(requests[0].startsWith("Transcript:\n"));
});

test("a later cleanup deadline cannot replace the original summary timeout", async (t) => {
  const { session } = fixture(t);
  session.modelRuntime.completeSimple = async () => new Promise(() => {});
  const compact = session.compact;
  session.compact = async () => {
    try { return await compact(); }
    catch (cause) { await new Promise((resolve) => setTimeout(resolve, 60)); throw cause; }
  };
  const recovery = createContextRecovery(session, { requestTimeoutMs: 10, timeoutMs: 40 });
  const pending = recovery.prepare(true);
  const rejection = assert.rejects(pending, /summary timed out/);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(recovery.getStatus().status, "failed");
  assert.match(recovery.getStatus().error, /summary timed out/);
  await rejection;
  assert.match(recovery.getStatus().error, /summary timed out/);
});

test("stream progress distinguishes provider response from summary output", async (t) => {
  const { session } = fixture(t);
  const events = [];
  session.modelRuntime.streamSimple = (_model, _context, options) => ({
    async *[Symbol.asyncIterator]() {
      options.onResponse({ status: 200 });
      yield { type: "text_delta", delta: "Summary" };
    },
    result: async () => assistant("Summary"),
  });
  await summarizeBoundedTranscript(session, "Short transcript", undefined, { onProgress: (status) => events.push(status) });
  assert.ok(events.some((event) => event.requestStage === "requesting"));
  assert.ok(events.some((event) => event.requestStage === "response_received" && event.responseStatus === 200));
  assert.ok(events.some((event) => event.requestStage === "receiving_summary" && event.outputChars === 7));
});

test("ongoing text and thinking can outlive the idle limit; the SDK receives the longer absolute deadline", async (t) => {
  const { session } = fixture(t);
  const progress = [];
  let providerOptions;
  const started = Date.now();
  session.modelRuntime.streamSimple = (_model, _context, options) => {
    providerOptions = options;
    return {
      async *[Symbol.asyncIterator]() {
        options.onResponse({ status: 200 });
        for (let i = 0; i < 8; i++) {
          await new Promise((resolve) => setTimeout(resolve, 30));
          yield { type: i % 2 ? "text_delta" : "thinking_delta", delta: "progress" };
        }
      },
      result: async () => assistant("Complete valid summary"),
    };
  };
  assert.equal(await summarizeBoundedTranscript(session, "Transcript", undefined, {
    requestTimeoutMs: 150, requestMaxDurationMs: 1000, onProgress: (status) => progress.push(status),
  }), "Complete valid summary");
  assert.ok(Date.now() - started > 150);
  assert.equal(providerOptions.timeoutMs, 1000);
  assert.equal(providerOptions.maxRetries, 0);
  assert.ok(progress.some((status) => status.requestIdleTimeoutMs === 150 && status.requestMaxDurationMs === 1000));
});

test("a silent stream preserves three completed segments and retries the exact unconsumed fourth segment", async (t) => {
  const { session, manager } = fixture(t);
  const original = readFileSync(manager.getSessionFile(), "utf8");
  const checkpointPath = join(manager.getCwd(), "progress.json");
  const text = "History facts and exact paths. ".repeat(12000);
  let calls = 0;
  let fourthRequest;
  const progress = [];
  session.modelRuntime.streamSimple = (_model, context, options) => {
    const fail = ++calls === 4;
    if (fail) fourthRequest = context.messages[0].content;
    return {
      async *[Symbol.asyncIterator]() {
        options.onResponse({ status: 200 });
        yield { type: "text_delta", delta: fail ? "Invalid partial summary" : "Valid summary" };
        if (fail) await new Promise(() => {});
      },
      result: async () => assistant("Valid summary"),
    };
  };
  await assert.rejects(summarizeBoundedTranscript(session, text, undefined, {
    checkpointPath, requestTimeoutMs: 30, requestMaxDurationMs: 1000, onProgress: (status) => progress.push(status),
  }), /timed out.*without new output/);
  assert.equal(calls, 4);
  const saved = JSON.parse(readFileSync(checkpointPath, "utf8"));
  assert.equal(saved.segmentsCompleted, 3);
  assert.equal(saved.summary, "Valid summary");
  assert.doesNotMatch(saved.summary, /Invalid partial/);
  const last = progress.at(-1);
  assert.equal(last.segmentsCompleted, 3);
  assert.equal(last.responseStatus, 200);
  assert.equal(last.outputChars, "Invalid partial summary".length);
  const retried = [];
  session.modelRuntime.streamSimple = (_model, context) => {
    retried.push(context.messages[0].content);
    return { async *[Symbol.asyncIterator]() { yield { type: "text_delta", delta: "Resumed" }; }, result: async () => assistant("Resumed") };
  };
  await summarizeBoundedTranscript(session, text, undefined, { checkpointPath, onProgress: (status) => progress.push(status) });
  assert.equal(retried[0], fourthRequest);
  assert.equal(progress.at(-1).resumedSegments, 3);
  assert.equal(readFileSync(manager.getSessionFile(), "utf8"), original);
});

test("HTTP headers, pings and empty deltas cannot keep a stalled summary alive", async (t) => {
  const { session } = fixture(t);
  let signal;
  session.modelRuntime.streamSimple = (_model, _context, options) => {
    signal = options.signal;
    return {
      async *[Symbol.asyncIterator]() {
        options.onResponse({ status: 200 });
        while (!signal.aborted) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          yield { type: "start" };
          yield { type: "text_delta", delta: "" };
        }
      },
      result: async () => assistant("Must not be saved"),
    };
  };
  await assert.rejects(summarizeBoundedTranscript(session, "Transcript", undefined, {
    requestTimeoutMs: 40, requestMaxDurationMs: 1000,
  }), /without new output/);
  assert.equal(signal.aborted, true);
});

for (const limit of ["request", "overall"]) test(`even continuous output remains bounded by the ${limit} deadline`, async (t) => {
  const { session, manager } = fixture(t);
  const checkpointPath = join(manager.getCwd(), "must-not-save.json");
  let signal;
  session.modelRuntime.streamSimple = (_model, _context, options) => {
    signal = options.signal;
    return {
      async *[Symbol.asyncIterator]() {
        options.onResponse({ status: 200 });
        while (!signal.aborted) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          yield { type: "text_delta", delta: "Still producing output" };
        }
      },
      result: async () => assistant("Incomplete output must not be saved"),
    };
  };
  await assert.rejects(summarizeBoundedTranscript(session, "Transcript", undefined, {
    checkpointPath, requestTimeoutMs: 200, requestMaxDurationMs: limit === "request" ? 60 : 1000, timeoutMs: limit === "overall" ? 60 : 1000,
  }), limit === "request" ? /maximum request duration/ : /timeout/i);
  assert.equal(signal.aborted, true);
  assert.equal(existsSync(checkpointPath), false);
});

test("cancelling during ongoing summary output stops promptly without saving partial text", async (t) => {
  const { session, manager } = fixture(t);
  const controller = new AbortController();
  const checkpointPath = join(manager.getCwd(), "cancelled.json");
  session.modelRuntime.streamSimple = (_model, _context, options) => ({
    async *[Symbol.asyncIterator]() {
      options.onResponse({ status: 200 });
      yield { type: "thinking_delta", delta: "Partial reasoning" };
      controller.abort(new Error("User cancelled summary"));
      await new Promise(() => {});
    },
    result: async () => assistant("Never commit"),
  });
  await assert.rejects(summarizeBoundedTranscript(session, "Transcript", controller.signal, { checkpointPath }), /User cancelled summary/);
  assert.equal(existsSync(checkpointPath), false);
});

test("unrelated extension cancellation and disabled auto-compaction are respected", async (t) => {
  const unrelated = fixture(t, { magic: false });
  const original = readFileSync(unrelated.manager.getSessionFile(), "utf8");
  await assert.rejects(createContextRecovery(unrelated.session).prepare(), /cancelled/);
  assert.equal(readFileSync(unrelated.manager.getSessionFile(), "utf8"), original);
  const disabled = fixture(t);
  disabled.session.autoCompactionEnabled = false;
  await createContextRecovery(disabled.session).prepare();
  assert.equal(disabled.compactions(), 0);
  const otherFirst = fixture(t, { unrelatedCancel: true });
  await assert.rejects(createContextRecovery(otherFirst.session).prepare(), /cancelled/);
  assert.equal(otherFirst.requests.length, 0);
});

test("final transformed context is guarded even when a plugin reports stale low usage", async (t) => {
  const { session } = fixture(t);
  session.agent.transformContext = async () => [user("Unexpected plugin expansion".repeat(20000))];
  const recovery = createContextRecovery(session);
  recovery.install();
  await assert.rejects(session.agent.transformContext([user("Small original input")]), /context_length_exceeded/);
  // Reinstall after reload wraps the new transform, without stacking the previous guard.
  session.agent.transformContext = async (messages) => messages;
  recovery.install();
  assert.deepEqual(await session.agent.transformContext([user("Fits")]), [user("Fits")]);
});

test("large local tool details do not compact or block a small model request", async (t) => {
  const { session, requests, compactions } = fixture(t);
  const result = { role: "toolResult", toolCallId: "call", toolName: "edit", content: [{ type: "text", text: "Successfully edited the file." }], isError: false, timestamp: 1 };
  const messages = [user("Continue"), { ...result, details: { diff: "Local editor bookkeeping. ".repeat(100000) } }];
  assert.equal(estimateRequestTokens(messages), estimateRequestTokens([messages[0], result]));
  session.sessionManager = { buildSessionProjection: () => ({ messages }) };
  const recovery = createContextRecovery(session);
  await recovery.prepare();
  assert.deepEqual(await session.agent.transformContext(messages), messages);
  assert.equal(compactions(), 0);
  assert.equal(requests.length, 0);
});

test("estimation includes tool arguments, prompt sections and schemas, but excludes transport metadata", () => {
  const base = assistant("A short visible reply");
  assert.equal(estimateRequestTokens([base]), estimateRequestTokens([{ ...base, usage: { input: 9000000 }, diagnostics: { debug: "x".repeat(1000000) }, content: [{ type: "text", text: "A short visible reply", textSignature: "x".repeat(1000000) }] }]));
  const tool = { ...base, content: [{ type: "toolCall", id: "call", name: "write", arguments: { data: "x".repeat(500000) } }] };
  assert.ok(estimateRequestTokens([tool]) > 100000);
  const system = { role: "system", content: "", sections: { instructions: "x".repeat(10000) }, toolsAdded: [{ name: "edit", description: "d".repeat(10000), parameters: { type: "object", properties: { data: { type: "string" } } } }], timestamp: 1 };
  assert.ok(estimateRequestTokens([system]) > 5000);
  assert.equal(estimateRequestTokens([user("Hello"), { role: "bashExecution", command: "private command", output: "x".repeat(1000000), excludeFromContext: true, timestamp: 1 }]), estimateRequestTokens([user("Hello")]));
});

test("the early compaction threshold is not treated as a hard model limit", async (t) => {
  const { session } = fixture(t);
  const messages = [user("x".repeat(240000))];
  assert.ok(estimateRequestTokens(messages) > contextInputBudget(session.model));
  assert.ok(estimateRequestTokens(messages) < contextRequestLimit(session.model));
  createContextRecovery(session).install();
  assert.deepEqual(await session.agent.transformContext(messages), messages);
  await assert.rejects(session.agent.transformContext([user("x".repeat(500000))]), /local context estimate .*request budget/);
});

test("SDK overflow recovery receives a usable summary instead of Magic Context's cancellation", async (t) => {
  const { session, manager } = fixture(t);
  const recovery = createContextRecovery(session);
  recovery.install();
  const result = await session.extensionRunner.emit({ type: "session_before_compact", reason: "overflow", willRetry: true, signal: new AbortController().signal, preparation: {
    firstKeptEntryId: manager.getLeafId(), messagesToSummarize: [user("History")], turnPrefixMessages: [user("Half of current turn")],
    previousSummary: "Previous checkpoint", fileOps: { read: new Set(), edited: new Set(), written: new Set() }, tokensBefore: 950000,
  } });
  assert.ok(result.compaction.summary);
  assert.equal(result.cancel, undefined);
  assert.equal(result.compaction.firstKeptEntryId, manager.getLeafId());
  assert.equal(result.compaction.tokensBefore, 950000);
});

test("recovery backup is private and keeps the exact original outside the session catalog", (t) => {
  const { manager } = fixture(t);
  const backup = createContextRecoveryBackup(manager.getSessionFile(), manager.getCwd());
  assert.deepEqual(readFileSync(backup), readFileSync(manager.getSessionFile()));
  assert.equal(statSync(backup).mode & 0o777, 0o600);
  assert.ok(backup.endsWith(".bak"));
  assert.ok(backup.includes("context-recovery-backups"));
});

test("the recovery CLI previews an existing file without writing or opening a model session", (t) => {
  const { manager } = fixture(t);
  const original = readFileSync(manager.getSessionFile());
  const before = statSync(manager.getSessionFile()).mtimeMs;
  const output = execFileSync(process.execPath, ["scripts/recover-pi-context.mjs", "--file", manager.getSessionFile()], { encoding: "utf8" });
  assert.match(output, /Preview only/);
  assert.ok(output.includes(manager.getSessionId()));
  assert.deepEqual(readFileSync(manager.getSessionFile()), original);
  assert.equal(statSync(manager.getSessionFile()).mtimeMs, before);
});

test("the recovery CLI requires an explicit file and offers help without reading personal sessions", () => {
  const script = "scripts/recover-pi-context.mjs";
  assert.match(execFileSync(process.execPath, [script, "--help"], { encoding: "utf8" }), /Usage:.*--file/);
  for (const args of [[], ["--file"], ["--file", "--apply"]]) {
    assert.throws(() => execFileSync(process.execPath, [script, ...args], { encoding: "utf8", stdio: "pipe" }), (error) => {
      assert.equal(error.status, 1);
      assert.match(error.stderr, /Usage:.*--file/);
      assert.doesNotMatch(error.stderr, /ENOENT|Users-q-Project/);
      return true;
    });
  }
});

for (const mode of ["manual", "automatic", "command", "background"]) test(`real SDK ${mode} recovery overrides plugin cancellation and resumes on the same session ID`, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-real-context-recovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, modelsStorePath: join(dir, "models.json"), refreshOnCreate: false });
  const faux = fauxProvider({ provider: "recovery-test", models: [{ id: "tiny-window", contextWindow: 20000, maxTokens: 4096 }] });
  runtime.registerNativeProvider(faux.provider);
  faux.setResponses(Array.from({ length: 100 }, () => (context) => fauxAssistantMessage(JSON.stringify(context).includes("Summarize this coding conversation") ? "Checkpoint: preserve implementation goals, exact file paths, outstanding validation and pending user question." : "Continued the original conversation successfully.")));
  const manager = SessionManager.create(dir, dir);
  manager.appendModelChange(faux.getModel().provider, faux.getModel().id);
  for (let i = 0; i < 40; i++) {
    manager.appendMessage(user(`Turn ${i}: ` + "Important implementation facts and paths. ".repeat(100)));
    manager.appendMessage({ ...assistant("Last answer"), model: faux.getModel().id, provider: faux.getModel().provider, usage: { ...usage, input: 100, totalTokens: 100 } });
  }
  manager.appendMessage(user("Latest pending question to preserve"));
  const original = readFileSync(manager.getSessionFile(), "utf8");
  const services = await createAgentSessionServices({
    cwd: dir, agentDir: dir, modelRuntime: runtime,
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: true, reserveTokens: 4096, keepRecentTokens: 1000 } }),
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, extensionFactories: [
      { name: "@cortexkit/pi-magic-context-test", factory: (pi) => { pi.registerCommand("ctx-wrapup", { description: "Own compaction", handler: async () => {} }); pi.on("session_before_compact", () => ({ cancel: true })); } },
      createContextRecoveryExtension(),
    ] },
  });
  const { session } = await createAgentSessionFromServices({ services, sessionManager: manager, model: faux.getModel(), tools: [] });
  t.after(() => session.dispose());
  await session.bindExtensions({ mode: "rpc" });
  const recovery = createContextRecovery(session);
  let wrapper;
  if (mode === "command" || mode === "background") {
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    wrapper = new AgentSessionWrapper(session);
    wrapper.start();
    try {
      if (mode === "background") {
        let summaryStarted;
        const started = new Promise((resolve) => { summaryStarted = resolve; });
        let release;
        faux.setResponses([async () => { summaryStarted(); await new Promise((resolve) => { release = resolve; }); return fauxAssistantMessage("Late cancelled summary"); }]);
        assert.deepEqual(await wrapper.send({ type: "recover_context", background: true }), { started: true });
        await started;
        assert.equal((await wrapper.send({ type: "get_state" })).contextRecovery.phase, "summarizing");
        await wrapper.send({ type: "abort_compaction" });
        for (let i = 0; i < 100 && wrapper.isRunning(); i++) await new Promise((resolve) => setImmediate(resolve));
        assert.equal(wrapper.isRunning(), false);
        assert.equal(session.isCompacting, false);
        assert.equal((await wrapper.send({ type: "get_state" })).contextRecovery.status, "cancelled");
        assert.ok(!manager.getBranch().some((entry) => entry.type === "compaction"));
        release();
        await new Promise((resolve) => setImmediate(resolve));
        assert.ok(!manager.getBranch().some((entry) => entry.type === "compaction"));
        faux.setResponses(Array.from({ length: 100 }, () => (context) => fauxAssistantMessage(JSON.stringify(context).includes("Summarize this coding conversation") ? "Recovered checkpoint: goals and pending implementation." : "Continued the original conversation successfully.")));
      }
      const result = await wrapper.send({ type: "recover_context" });
      assert.equal(result.sessionId, manager.getSessionId());
      assert.ok(readFileSync(result.backup, "utf8").startsWith(original));
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    }
  } else if (mode === "manual") await recovery.prepare();
  else recovery.install();
  const events = [];
  session.subscribe((event) => events.push(event));
  const id = manager.getSessionId();
  await session.prompt("Continue the pending implementation", { source: "rpc" });
  assert.ok(readFileSync(manager.getSessionFile(), "utf8").startsWith(original));
  assert.ok(manager.getBranch().some((entry) => entry.type === "compaction" && entry.details?.source === "tianforge-context-recovery"));
  assert.equal(manager.getSessionId(), id);
  assert.match(session.getLastAssistantText(), /Continued the original conversation/);
  assert.ok(!manager.buildSessionProjection().messages.some((message) => message.stopReason === "error"));
  if (mode === "automatic") assert.ok(events.some((event) => event.type === "compaction_end" && event.reason === "overflow" && event.willRetry));
  if (wrapper) await wrapper.destroy();
});


test("live meter and preflight share the new model estimate instead of the old 29% measurement", async (t) => {
  const { session, manager, compactions } = fixture(t);
  manager.appendMessage(user("Retained multilingual context 中文🙂. ".repeat(25000)));
  manager.appendMessage({ ...assistant("Previous model reply"), usage: { ...usage, input: 146000, output: 883, totalTokens: 146883 } });
  session.model = { ...session.model, id: "new-model", contextWindow: 500000 };
  session.getContextUsage = () => ({ tokens: 146883, percent: 29.3766, contextWindow: 500000 });
  const before = readFileSync(manager.getSessionFile(), "utf8");
  const meter = readLiveContextUsage(session);
  assert.equal(meter.source, "estimate");
  assert.equal(meter.estimateReason, "model_changed");
  assert.equal(meter.tokens, preparationContextTokens(session).tokens);
  assert.ok(meter.tokens >= meter.compactAtTokens);
  assert.equal(meter.compactAtTokens, 325000);
  assert.equal(meter.percent, meter.tokens / 500000 * 100);
  assert.equal(readFileSync(manager.getSessionFile(), "utf8"), before, "reading the meter never writes or runs context hooks");
  const recovery = createContextRecovery(session);
  await recovery.prepare();
  assert.equal(compactions(), 1);
  assert.equal(recovery.getStatus().trigger.reason, "preflight");
  assert.equal(recovery.getStatus().trigger.tokens, meter.tokens);
  assert.equal(recovery.getStatus().trigger.thresholdTokens, meter.compactAtTokens);
  assert.equal(recovery.getStatus().trigger.estimateReason, "model_changed");
  // Once this model responds, its valid measurement becomes the shared reading.
  manager.appendMessage({ ...assistant("New model reply"), model: "new-model", usage: { ...usage, input: 20000, output: 100, totalTokens: 20100 } });
  session.getContextUsage = () => ({ tokens: 20100, percent: 4.02, contextWindow: 500000 });
  assert.equal(readLiveContextUsage(session).source, "usage");
  assert.equal(readLiveContextUsage(session).tokens, preparationContextTokens(session).tokens);
  assert.equal(readLiveContextUsage(session).estimateReason, undefined);
});


test("state and model commands correct old HMR wrappers without disposing their runtime", async (t) => {
  const { session, manager } = fixture(t);
  manager.appendMessage({ ...assistant("Previous model reply"), usage: { ...usage, input: 146000, output: 883, totalTokens: 146883 } });
  session.model = { ...session.model, id: "new-model", contextWindow: 500000 };
  const stale = { tokens: 146883, percent: 29.3766, contextWindow: 500000 };
  session.getContextUsage = () => stale;
  const id = manager.getSessionId();
  const before = readFileSync(manager.getSessionFile(), "utf8");
  const registry = globalThis.__piSessions;
  globalThis.__piSessions = new Map([[id, { inner: session, isAlive: () => true, isRunning: () => true,
    async send(command) { return command.type === "set_model" ? { provider: "test", id: "new-model" } : { contextUsage: stale }; },
  }]]);
  t.after(() => { globalThis.__piSessions = registry; });
  const agent = await jiti.import("../app/api/agent/[id]/route.ts");
  const state = await jiti.import("../app/api/sessions/[id]/state/route.ts");
  const { cacheSessionPath } = await jiti.import("./session-reader.ts");
  cacheSessionPath(id, manager.getSessionFile());
  const params = { params: Promise.resolve({ id }) };
  for (const handler of [agent.GET, state.GET]) {
    const response = await handler(new Request(`http://localhost/api/agent/${id}`), params);
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.state.contextUsage.source, "estimate");
    assert.equal(body.state.contextUsage.estimateReason, "model_changed");
    assert.equal(body.state.contextUsage.tokens, preparationContextTokens(session).tokens);
  }
  const result = await (await agent.POST(new Request(`http://localhost/api/agent/${id}`, { method: "POST", body: JSON.stringify({ type: "set_model", provider: "test", modelId: "new-model" }) }), params)).json();
  assert.equal(result.success, true);
  assert.equal(result.data.contextUsage.source, "estimate");
  assert.equal(readFileSync(manager.getSessionFile(), "utf8"), before);
  assert.equal(globalThis.__piSessions.get(id).inner, session);
});

test("system updates after live usage force the same full estimate as preparation", async (t) => {
  const { session, manager } = fixture(t);
  manager.appendMessage({ ...assistant("Measured reply"), usage: { ...usage, input: 100, totalTokens: 100 } });
  session.getContextUsage = () => ({ tokens: 100, percent: 0.1, contextWindow: 100000 });
  assert.equal(readLiveContextUsage(session).source, "usage");
  manager.appendMessage({ role: "system", content: "New instructions ".repeat(2000), timestamp: 3 });
  const meter = readLiveContextUsage(session);
  assert.equal(meter.source, "estimate");
  assert.equal(meter.estimateReason, "context_changed");
  assert.equal(meter.tokens, estimateRequestTokens(manager.buildSessionProjection().messages));
  assert.equal(meter.tokens, preparationContextTokens(session).tokens);
});
