import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, statSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { createJiti } from "jiti";
import { ModelRuntime, SettingsManager, SessionManager, createAgentSessionServices, createAgentSessionFromServices } from "@earendil-works/pi-coding-agent";
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { createAccountModelDiscovery, parseAccountModels, installAccountModelDiscovery, refreshAccountModelDiscovery } = await jiti.import("./account-model-discovery.ts");
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");

function credential(id = "first", suffix = "one") {
  const payload = { sub: id, iss: "test", "https://api.openai.com/auth": { chatgpt_account_id: id } };
  return { type: "oauth", access: `e30.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${suffix}`, refresh: "private-refresh-secret", expires: Date.now() + 86400000, accountId: id };
}
function model(slug = "gpt-future-sol") {
  return { slug, display_name: "Future Sol", visibility: "list", supported_in_api: true,
    context_window: 500000, input_modalities: ["text", "image"],
    supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "max" }, { effort: "ultra" }],
    instructions: "Private provider instructions must not be cached", max_context_window: 900000 };
}
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-account-models-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, "account-models.json") };
}

test("parses future model metadata without hardcoded ids; skips hidden and non-API models", () => {
  const [m] = parseAccountModels({ models: [model(), { ...model("hidden"), visibility: "hide" }, { ...model("app-only"), supported_in_api: false }, { ...model("invalid/path") }] });
  assert.equal(m.id, "gpt-future-sol");
  assert.equal(m.contextWindow, 900000);
  assert.equal(parseAccountModels({ models: [{ ...model(), max_context_window: null }] })[0].contextWindow, 500000);
  assert.equal(m.maxTokens, 16384);
  assert.deepEqual(m.input, ["text", "image"]);
  assert.equal(m.thinkingLevelMap.off, null);
  assert.equal(m.thinkingLevelMap.max, "max");
  assert.equal(m.thinkingLevelMap.high, null);
  assert.ok(!JSON.stringify(m).includes("instructions"));
  assert.throws(() => parseAccountModels({ models: [] }), /no supported/);
});

test("deduplicates account refreshes, expires automatically and keeps private metadata across restarts", async (t) => {
  const { file } = fixture(t);
  let now = 1000000, calls = 0;
  const auth = credential();
  const discovery = createAccountModelDiscovery({ file, now: () => now, fetch: async (url, options) => {
    calls++;
    assert.equal(url, "https://api.openai.com/v1/models");
    assert.equal(options.headers.Authorization, `Bearer ${auth.access}`);
    assert.equal(options.redirect, "error");
    return Response.json({ models: [model(calls === 1 ? "gpt-future-sol" : "gpt-next-sol")] });
  } });
  const [a, b] = await Promise.all([discovery.get(auth, true), discovery.get(auth, true)]);
  assert.equal(calls, 1); assert.deepEqual(a, b);
  await discovery.get(credential("first", "rotated"), true);
  assert.equal(calls, 1, "rotating a token does not change its account identity");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const text = readFileSync(file, "utf8");
  for (const secret of [auth.access, auth.refresh, "first", "instructions"]) assert.ok(!text.includes(secret), secret);
  const restarted = createAccountModelDiscovery({ file, fetch: async () => assert.fail("offline restore must not fetch") });
  assert.equal((await restarted.get(auth, false))[0].id, "gpt-future-sol");
  assert.deepEqual(await restarted.get(credential("different-account"), false), []);
  now += 5 * 60000;
  assert.equal((await discovery.get(auth, true))[0].id, "gpt-next-sol");
  assert.equal(calls, 2);
});

test("legacy default windows are retained offline but refreshed immediately online", async (t) => {
  const { file } = fixture(t);
  const auth = credential();
  const options = { file, fetch: async () => Response.json({ models: [model()] }) };
  await createAccountModelDiscovery(options).get(auth, true);
  const cache = JSON.parse(readFileSync(file, "utf8"));
  const entry = Object.values(cache)[0];
  delete entry.version;
  entry.models[0].contextWindow = 500000;
  writeFileSync(file, JSON.stringify(cache));
  const discovery = createAccountModelDiscovery(options);
  assert.equal((await discovery.get(auth, false))[0].contextWindow, 500000);
  assert.equal((await discovery.get(auth, true))[0].contextWindow, 900000);
});

