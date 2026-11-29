import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GET } = await jiti.import("../app/api/sessions/[id]/usage/route.ts");
const { cacheSessionPath } = await jiti.import("./session-reader.ts");

test("usage endpoint reads the selected saved branch without writes, runtime startup or provider requests", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-usage-api-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = "usage-api-test";
  const path = join(dir, "session.jsonl");
  const message = (id, parentId, message) => ({ type: "message", id, parentId, timestamp: "2026-11-29T00:00:00Z", message });
  const assistant = (input) => ({ role: "assistant", content: [{ type: "text", text: "PRIVATE TRANSCRIPT" }], provider: "local-test", model: "local-model", stopReason: "stop", usage: { input, output: 20, cacheRead: 0, cacheWrite: 0 }, piWebUsage: { version: 1, requestMs: 2000, contextWindow: 10000 } });
  writeFileSync(path, [
    { type: "session", id, version: 3, cwd: dir, timestamp: "2026-11-29T00:00:00Z" },
    message("u", null, { role: "user", content: "PRIVATE TRANSCRIPT", timestamp: 1 }),
    message("a", "u", assistant(100)),
    message("tip", "u", assistant(9000)),
  ].map(JSON.stringify).join("\n") + "\n");
  cacheSessionPath(id, path);
  const original = readFileSync(path, "utf8");
  const mtime = statSync(path).mtimeMs;
  const params = { params: Promise.resolve({ id }) };
  const request = (query = "") => new Request(`http://localhost/api/sessions/${id}/usage${query}`);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("Usage reads must not fetch provider data"); };
  t.after(() => { globalThis.fetch = originalFetch; });
  const response = await GET(request("?leafId=a"), params);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const data = await response.json();
  assert.equal(data.context.tokens, 120);
  assert.equal(data.context.contextWindow, 10000);
  assert.equal(data.lastTurn.requests, 1);
  assert.equal(JSON.stringify(data).includes("PRIVATE TRANSCRIPT"), false);
  assert.equal((await (await GET(request(), params)).json()).context.tokens, 9020);
  assert.equal((await GET(request("?leafId=unavailable"), params)).status, 404);
  assert.equal((await GET(request("?leafId="), params)).status, 400);
  assert.equal(readFileSync(path, "utf8"), original);
  assert.equal(statSync(path).mtimeMs, mtime);
  assert.equal(globalThis.__piSessions?.size ?? 0, 0);
});

test("legacy capacity comes from local model settings without auth or network refresh", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-usage-config-"));
  const oldDir = process.env.PI_CODING_AGENT_DIR;
  const originalFetch = globalThis.fetch;
  process.env.PI_CODING_AGENT_DIR = dir;
  globalThis.fetch = () => { throw new Error("Local capacity lookup must not use the network"); };
  t.after(() => {
    if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldDir;
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  });
  const config = { providers: { local: { api: "anthropic-messages", baseUrl: "https://example.invalid", models: [{ id: "known", contextWindow: 77777 }] } } };
  const configPath = join(dir, "models.json");
  writeFileSync(configPath, JSON.stringify(config));
  writeFileSync(join(dir, "auth.json"), "{}");
  const id = "usage-config-test";
  const path = join(dir, "session.jsonl");
  writeFileSync(path, [
    { type: "session", id, version: 3, cwd: dir, timestamp: "2026-11-29T00:00:00Z" },
    { type: "model_change", id: "model", parentId: null, timestamp: "2026-11-29T00:00:00Z", provider: "local", modelId: "known" },
    { type: "message", id: "u", parentId: "model", timestamp: "2026-11-29T00:00:00Z", message: { role: "user", content: "Hello", timestamp: 1 } },
  ].map(JSON.stringify).join("\n") + "\n");
  cacheSessionPath(id, path);
  const options = { params: Promise.resolve({ id }) };
  const request = new Request(`http://localhost/api/sessions/${id}/usage?leafId=u`);
  const body = await (await GET(request, options)).json();
  assert.equal(body.context.contextWindow, 77777);
  assert.equal(body.context.windowSource, "configured");
  assert.equal(body.lastRequest, null);
  assert.equal(body.lastTurn.requests, 0);
  assert.equal(readFileSync(configPath, "utf8"), JSON.stringify(config));
  assert.equal(readFileSync(join(dir, "auth.json"), "utf8"), "{}");
  writeFileSync(configPath, "invalid config");
  const invalid = await (await GET(request, options)).json();
  assert.equal(invalid.context.contextWindow, null);
  assert.equal(invalid.context.source, "estimate");
});
