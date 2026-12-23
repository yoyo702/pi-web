import assert from "node:assert/strict";
import test from "node:test";
import { normalizeModelCompat, normalizeResolvedModelCompat } from "./model-compat.ts";

test("custom Anthropic Opus 5.5 uses adaptive thinking and disallows off", () => {
  const original = { id: "claude-opus-5-5", reasoning: false, compat: { supportsStrictTools: false }, thinkingLevelMap: { off: "off" } };
  const model = normalizeModelCompat(original, "anthropic-messages");
  assert.equal(model.reasoning, true);
  assert.equal(model.contextWindow, 1_000_000);
  assert.equal(model.maxTokens, 128_000);
  assert.equal(model.compat.forceAdaptiveThinking, true);
  assert.equal(model.compat.supportsStrictTools, false);
  assert.equal(model.thinkingLevelMap.off, null);
  assert.equal(original.reasoning, false);
});

test("explicit relay limits are preserved", () => {
  const model = normalizeModelCompat({ id: "claude-opus-5-5", contextWindow: 200_000, maxTokens: 8192 }, "anthropic-messages");
  assert.equal(model.contextWindow, 200_000);
  assert.equal(model.maxTokens, 8192);
});

test("other models and API adapters retain their configuration", () => {
  for (const model of [
    { id: "claude-opus-4-6", api: "anthropic-messages" },
    { id: "claude-opus-5-5", api: "openai-completions" },
  ]) assert.equal(normalizeModelCompat(model), model);
});

test("known custom model definitions receive their documented missing limits", () => {
  for (const [id, api, contextWindow] of [
    ["gpt-5.5", "openai-responses", 1_050_000],
    ["gpt-5.5-2026-04-24", "openai-completions", 1_050_000],
    ["claude-opus-4-8", "anthropic-messages", 1_000_000],
    ["claude-sonnet-5-5", "anthropic-messages", 1_000_000],
  ]) {
    const model = normalizeModelCompat({ id }, api);
    assert.equal(model.contextWindow, contextWindow);
    assert.equal(model.maxTokens, 128_000);
    assert.equal(model.reasoning, true);
  }
});

test("SDK generic defaults are replaced only when the original definition omitted limits", () => {
  const model = { id: "gpt-5.5", api: "openai-responses", contextWindow: 128_000, maxTokens: 16384, reasoning: false };
  const corrected = normalizeResolvedModelCompat(model, { id: model.id });
  assert.equal(corrected.contextWindow, 1_050_000);
  assert.equal(corrected.maxTokens, 128_000);
  assert.equal(corrected.reasoning, true);
  const limited = normalizeResolvedModelCompat(model, { id: model.id, contextWindow: 200_000, maxTokens: 4096, reasoning: false });
  assert.equal(limited.contextWindow, 200_000);
  assert.equal(limited.maxTokens, 4096);
  assert.equal(limited.reasoning, false);
  assert.equal(normalizeResolvedModelCompat(model).contextWindow, 128_000);
  assert.equal(normalizeResolvedModelCompat(model, { id: "other" }).contextWindow, 128_000);
});

test("Pi serializes an adaptive request with effort for the model test", async () => {
  const { completeSimple } = await import("@earendil-works/pi-ai/compat");
  const model = normalizeModelCompat({
    id: "claude-opus-5-5", name: "Opus 5.5", provider: "custom",
    api: "anthropic-messages", baseUrl: "https://example.invalid",
    reasoning: true, input: ["text"], contextWindow: 1000000, maxTokens: 128000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
  let payload;
  await completeSimple(model, { messages: [{ role: "user", content: "OK", timestamp: Date.now() }] }, {
    apiKey: "test-key", reasoning: "low", maxTokens: 2048, maxRetries: 0,
    onPayload(value) { payload = value; throw new Error("Stop before network request"); },
  });
  assert.equal(payload.thinking.type, "adaptive");
  assert.equal(payload.output_config.effort, "low");
});

test("missing Opus limits do not clamp a long existing conversation to one output token", async () => {
  const { completeSimple } = await import("@earendil-works/pi-ai/compat");
  const model = normalizeModelCompat({
    id: "claude-opus-5-5", name: "Opus 5.5", provider: "custom",
    api: "anthropic-messages", baseUrl: "https://example.invalid",
    input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
  let payload;
  await completeSimple(model, { messages: [
    { role: "assistant", content: [{ type: "text", text: "Earlier reply" }],
      api: "openai-responses", provider: "openai-codex", model: "gpt-6.1-sol", timestamp: 1,
      stopReason: "stop", usage: { input: 144275, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 144275,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
    { role: "user", content: "Make a deployment plan", timestamp: 2 },
  ] }, {
    apiKey: "test-key", reasoning: "high", maxRetries: 0,
    onPayload(value) { payload = value; throw new Error("Stop before network request"); },
  });
  assert.equal(payload.max_tokens, 128_000);
});

for (const id of ["claude-opus-5-6", "claude-sonnet-5-6"]) {
  test(`${id} sends adaptive effort without budget_tokens on a restored custom relay`, async () => {
    const { completeSimple } = await import("@earendil-works/pi-ai/compat");
    const definition = { id, contextWindow: 500000, maxTokens: 64000, reasoning: true };
    const model = normalizeResolvedModelCompat({
      ...definition, name: id, provider: "relay", api: "anthropic-messages",
      baseUrl: "https://example.invalid", input: ["text"], compat: { forceAdaptiveThinking: false },
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }, definition, "anthropic-messages");
    assert.equal(model.contextWindow, 500000);
    assert.equal(model.maxTokens, 64000);
    for (const reasoning of ["low", "high"]) {
      let payload;
      await completeSimple(model, { messages: [{ role: "user", content: "OK", timestamp: 1 }] }, {
        apiKey: "test-key", reasoning, maxTokens: 2048, maxRetries: 0,
        onPayload(value) { payload = value; throw new Error("Stop before network request"); },
      });
      assert.equal(Object.hasOwn(payload.thinking, "budget_tokens"), false);
      assert.equal(payload.thinking.type, "adaptive");
      assert.equal(payload.output_config.effort, reasoning);
    }
    assert.equal(normalizeModelCompat({ id: `${id}-20261222` }, "anthropic-messages").compat.forceAdaptiveThinking, true);
    assert.equal(normalizeModelCompat(definition, "openai-completions"), definition);
  });
}
