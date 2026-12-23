import test from "node:test";
import assert from "node:assert/strict";
import { createJiti } from "jiti";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { parameters, shareParameters, inheritProfile, editParameters, invalidLimits } = await jiti.import("./model-profiles.ts");
const relay = { api: "anthropic-messages", baseUrl: "https://provider.invalid", apiKey: "dummy" };
const model = { id: "same", contextWindow: 500000, maxTokens: 32000, input: ["text", "image"], reasoning: true,
  thinkingLevelMap: { high: "high" }, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, piWebHidden: true };
const initial = { providers: {
  first: { ...relay, models: [model] },
  second: { ...relay, models: [{ id: "same", contextWindow: 200000 }, { id: "other" }] },
} };

test("only capability fields travel between providers and overrides survive partial bulk edits", () => {
  const shared = shareParameters(initial, ["same"], model, false, "first");
  assert.deepEqual(Object.keys(shared.piWebShared.same).sort(), ["contextWindow", "input", "maxTokens", "reasoning", "thinkingLevelMap"]);
  const changed = shareParameters(shared, ["same", "other"], { contextWindow: 900000, maxTokens: 64000 });
  assert.equal(changed.providers.first.models[0].contextWindow, 900000);
  const [limited, other] = changed.providers.second.models;
  assert.equal(limited.contextWindow, 200000);
  assert.equal(limited.maxTokens, 64000);
  assert.equal(limited.cost, undefined);
  assert.equal(limited.piWebHidden, undefined);
  assert.equal(other.contextWindow, 900000);
  assert.equal(model.contextWindow, 500000);
  assert.equal(shareParameters(changed, ["same"], { contextWindow: 850000 }, true).providers.second.models[0].contextWindow, 850000);
  assert.equal(invalidLimits({ contextWindow: 100, maxTokens: 101 }), true);
});

test("changing a field locally, resetting, and importing a catalog row respect inheritance", () => {
  const shared = shareParameters(initial, ["same"], model, false, "first");
  const profile = shared.piWebShared.same;
  const added = inheritProfile({ id: "same", contextWindow: 180000, name: "local" }, profile);
  assert.equal(added.contextWindow, 500000);
  const custom = editParameters(added, { ...added, input: ["text"], reasoning: false }, shared);
  assert.deepEqual(custom.piWebOverrides.sort(), ["input", "reasoning"]);
  const reset = editParameters(custom, inheritProfile(custom, profile), shared);
  assert.deepEqual(parameters(reset), profile);
  assert.deepEqual(reset.piWebOverrides, []);
  assert.equal(reset.name, "local");
});

test("PUT stores effective limits for the native SDK and rejects invalid mixed limits without overwriting", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-shared-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  });
  const { PUT, GET } = await jiti.import("../app/api/models-config/route.ts");
  const write = config => PUT(new Request("http://localhost/api/models-config", { method: "PUT", body: JSON.stringify(config) }));
  const shared = shareParameters(initial, ["same"], model, false, "first");
  shared.piWebShared.same.maxTokens = 64000;
  assert.equal((await write(shared)).status, 200);
  const path = join(dir, "models.json");
  const before = readFileSync(path, "utf8");
  const redacted = await (await GET()).json();
  assert.equal(redacted.providers.first.apiKey, "__pi_web_redacted__");
  assert.deepEqual(redacted.piWebShared, { ...shared.piWebShared });
  const runtime = await ModelRuntime.create({ modelsPath: path, authPath: join(dir, "auth.json"), modelsStorePath: join(dir, "store.json") });
  assert.equal(runtime.getModel("second", "same")?.contextWindow, 200000);
  assert.equal(runtime.getModel("second", "same")?.maxTokens, 64000);
  redacted.piWebShared.same.maxTokens = 300000;
  assert.equal((await write(redacted)).status, 400);
  assert.equal(readFileSync(path, "utf8"), before);
});

test("first bulk edit updates common values, preserves distinct values and ignores unselected IDs", () => {
  const config = { providers: {
    a: { models: [{ id: "a", contextWindow: 500000, maxTokens: 30000 }, { id: "b", contextWindow: 500000 }] },
    b: { models: [{ id: "a", contextWindow: 500000, maxTokens: 40000 }] },
  } };
  const result = shareParameters(config, ["a"], { contextWindow: 600000, maxTokens: 50000 });
  assert.equal(result.providers.a.models[0].contextWindow, 600000);
  assert.equal(result.providers.b.models[0].contextWindow, 600000);
  assert.equal(result.providers.a.models[0].maxTokens, 30000);
  assert.equal(result.providers.b.models[0].maxTokens, 40000);
  assert.equal(result.providers.a.models[1].contextWindow, 500000);
});

test("reset drops only former overrides absent from the shared profile", () => {
  const profile = { contextWindow: 500000 };
  const config = { piWebShared: { same: profile } };
  const original = { id: "same", ...profile, input: ["text"], piWebHidden: true };
  const custom = editParameters(original, { ...original, maxTokens: 1234 }, config);
  const reset = editParameters(custom, inheritProfile(custom, profile), config);
  assert.deepEqual(reset, { ...original, piWebOverrides: [] });
});
