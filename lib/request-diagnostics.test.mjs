import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";
import { Agent } from "@earendil-works/pi-agent-core";
import { stream as anthropicStream } from "@earendil-works/pi-ai/api/anthropic-messages";

const jiti = createJiti(import.meta.url);
const { createRequestDiagnostics, readRequestDiagnostic, snapshotRequestPayload } = await jiti.import("./request-diagnostics.ts");
const model = { provider: "test-provider", id: "test-model" };
const failure = (timestamp) => ({ role: "assistant", timestamp, provider: model.provider, model: model.id,
  stopReason: "error", errorMessage: "This request was blocked", content: [] });

function setup(t, hook) {
  const dir = mkdtempSync(join(tmpdir(), "pi-request-diagnostics-"));
  const old = process.env.PI_WEB_REQUEST_DIAGNOSTICS_DIR;
  process.env.PI_WEB_REQUEST_DIAGNOSTICS_DIR = join(dir, "diagnostics");
  const session = { sessionId: "session-a", agent: { onPayload: hook } };
  const capture = createRequestDiagnostics(session, dir);
  capture.install();
  t.after(() => {
    capture.dispose();
    if (old === undefined) delete process.env.PI_WEB_REQUEST_DIAGNOSTICS_DIR;
    else process.env.PI_WEB_REQUEST_DIAGNOSTICS_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, session, capture, read: (message) => readRequestDiagnostic(dir, session.sessionId, message) };
}

test("captures plugin replacement at the provider boundary without modifying the request; survives runtime release", async (t) => {
  const replacement = { model: model.id, system: "plugin instructions", messages: [{ role: "user", content: "exact rejected input" }], tools: [{ name: "read", input_schema: { type: "object" } }] };
  const original = async () => replacement;
  const { dir, session, capture, read } = setup(t, original);
  const once = session.agent.onPayload;
  capture.install();
  assert.equal(session.agent.onPayload, once, "installation is idempotent");
  const returned = await session.agent.onPayload({ system: "before plugin" }, model);
  assert.equal(returned, replacement);
  replacement.system = "mutated later";
  capture.observe({ type: "message_end", message: failure(1) });
  capture.dispose();
  assert.equal(session.agent.onPayload, original);
  assert.equal(read(failure(1)).payload.system, "plugin instructions");
  assert.equal(read(failure(1)).payload.messages[0].content, "exact rejected input");
  assert.equal(read(failure(1)).payload.tools[0].name, "read");
  assert.equal(readRequestDiagnostic(dir, "other-session", failure(1)), null);
  const path = join(process.env.PI_WEB_REQUEST_DIAGNOSTICS_DIR, readdirSync(process.env.PI_WEB_REQUEST_DIAGNOSTICS_DIR)[0]);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(process.env.PI_WEB_REQUEST_DIAGNOSTICS_DIR).mode & 0o777, 0o700);
});

test("real Agent and Anthropic adapter capture the serialized rejected body with the same message identity", async (t) => {
  const { dir } = setup(t);
  let sentBody;
  const requestModel = { ...model, id: "claude-sonnet-4-6", name: "Test model", api: "anthropic-messages", baseUrl: "https://provider.invalid",
    reasoning: false, input: ["text"], contextWindow: 200000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const agent = new Agent({ initialState: { model: requestModel, systemPrompt: "effective session instructions" },
    onPayload: async (payload) => ({ ...payload, system: [...payload.system, { type: "text", text: "plugin instruction" }] }),
    streamFn: (requestModel, context, options) => anthropicStream(requestModel, context, { ...options, apiKey: "test-only-key", maxRetries: 0,
      fetch: async (_url, init) => {
        sentBody = JSON.parse(init.body);
        return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "This request was blocked" } }), {
          status: 400, headers: { "content-type": "application/json" },
        });
      },
    }),
  });
  const capture = createRequestDiagnostics({ sessionId: "real-agent", agent }, dir);
  capture.install();
  const unsubscribe = agent.subscribe((event) => capture.observe(event));
  t.after(() => { capture.dispose(); unsubscribe(); });
  await agent.prompt("exact rejected user prompt");
  const message = agent.state.messages.at(-1);
  assert.equal(message.stopReason, "error");
  assert.match(message.errorMessage, /This request was blocked/);
  const diagnostic = readRequestDiagnostic(dir, "real-agent", message);
  assert.ok(diagnostic, "real SDK message timestamp/provider/model matches the captured body");
  assert.deepEqual(diagnostic.payload, sentBody);
  assert.match(JSON.stringify(diagnostic.payload), /effective session instructions/);
  assert.match(JSON.stringify(diagnostic.payload), /plugin instruction/);
  assert.match(JSON.stringify(diagnostic.payload), /exact rejected user prompt/);
  assert.doesNotMatch(JSON.stringify(diagnostic), /test-only-key/);
});