test("existing Codex OAuth falls back to its SDK transport with a separate catalog protocol version", async (t) => {
  const { file } = fixture(t);
  const calls = [];
  const discovery = createAccountModelDiscovery({ file, fetch: async (url, options) => {
    calls.push(url);
    if (calls.length === 1) return Response.json({ error: "not a public token" }, { status: 403 });
    const parsed = new URL(url);
    assert.equal(parsed.origin, "https://chatgpt.com");
    assert.equal(parsed.pathname, "/backend-api/codex/models");
    assert.equal(parsed.searchParams.get("client_version"), "0.177.3");
    assert.equal(options.headers["chatgpt-account-id"], "first");
    return Response.json({ models: [model()] });
  } });
  assert.equal((await discovery.get(credential(), true))[0].id, "gpt-future-sol");
  assert.equal(calls.length, 2);
});

test("offline, invalid and oversized responses keep last good choices and retry later", async (t) => {
  const { file } = fixture(t);
  let now = 1000000, fail = false, calls = 0;
  const discovery = createAccountModelDiscovery({ file, now: () => now, fetch: async () => {
    calls++;
    return fail ? new Response("x".repeat(2 * 1024 * 1024 + 1)) : Response.json({ models: [model()] });
  } });
  await discovery.get(credential(), true);
  fail = true; now += 5 * 60000;
  assert.equal((await discovery.get(credential(), true))[0].id, "gpt-future-sol");
  const afterFailure = calls;
  await discovery.get(credential(), true);
  assert.equal(calls, afterFailure);
  now += 60000; fail = false;
  await discovery.get(credential(), true);
  assert.equal(calls, afterFailure + 1);
  assert.ok(readFileSync(file, "utf8").includes("gpt-future-sol"));
});

test("invalid auth does not fetch and account cache eviction is bounded", async (t) => {
  const { file } = fixture(t);
  let calls = 0;
  const discovery = createAccountModelDiscovery({ file, fetch: async () => { calls++; return Response.json({ models: [model()] }); } });
  assert.deepEqual(await discovery.get({ type: "api_key", key: "private-key" }, true), []);
  assert.deepEqual(await discovery.get({ ...credential(), access: "invalid" }, true), []);
  assert.equal(calls, 0);
  for (let i = 0; i < 20; i++) await discovery.get(credential(`account-${i}`), true);
  assert.equal(Object.keys(JSON.parse(readFileSync(file, "utf8"))).length, 16);
});

