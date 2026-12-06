import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { createJiti } from "jiti";

// Restart redelivery of dev-task wakes: the server's internal loopback kick (only when wakes are
// pending) and the internal-only route that starts the dispatcher.
const require = createRequire(import.meta.url);
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { POST, GET } = await jiti.import("../app/api/development-tasks/wakes/route.ts");
const { kickDevTaskWakes, WAKES_PATH } = require("../server/dev-tasks-wakes-kick.cjs");
const { createWakeStore } = require("../server/dev-tasks-wakes-store.cjs");

const TOKEN = "internal-token-for-tests";
const request = (headers = {}) => new Request(`http://127.0.0.1:30141${WAKES_PATH}`, { method: "POST", headers });

test("the wakes route starts the dispatcher only for the server's internal header", async (t) => {
  const previous = { token: globalThis.__piWebInternalTerminalToken, enabled: globalThis.__piDevTaskWakesEnabled, dispatcher: globalThis.__piDevTaskWakes };
  let starts = 0;
  globalThis.__piWebInternalTerminalToken = TOKEN;
  globalThis.__piDevTaskWakes = { start() { starts++; }, stop() {}, enqueue() {}, retryWakes() {}, deliver: async () => {}, idle: async () => {} };
  t.after(() => {
    globalThis.__piWebInternalTerminalToken = previous.token;
    globalThis.__piDevTaskWakesEnabled = previous.enabled;
    globalThis.__piDevTaskWakes = previous.dispatcher;
  });
  assert.equal((await POST(request())).status, 403);
  assert.equal((await POST(request({ "x-pi-web-internal": "wrong" }))).status, 403);
  assert.equal(starts, 0);
  const response = await POST(request({ "x-pi-web-internal": TOKEN }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { started: true });
  assert.equal(starts, 1);
  assert.equal(globalThis.__piDevTaskWakesEnabled, true);
  assert.equal(GET, undefined, "POST only");
});

test("the server kicks the dispatcher only when wakes are pending and delivery is enabled", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-dev-task-wakes-kick-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createWakeStore(() => join(dir, "wakes.json"));
  const sent = [];
  const kick = () => kickDevTaskWakes({ address: { address: "127.0.0.1", port: 30141 }, tls: false, token: TOKEN, store, request: (options) => sent.push(options) });
  assert.equal(kick(), false, "nothing pending: no request, so dev compiles no route");
  assert.equal(sent.length, 0);
  store.enqueue({ cwd: "/tmp/p", taskId: "task-a", sessionId: "s", reason: "r" });
  // Wakes held by the user's Stop do not count as pending.
  store.hold("s");
  assert.equal(kick(), false);
  store.release("s");
  process.env.PI_WEB_DEV_TASKS_WAKES_DISABLED = "1";
  assert.equal(kick(), false);
  delete process.env.PI_WEB_DEV_TASKS_WAKES_DISABLED;
  assert.equal(kick(), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].path, WAKES_PATH);
  assert.equal(sent[0].method, "POST");
  assert.equal(sent[0].headers["x-pi-web-internal"], TOKEN);
  assert.equal(sent[0].hostname, "127.0.0.1");
  // The token only goes to this machine: wildcard binds use loopback, IPv6 loopback stays ::1, and a
  // specific bind uses the bound interface address itself — never a hostname that DNS resolves.
  const at = (address, port) => { kickDevTaskWakes({ address: { address, port }, tls: true, token: TOKEN, store, request: (options) => sent.push(options) }); return sent.at(-1); };
  assert.deepEqual([at("0.0.0.0", 1).hostname, at("0.0.0.0", 1).protocol], ["127.0.0.1", "https:"]);
  assert.equal(at("::", 1).hostname, "127.0.0.1");
  assert.deepEqual([at("::1", 2).hostname, at("::1", 2).headers.host], ["::1", "[::1]:2"]);
  assert.deepEqual([at("192.168.1.5", 3).hostname, at("192.168.1.5", 3).headers.host], ["192.168.1.5", "192.168.1.5:3"]);
  assert.equal(kickDevTaskWakes({ address: null, tls: false, token: TOKEN, store, request: (options) => sent.push(options) }), false, "no bound address: no kick");
});
