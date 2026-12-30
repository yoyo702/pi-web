import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";
import { ModelRuntime, SessionManager, SettingsManager, createAgentSessionServices, createAgentSessionFromServices } from "@earendil-works/pi-coding-agent";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");

for (const source of ["models.json", "auth.json"]) test(`an existing session can switch to a known model after its key is saved in ${source}`, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-model-auth-refresh-"));
  const modelsPath = join(dir, "models.json");
  const authPath = join(dir, "auth.json");
  const config = { providers: { custom: { api: "anthropic-messages", baseUrl: "https://example.invalid", models: [{ id: "known-model" }] } } };
  writeFileSync(modelsPath, JSON.stringify(config));
  const runtime = await ModelRuntime.create({ authPath, modelsPath, modelsStorePath: join(dir, "store.json"), refreshOnCreate: false });
  const model = runtime.getModel("custom", "known-model");
  assert.ok(model);
  const services = await createAgentSessionServices({
    cwd: dir, agentDir: dir, modelRuntime: runtime, settingsManager: SettingsManager.inMemory(),
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true },
  });
  const { session } = await createAgentSessionFromServices({ services, sessionManager: SessionManager.create(dir, dir), model, tools: [] });
  const wrapper = new AgentSessionWrapper(session);
  t.after(async () => { await wrapper.destroy(); rmSync(dir, { recursive: true, force: true }); });
  await assert.rejects(session.setModel(model), /No API key/);
  const save = (key) => {
    if (source === "models.json") {
      if (key) config.providers.custom.apiKey = key;
      else delete config.providers.custom.apiKey;
      writeFileSync(modelsPath, JSON.stringify(config));
    } else writeFileSync(authPath, JSON.stringify(key ? { custom: { type: "api_key", key } } : {}));
  };
  save("test-only-key");
  const refresh = runtime.refresh.bind(runtime);
  let refreshes = 0;
  t.mock.method(runtime, "refresh", async (options) => {
    assert.equal(options.allowNetwork, false, "switching models must not depend on a catalog network refresh");
    refreshes++;
    return refresh(options);
  });
  t.mock.method(session, "reload", async () => { assert.fail("auth refresh must not reload extensions"); });
  const answer = wrapper.createExtensionUiContext().confirm("Keep this question", "Still pending");
  const [{ id }] = wrapper.getPendingUiRequests();
  assert.deepEqual(await wrapper.send({ type: "set_model", provider: "custom", modelId: "known-model" }), { id: "known-model", provider: "custom" });
  assert.equal((await runtime.getAuth(session.model)).auth.apiKey, "test-only-key");
  assert.equal(wrapper.getPendingUiRequests()[0].id, id);
  save("rotated-test-key");
  await wrapper.send({ type: "set_model", provider: "custom", modelId: "known-model" });
  assert.equal((await runtime.getAuth(session.model)).auth.apiKey, "rotated-test-key");
  save(null);
  await assert.rejects(wrapper.send({ type: "set_model", provider: "custom", modelId: "known-model" }), /No API key/);
  assert.equal(refreshes, 3);
  await wrapper.send({ type: "extension_ui_response", id, confirmed: true });
  assert.equal(await answer, true);
});