test("the network deadline also bounds a response whose JSON body never finishes", async (t) => {
  const { file } = fixture(t);
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.write('{"models":[');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  let receivedHeaders = false;
  const discovery = createAccountModelDiscovery({ file, timeoutMs: 150, fetch: async (_url, options) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}`, options);
    receivedHeaders = true;
    return response;
  } });
  assert.deepEqual(await discovery.get(credential(), true), []);
  assert.equal(receivedHeaders, true);
});

test("SDK discovery survives model selection, session restoration and offline startup without editing models.json", async (t) => {
  const { dir, file } = fixture(t);
  const authPath = join(dir, "auth.json"), modelsPath = join(dir, "models.json");
  writeFileSync(authPath, JSON.stringify({ "openai-codex": credential() }));
  const config = JSON.stringify({ providers: {} }); writeFileSync(modelsPath, config);
  const previous = globalThis.__piAccountModelDiscovery;
  let requests = 0;
  globalThis.__piAccountModelDiscovery = { file, discovery: createAccountModelDiscovery({ file, fetch: async () => { requests++; return Response.json({ models: [model()] }); } }) };
  // The installer uses getAgentDir() only to select its cache. Keep all actual
  // SDK state and the test's discovery under this temporary agent directory.
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => { if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldAgentDir; });
  t.mock.method(globalThis, "fetch", async () => Response.json({}, { status: 404 }));
  t.after(() => { globalThis.__piAccountModelDiscovery = previous; });
  const makeRuntime = () => ModelRuntime.create({ authPath, modelsPath, modelsStorePath: join(dir, "sdk-store.json") });
  const runtime = await makeRuntime();
  assert.equal(runtime.getModel("openai-codex", "gpt-future-sol"), undefined);
  const original = runtime.getModel("openai-codex", "gpt-5.5");
  await refreshAccountModelDiscovery(runtime);
  const discovered = runtime.getModel("openai-codex", "gpt-future-sol");
  assert.ok(discovered);
  assert.equal(discovered.contextWindow, 900000);
  assert.deepEqual(runtime.getModel("openai-codex", "gpt-5.5"), original);
  assert.equal((await runtime.getAuth(discovered)).auth.apiKey, credential().access);
  assert.equal((await runtime.getAvailable()).some((m) => m.id === discovered.id), true);
  let payload;
  await runtime.completeSimple(discovered, { messages: [{ role: "user", content: "Test request", timestamp: 1 }] }, {
    reasoning: "max", maxTokens: 128, maxRetries: 0,
    onPayload(value) { payload = value; throw new Error("Stop before inference network request"); },
  });
  assert.equal(payload.model, discovered.id);
  assert.equal(payload.reasoning.effort, "max");
  const services = await createAgentSessionServices({ cwd: dir, agentDir: dir, modelRuntime: runtime, settingsManager: SettingsManager.inMemory(), resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true } });
  const manager = SessionManager.inMemory(dir);
  manager.appendModelChange("openai-codex", discovered.id);
  manager.appendMessage({ role: "user", content: "Saved session", timestamp: 1 });
  const { session, modelFallbackMessage } = await createAgentSessionFromServices({ services, sessionManager: manager, tools: [] });
  assert.equal(session.model.id, discovered.id); assert.equal(modelFallbackMessage, undefined);
  const wrapper = new AgentSessionWrapper(session);
  try {
    await wrapper.send({ type: "set_model", provider: "openai-codex", modelId: discovered.id });
    assert.equal(session.model.id, discovered.id);
    await session.reload();
    assert.equal(session.model.id, discovered.id, "resource reload must retain the discovered model");
  } finally { await wrapper.destroy(); }
  const restored = await makeRuntime();
  await Promise.all([1, 2].map(async () => {
    await installAccountModelDiscovery(restored);
    assert.ok(restored.getModel("openai-codex", discovered.id), "concurrent consumers must wait for cached metadata restoration");
  }));
  assert.equal(restored.getModel("openai-codex", discovered.id).id, discovered.id);
  writeFileSync(authPath, JSON.stringify({ "openai-codex": credential("second-account") }));
  await restored.refresh({ allowNetwork: false });
  assert.equal(restored.getModel("openai-codex", discovered.id), undefined, "another account must not inherit discovered models");
  assert.ok(restored.getModel("openai-codex", "gpt-5.5"), "public catalog remains the fallback");
  writeFileSync(authPath, JSON.stringify({ "openai-codex": credential() }));
  await restored.refresh({ allowNetwork: false });
  assert.ok(restored.getModel("openai-codex", discovered.id));
  assert.equal(requests, 1, "session startup and selection are cache-only");
  assert.equal(readFileSync(modelsPath, "utf8"), config);
});

test("extension-owned Codex providers retain their own discovery and model definitions", async (t) => {
  const { dir } = fixture(t);
  const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  runtime.registerProvider("openai-codex", { models: [{ id: "extension-model", name: "Extension", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 16000 }] });
  t.mock.method(runtime, "registerNativeProvider", () => assert.fail("Must not replace an extension provider"));
  await installAccountModelDiscovery(runtime);
  assert.equal(runtime.getModel("openai-codex", "extension-model").name, "Extension");
});