test("only saves the request belonging to the failed assistant turn, including retries and tool continuations", async (t) => {
  const { session, capture, read } = setup(t);
  capture.observe({ type: "turn_start" });
  assert.equal(await session.agent.onPayload({ system: "first attempt" }, model), undefined);
  capture.observe({ type: "message_end", message: failure(1) });
  capture.observe({ type: "agent_end" });
  capture.observe({ type: "turn_start" });
  await session.agent.onPayload({ system: "retry" }, model);
  capture.observe({ type: "message_end", message: { ...failure(2), stopReason: "toolUse", errorMessage: undefined } });
  assert.equal(read(failure(2)), null);
  capture.observe({ type: "turn_start" });
  await session.agent.onPayload({ system: "after tools" }, model);
  capture.observe({ type: "message_end", message: { role: "toolResult" } });
  capture.observe({ type: "message_end", message: failure(3) });
  assert.equal(read(failure(1)).payload.system, "first attempt");
  assert.equal(read(failure(3)).payload.system, "after tools");
  capture.observe({ type: "turn_start" });
  capture.observe({ type: "message_end", message: failure(4) });
  assert.equal(read(failure(4)), null, "local failure must not reuse the previous request");
  await session.agent.onPayload({ system: "wrong provider" }, model);
  capture.observe({ type: "message_end", message: { ...failure(5), provider: "another" } });
  assert.equal(read(failure(5)), null);
  await session.agent.onPayload({ system: "cancelled" }, model);
  capture.observe({ type: "message_end", message: { ...failure(6), stopReason: "aborted" } });
  assert.equal(read(failure(6)), null);
});

test("redacts structured credentials and image bytes while retaining system text, tool results and real arguments", () => {
  const input = { system: "instructions", apiKey: "secret-api-key", headers: { Authorization: "Bearer secret", "x-api-key": "secret" },
    messages: [{ content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "secret-image" } },
      { type: "input_image", image_url: "data:image/png;base64,secret-image" }, { inlineData: { mimeType: "image/png", data: "secret-image" } },
      { type: "tool_use", input: { data: "keep this argument" } }, { type: "tool_result", content: "result text" }] }] };
  const snapshot = snapshotRequestPayload(input);
  const serialized = JSON.stringify(snapshot);
  assert.doesNotMatch(serialized, /secret-api-key|Bearer secret|secret-image/);
  assert.match(serialized, /instructions/);
  assert.match(serialized, /keep this argument/);
  assert.match(serialized, /result text/);
  assert.equal(snapshot.truncated, false);
  assert.equal(input.apiKey, "secret-api-key", "snapshot does not mutate the payload");
});

test("huge/circular requests are bounded and explicitly marked, even with escaped content", async (t) => {
  const { session, capture, read } = setup(t);
  const payload = { system: "\0".repeat(3 * 1024 * 1024) };
  payload.circular = payload;
  await session.agent.onPayload(payload, model);
  capture.observe({ type: "message_end", message: failure(1) });
  assert.equal(read(failure(1)).truncated, true);
  assert.ok(JSON.stringify(read(failure(1))).length < 16 * 1024 * 1024);
  const circular = {}; circular.self = circular;
  assert.equal(snapshotRequestPayload(circular).truncated, true);
});

test("capture failure never breaks sending, and a failing plugin hook cannot leave a stale snapshot", async (t) => {
  const { session, capture, read } = setup(t);
  const payload = { get content() { throw new Error("bad accessor"); } };
  assert.equal(await session.agent.onPayload(payload, model), undefined);
  capture.observe({ type: "message_end", message: failure(1) });
  assert.equal(read(failure(1)), null);
  const hook = session.agent.onPayload;
  session.agent.onPayload = async (value, requestModel) => { await hook(value, requestModel); throw new Error("plugin failed"); };
  capture.install();
  await assert.rejects(session.agent.onPayload({ system: "unsent" }, model), /plugin failed/);
  capture.observe({ type: "message_end", message: failure(2) });
  assert.equal(read(failure(2)), null);
});

test("retains at most the latest 100 failed requests and ignores corrupt records", async (t) => {
  const { dir, session, capture, read } = setup(t);
  for (let i = 1; i <= 102; i++) {
    await session.agent.onPayload({ prompt: `request ${i}` }, model);
    capture.observe({ type: "message_end", message: failure(i) });
  }
  const files = readdirSync(process.env.PI_WEB_REQUEST_DIAGNOSTICS_DIR);
  assert.equal(files.length, 100);
  assert.equal(read(failure(102)).payload.prompt, "request 102");
  const path = join(process.env.PI_WEB_REQUEST_DIAGNOSTICS_DIR, files[0]);
  const record = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, "{broken");
  assert.equal(readRequestDiagnostic(dir, session.sessionId, record), null);
});
