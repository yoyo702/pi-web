import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");

test("RPC session startup preloads extension-registered providers before restoring models", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const startupSource = source.slice(source.indexOf("export async function startRpcSession"));

  assert.match(startupSource, /createAgentSessionServices\(/);
  assert.match(startupSource, /createAgentSessionFromServices\(/);
  assert.doesNotMatch(startupSource, /await createAgentSession\(/);
});

test("custom extension UI receives the fixed headless terminal facade", async () => {
  const source = await readFile(new URL("./rpc-manager.ts", import.meta.url), "utf8");
  const customUiSource = source.slice(
    source.indexOf("private requestExtensionCustomUi"),
    source.indexOf("private requestExtensionUi"),
  );

  assert.match(customUiSource, /createHeadlessCustomUiTui\(/);
  assert.match(customUiSource, /width,/);
});

test("an extension question is recoverable on another device and closes on both", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-ui-sync-"));
  const wrapper = new AgentSessionWrapper({
    sessionId: "session", sessionFile: join(cwd, "session.jsonl"),
    sessionManager: { getCwd: () => cwd },
    agent: { state: { thinkingLevel: "off" } },
    getContextUsage: () => null,
    getSteeringMessages: () => [],
    getFollowUpMessages: () => [],
    dispose() {},
  });
  t.after(() => { wrapper.destroy(); rmSync(cwd, { recursive: true, force: true }); });

  const firstDevice = [];
  const secondDevice = [];
  wrapper.onEvent((event) => firstDevice.push(event));
  const answer = wrapper.createExtensionUiContext().confirm("Continue?", "Approve the action");
  const pending = wrapper.getPendingUiRequests();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].method, "confirm");
  wrapper.onEvent((event) => secondDevice.push(event));
  assert.equal(secondDevice[0].id, pending[0].id);
  assert.deepEqual((await wrapper.send({ type: "get_state" })).pendingExtensionUiRequests, pending);

  await wrapper.send({ type: "extension_ui_response", id: pending[0].id, confirmed: true });
  assert.equal(await answer, true);
  assert.deepEqual(wrapper.getPendingUiRequests(), []);
  assert.equal(firstDevice.at(-1).type, "extension_ui_closed");
  assert.equal(secondDevice.at(-1).type, "extension_ui_closed");
});
