import test from "node:test";
import assert from "node:assert/strict";
import { GET } from "../app/api/network-check/route.ts";
import { captureRequests, readMetrics } from "./network-metrics.ts";
import { createJiti } from "jiti";
const { probeNetwork, describeProbe } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("./network-probe.ts");

test("probes are uncached and cannot request arbitrary sizes or destinations", async () => {
  const ping = GET(new Request("https://example.org/api/network-check"));
  assert.equal(ping.status, 204);
  const response = GET(new Request("https://example.org/api/network-check?download=1&size=99999999"));
  assert.match(response.headers.get("cache-control"), /no-store/);
  assert.equal((await response.arrayBuffer()).byteLength, 131072);
});

test("observed requests keep only bounded timings and sanitized labels", () => {
  const origin = "https://example.org";
  const entry = { name: origin + "/api/sessions/secret?key=secret", duration: 2200, initiatorType: "fetch", responseEnd: 2300,
    serverTiming: [{ name: "pi", duration: 123.4, description: "secret" }] };
  captureRequests([...Array(25).fill(entry), { ...entry, name: origin+"/api/agent/secret/events" },
    { ...entry, name: "https://elsewhere.invalid/api/models" }, { ...entry, duration: 10 }], origin);
  const data = readMetrics();
  assert.equal(data.recent.length, 20);
  assert.equal(data.slow.length, 20);
  assert.equal(data.slow[0].serverMs, 123);
  assert.ok(data.slow.every(s => s.kind === "Session history" && s.ms === 2200));
  assert.equal(data.recent[0].ms, 10);
  assert.doesNotMatch(JSON.stringify(data), /secret|example|elsewhere/);
});

test("checks skip unselected history, read server timings and respect cancellation", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.cache, "no-store");
    calls.push(url);
    if (url.startsWith("/api/network-check")) return GET(new Request("https://example.org"+url));
    return Response.json({}, { headers: { "Server-Timing": "pi;dur=1012.5" } });
  });
  const controller = new AbortController();
  const rows = [];
  await probeNetwork(null, 40, controller.signal, r => rows.push(r));
  assert.equal(rows.length, 5);
  assert.equal(rows[4].serverMs, 1013);
  assert.equal(describeProbe(rows).alerts.length, 1);
  await probeNetwork("session", 40, controller.signal, () => controller.abort());
  assert.equal(calls.length, 6);
});

test("summary excludes failed probes and flags slow downloads", () => {
  const {median,speed,alerts} = describeProbe([{ label: "Round trip 1", ms: 100 }, { label: "Round trip 2", ms: 5000, error: "Timed out" },
    { label: "Round trip 3", ms: 200 }, { label: "Download", kbps: 40, ms: 3000 }]);
  assert.equal(median, 150);
  assert.equal(speed, 40);
  assert.equal(alerts.length, 2);
});

test("path lookup ignores outside addresses, tolerates a missing socket and accepts only route labels", async t => {
  const { lookupPath } = await import("../server/network-path.cjs");
  const { createServer } = await import("node:net");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(tmpdir() + "/pi-path-");
  const socket = dir + "/path";
  assert.deepEqual(await lookupPath("100.64.1.1", socket), { path: "unknown", reason: "unavailable" });
  const server = createServer(client => client.once("data", data => client.end(String(data) === "100.64.1.1\n" ? "direct\n" : "private-address")));
  await new Promise(resolve => server.listen(socket, resolve));
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.deepEqual(await lookupPath("::ffff:100.64.1.1", socket), { path: "direct" });
  assert.deepEqual(await lookupPath("100.64.1.2", socket), { path: "unknown", reason: "unavailable" });
  assert.deepEqual(await lookupPath("192.168.100.1", socket), { path: "unknown", reason: "not-tailnet" });
});
