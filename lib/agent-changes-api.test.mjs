import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const terminals = require("../server/agents/terminal-api.cjs");
const catalog = require("../server/agents/codex-catalog.cjs");
const claude = require("../server/agents/claude-sessions.cjs");
const { GET } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("../app/api/agent-changes/[provider]/[id]/route.ts");
const id = "11111111-1111-4111-8111-111111111111";
const request = (provider, cwd, entryId = "reply", path = `${cwd}/file.ts`) => GET(new Request(`http://localhost/api/agent-changes/${provider}/${id}?${new URLSearchParams({ cwd, entryId, path })}`), { params: Promise.resolve({ provider, id }) });

test("Codex recorded changes use only catalog thread/read, verify workspace and keep other files/turns out", async (t) => {
  const reads = [];
  t.mock.method(terminals, "authorizedCwd", (cwd) => cwd);
  t.mock.method(catalog, "readThread", async (threadId, options) => {
    reads.push({ threadId, options });
    return { cwd: "/repo", turns: [{ id: "turn", status: "completed", items: [
      { type: "userMessage", id: "u", text: "Edit" },
      { type: "fileChange", id: "change", status: "completed", changes: [{ path: "file.ts", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-before\n+recorded\n" }, { path: "other.ts", kind: { type: "add" }, diff: "OTHER FILE CONTENT" }] },
      { type: "agentMessage", id: "reply", text: "Done" },
    ] }] };
  });
  const response = await request("codex", "/repo");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  assert.match(body.file.edits[0].patch, /recorded/);
  assert.equal(JSON.stringify(body).includes("OTHER FILE CONTENT"), false);
  assert.deepEqual(reads, [{ threadId: id, options: { includeTurns: true } }]);
  assert.equal((await request("codex", "/wrong")).status, 403);
  assert.equal((await request("codex", "/repo", "other-turn")).status, 404);
  assert.equal((await request("codex", "/repo", "reply", "/repo/unrelated.ts")).status, 404);
  assert.equal((await request("unknown", "/repo")).status, 400);
});

test("Claude lazy reads recover a turn across history windows and never consult current workspace contents", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-agent-change-api-"));
  const oldHome = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(dir, "claude");
  t.after(() => { if (oldHome === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = oldHome; rmSync(dir, { recursive: true, force: true }); });
  const cwd = join(dir, "workspace");
  mkdirSync(cwd);
  const project = join(process.env.CLAUDE_CONFIG_DIR, "projects", claude.encodeCwd(cwd));
  mkdirSync(project, { recursive: true });
  const path = join(project, `${id}.jsonl`);
  const records = [
    { type: "user", uuid: "u", message: { role: "user", content: "Update" } },
    { type: "assistant", uuid: "a", message: { id: "call", role: "assistant", content: [{ type: "tool_use", id: "edit", name: "Edit", input: { file_path: `${cwd}/file.ts`, old_string: "old", new_string: "saved" } }] } },
    ...Array.from({ length: 1500 }, (_, i) => ({ type: "progress", isMeta: true, value: "padding".repeat(100), i })),
    { type: "user", uuid: "r", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "edit", content: "Updated" }] }, toolUseResult: { filePath: `${cwd}/file.ts`, originalFile: "PRIVATE PREIMAGE", structuredPatch: [{ oldStart: 80, oldLines: 1, newStart: 80, newLines: 1, lines: ["-old", "+saved"] }] } },
    { type: "assistant", uuid: "answer", message: { id: "reply", role: "assistant", content: [{ type: "text", text: "Done" }] } },
  ];
  const saved = records.map(JSON.stringify).join("\n") + "\n";
  writeFileSync(path, saved);
  const mtime = statSync(path).mtimeMs;
  writeFileSync(join(cwd, "file.ts"), "Changed again after this turn");
  t.mock.method(terminals, "authorizedCwd", (value) => value);
  const response = await request("claude", cwd, "reply:0");
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.file.additions, 1);
  assert.match(body.file.edits[0].patch, /@@ -80,1 \+80,1 @@/);
  assert.equal(JSON.stringify(body).includes("Changed again"), false);
  assert.equal(JSON.stringify(body).includes("PRIVATE PREIMAGE"), false);
  assert.equal(readFileSync(path, "utf8"), saved);
  assert.equal(statSync(path).mtimeMs, mtime);
  assert.equal((await request("claude", cwd, "missing:0")).status, 404);
});
