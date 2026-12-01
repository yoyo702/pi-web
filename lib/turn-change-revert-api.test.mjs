import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GET, POST } = await jiti.import("../app/api/sessions/[id]/changes/revert/route.ts");
const { cacheSessionPath } = await jiti.import("./session-reader.ts");
const { createTrackedWrite } = await jiti.import("./tracked-write.ts");

async function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-revert-api-")), id = `revert-${Date.now()}-${Math.random()}`;
  const previousDir = process.env.PI_WEB_CHANGE_CHECKPOINTS_DIR, previousRoots = globalThis.__piAllowedRootsCache;
  process.env.PI_WEB_CHANGE_CHECKPOINTS_DIR = join(cwd, "checkpoints");
  globalThis.__piAllowedRootsCache = { roots: new Set([cwd]), expiresAt: Date.now() + 60000 };
  t.after(() => { if (previousDir === undefined) delete process.env.PI_WEB_CHANGE_CHECKPOINTS_DIR; else process.env.PI_WEB_CHANGE_CHECKPOINTS_DIR = previousDir; globalThis.__piAllowedRootsCache = previousRoots; globalThis.__piSessions?.delete(id); rmSync(cwd, { recursive: true, force: true }); });
  const path = join(cwd, "file.ts"), sessionPath = join(cwd, "session.jsonl");
  writeFileSync(path, "user's dirty content\n");
  const result = await createTrackedWrite(cwd).execute("call", { path, content: "AI changes\n" }, undefined, undefined, { cwd });
  const entry = (id, parentId, message) => ({ type: "message", id, parentId, message, timestamp: "2026-11-29T00:00:00Z" });
  writeFileSync(sessionPath, [
    { type: "session", id, cwd, version: 3, timestamp: "2026-11-29T00:00:00Z" },
    entry("u", null, { role: "user", content: "Change file" }),
    entry("call-entry", "u", { role: "assistant", content: [{ type: "toolCall", id: "call", name: "write", arguments: { path, content: "AI changes\n" } }] }),
    entry("result", "call-entry", { role: "toolResult", toolCallId: "call", toolName: "write", content: result.content, details: result.details }),
    entry("answer", "result", { role: "assistant", content: [{ type: "text", text: "Done" }], stopReason: "stop" }),
    entry("other-branch", "u", { role: "assistant", content: [{ type: "text", text: "Nothing changed" }], stopReason: "stop" }),
  ].map((record) => JSON.stringify(record)).join("\n") + "\n");
  cacheSessionPath(id, sessionPath);
  const params = { params: Promise.resolve({ id }) };
  const url = `http://localhost/api/sessions/${id}/changes/revert`;
  const get = (entryId = "answer", filePath = path) => GET(new Request(`${url}?${new URLSearchParams({ entryId, path: filePath })}`), params);
  const post = (body, origin = "http://localhost") => POST(new Request(url, { method: "POST", headers: { host: "localhost", origin, "Content-Type": "application/json" }, body: JSON.stringify({ entryId: "answer", path, ...body }) }), params);
  return { cwd, id, path, params, get, post };
}

test("the real API previews and restores the selected turn without starting an agent or altering history", async (t) => {
  const f = await fixture(t);
  const response = await f.get(), preview = await response.json();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(preview.status, "ready");
  const beforeHistory = readFileSync(join(f.cwd, "session.jsonl"));
  const reverted = await f.post({ expectedHash: preview.expectedHash });
  assert.equal(reverted.status, 200);
  const body = await reverted.json();
  assert.equal(readFileSync(body.backupPath, "utf8"), "AI changes\n");
  assert.equal(readFileSync(f.path, "utf8"), "user's dirty content\n");
  assert.deepEqual(readFileSync(join(f.cwd, "session.jsonl")), beforeHistory);
  assert.equal((await (await f.get()).json()).status, "reverted");
  assert.equal(globalThis.__piSessions?.size ?? 0, 0);
});

test("cross-origin, wrong branch/path, missing hashes and active runtimes are rejected without a file change", async (t) => {
  const f = await fixture(t);
  const preview = await (await f.get()).json();
  assert.equal((await f.post({ expectedHash: preview.expectedHash }, "http://other.example")).status, 403);
  assert.equal((await f.post({})).status, 400);
  assert.equal((await f.post({ expectedHash: preview.expectedHash, entryId: "other-branch" })).status, 404);
  assert.equal((await f.post({ expectedHash: preview.expectedHash, path: join(f.cwd, "unrelated.ts") })).status, 404);
  assert.equal((await f.get("other-branch")).status, 404);
  globalThis.__piSessions ??= new Map();
  globalThis.__piSessions.set(f.id, { isRunning: () => true });
  assert.equal((await (await f.get()).json()).status, "conflict");
  assert.equal((await f.post({ expectedHash: preview.expectedHash })).status, 409);
  assert.equal(readFileSync(f.path, "utf8"), "AI changes\n");
});
