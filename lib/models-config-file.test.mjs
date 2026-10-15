import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-models-file-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.once("exit", () => fs.rmSync(agentDir, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { readModelsJson, getModelsPath, normalizeConfiguredModelCompat } = await jiti.import("./models-config-file.ts");

test("a missing models.json reads as an empty config", () => {
  fs.rmSync(getModelsPath(), { force: true });
  assert.deepEqual(readModelsJson(), { providers: {} });
});

test("a valid models.json is returned as parsed", () => {
  fs.writeFileSync(getModelsPath(), JSON.stringify({ providers: { local: { api: "openai-completions" } } }));
  assert.deepEqual(readModelsJson(), { providers: { local: { api: "openai-completions" } } });
});

test("an unparseable models.json is an error, not an empty config", () => {
  fs.writeFileSync(getModelsPath(), "{ \"providers\": ");
  assert.throws(() => readModelsJson(), /models\.json is not valid JSON/);
  assert.equal(fs.readFileSync(getModelsPath(), "utf8"), "{ \"providers\": ");
});

test("runtime metadata uses the right provider definition and preserves explicit limits", () => {
  const config = { providers: {
    full: { api: "anthropic-messages", models: [{ id: "claude-sonnet-5-5" }] },
    limited: { api: "anthropic-messages", models: [{ id: "claude-sonnet-5-5", contextWindow: 200_000, maxTokens: 8192 }] },
  } };
  const model = { id: "claude-sonnet-5-5", api: "anthropic-messages", contextWindow: 128_000, maxTokens: 16384 };
  assert.equal(normalizeConfiguredModelCompat({ ...model, provider: "full" }, config).contextWindow, 1_000_000);
  assert.equal(normalizeConfiguredModelCompat({ ...model, provider: "limited" }, config).contextWindow, 200_000);
  assert.equal(normalizeConfiguredModelCompat({ ...model, provider: "limited" }, config).maxTokens, 8192);
  assert.equal(normalizeConfiguredModelCompat({ ...model, provider: "unconfigured" }, config).contextWindow, 128_000);
  assert.deepEqual(config.providers.full.models, [{ id: "claude-sonnet-5-5" }]);
});
