import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GET, POST } = await jiti.import("../app/api/sessions/[id]/subagents/route.ts");
const { cacheSessionPath } = await jiti.import("./session-reader.ts");
const { savePiSubagents } = await jiti.import("./pi-subagent-store.ts");
const { GET: GET_STATE } = await jiti.import("../app/api/sessions/[id]/state/route.ts");

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-subagent-api-")), id = randomUUID(), jobId = randomUUID();
  const file = join(dir, "session.jsonl");
  writeFileSync(file, JSON.stringify({ type: "session", id, cwd: dir, version: 3, timestamp: new Date().toISOString() }) + "\n");
  cacheSessionPath(id, file);
  const previous = globalThis.__piAllowedRootsCache;
  globalThis.__piAllowedRootsCache = { roots: new Set([dir]), expiresAt: Date.now() + 60000 };
  t.after(() => { globalThis.__piAllowedRootsCache = previous; globalThis.__piSessions?.delete(id); rmSync(dir, { recursive: true, force: true }); });
  const job = { id: jobId, name: "Audit", status: "running", model: "actual-child", provider: "test", modelSource: "reported", thinkingLevel: "medium", thinkingSource: "reported",
    startedAt: 1, updatedAt: 2, timeoutSeconds: 600, tools: ["read"], turns: 2, task: "PRIVATE TASK", result: "PRIVATE RESULT", truncated: false, stepsVersion: 1, steps: [{ id: "tool-1", tool: "read", status: "running", startedAt: 1 }] };
  savePiSubagents(id, [job]);
  const url = `http://localhost/api/sessions/${id}/subagents`, params = { params: Promise.resolve({ id }) };
  const post = (body, origin = "http://localhost") => POST(new Request(url, { method: "POST", headers: { host: "localhost", origin, "Content-Type": "application/json" }, body: JSON.stringify(body) }), params);
  return { id, job, get: (query = "") => GET(new Request(url + query), params), post };
}
test("read-only API restores orphaned work, bounds metadata and fetches results only on request", async (t) => {
  const f = fixture(t), before = globalThis.__piSessions?.size ?? 0;
  const response = await f.get(), body = await response.json();
  assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(body.agents[0].status, "interrupted"); assert.equal(body.agents[0].model, "actual-child");
  assert.equal(JSON.stringify(body).includes("PRIVATE"), false);
  const result = await (await f.get(`?jobId=${f.job.id}`)).json(); assert.equal(result.job.result, "PRIVATE RESULT");
  assert.equal(body.agents[0].steps, undefined);
  assert.equal(result.job.steps[0].status, "interrupted");
  const state = await GET_STATE(new Request(`http://localhost/api/sessions/${f.id}/state`), { params: Promise.resolve({ id: f.id }) });
  assert.equal((await state.json()).state.subAgents[0].status, "interrupted");
  assert.equal(globalThis.__piSessions?.size ?? 0, before);
  assert.equal((await f.get(`?jobId=${randomUUID()}`)).status, 404);
});
test("cancel requires same origin, a valid task and a live owner; it never cold-starts a runtime", async (t) => {
  const f = fixture(t);
  assert.equal((await f.post({ action: "cancel", id: f.job.id }, "http://other.example")).status, 403);
  assert.equal((await f.post({ action: "spawn", id: f.job.id })).status, 400);
  assert.equal((await f.post({ action: "cancel", id: f.job.id })).status, 409);
  let cancelled = false;
  globalThis.__piSessions ??= new Map();
  globalThis.__piSessions.set(f.id, { subagents: { get: (id) => id === f.job.id ? f.job : undefined, list: () => [{ ...f.job, status: "cancelled" }], cancel: async () => { cancelled = true; return { ...f.job, status: "cancelled" }; } } });
  const response = await f.post({ action: "cancel", id: f.job.id });
  assert.equal(response.status, 200); assert.equal(cancelled, true);
  assert.equal((await response.json()).job.status, "cancelled");
});
