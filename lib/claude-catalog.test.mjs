import test from "node:test";
import assert from "node:assert/strict";
import { createJiti } from "jiti";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

const jiti = createJiti(import.meta.url);
const { fetchClaudeCatalog } = await jiti.import("./claude-catalog.ts");
const { isHiddenModel, pickerMetadata } = await jiti.import("./models-config-file.ts");
const relay = { api: "anthropic-messages", baseUrl: "https://relay.invalid/path/v1/", apiKey: "dummy-key" };

test("Claude discovery follows cursors, deduplicates and only imports trusted metadata", async () => {
  let calls = 0;
  const rows = await fetchClaudeCatalog(relay, AbortSignal.timeout(2000), async (url, init) => {
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.get("x-api-key"), "dummy-key");
    assert.equal(url, "https://relay.invalid/path/v1/models" + (calls++ ? "?after_id=last" : ""));
    return Response.json(calls === 1
      ? { data: [{ id: "claude-opus-5-5", display_name: "Opus", apiKey: "secret" }], has_more: true, last_id: "last" }
      : { data: [{ id: "claude-opus-5-5" }, { id: "relay/custom", baseUrl: "unsafe" }, { id: "bad id" }] });
  });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].contextWindow, 1000000);
  assert.equal(rows[0].name, "Opus");
  assert.ok(!JSON.stringify(rows).includes("secret"));
  assert.deepEqual(rows[1], { id: "relay/custom", name: "relay/custom" });
});

test("Claude discovery rejects unsupported, malformed and oversized responses", async () => {
  for (const response of [Response.json({}), Response.json([], { status: 401 }), new Response("x".repeat(2100000))]) {
    await assert.rejects(fetchClaudeCatalog(relay, AbortSignal.timeout(2000), async () => response));
  }
});

test("hidden models remain available to existing sessions, scoped by provider", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-picker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const modelsPath = join(dir, "models.json");
  const config = { providers: { relay: { ...relay, models: [{ id: "custom", piWebHidden: true, contextWindow: 456000 }] } } };
  writeFileSync(modelsPath, JSON.stringify(config));
  const runtime = await ModelRuntime.create({ modelsPath, authPath: join(dir, "auth.json"), modelsStorePath: join(dir, "store.json") });
  assert.equal(runtime.getModel("relay", "custom").contextWindow, 456000);
  const hidden = { ...runtime.getModel("relay", "custom"), reasoning: true, thinkingLevelMap: { off: null } };
  const other = { ...hidden, provider: "other" };
  const metadata = pickerMetadata([hidden, other], config);
  assert.deepEqual(metadata.visible, [other]);
  assert.equal(metadata.thinkingLevels["relay:custom"].includes("off"), false);
  assert.deepEqual(metadata.thinkingLevelMaps["relay:custom"], { off: null });
  assert.equal(isHiddenModel(config, "relay", "custom"), true);
  assert.equal(isHiddenModel(config, "other", "custom"), false);
});
