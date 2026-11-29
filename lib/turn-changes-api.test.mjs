import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GET } = await jiti.import("../app/api/sessions/[id]/changes/route.ts");
const { cacheSessionPath } = await jiti.import("./session-reader.ts");

test("reads the saved edit after workspace changes, rejects unrelated paths, and never starts a runtime", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-turn-api-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = "turn-api-test";
  const path = join(dir, "session.jsonl");
  const patch = "--- a/file.ts\n+++ b/file.ts\n@@ -1 +1 @@\n-old\n+saved\n";
  const message = (id, parentId, message) => ({ type: "message", id, parentId, timestamp: "2026-11-29T00:00:00Z", message });
  writeFileSync(path, [
    { type: "session", id, version: 3, cwd: dir, timestamp: "2026-11-29T00:00:00Z" },
    message("u", null, { role: "user", content: "Edit file" }),
    message("a", "u", { role: "assistant", content: [{ type: "toolCall", id: "call", name: "edit", arguments: { path: "file.ts" } }] }),
    message("r", "a", { role: "toolResult", toolCallId: "call", toolName: "edit", content: [], details: { patch } }),
    message("answer", "r", { role: "assistant", content: [{ type: "text", text: "Done" }] }),
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  writeFileSync(join(dir, "file.ts"), "changed after the recorded turn\n");
  cacheSessionPath(id, path);
  const params = { params: Promise.resolve({ id }) };
  const url = (path) => new Request(`http://localhost/api/sessions/${id}/changes?${new URLSearchParams({ entryId: "answer", path })}`);
  const response = await GET(url(join(dir, "file.ts")), params);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).file.edits[0].patch, patch);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal((await GET(url("/etc/passwd"), params)).status, 404);
  assert.equal((await GET(new Request(`http://localhost/api/sessions/${id}/changes`), params)).status, 400);
  assert.equal(globalThis.__piSessions?.size ?? 0, 0);
});
