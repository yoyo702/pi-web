import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, existsSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const dir = mkdtempSync(join(tmpdir(), "pi-web-development-api-"));
process.env.PI_WEB_ALLOWED_ROOTS_FILE = join(dir, "allowed.json");
process.env.PI_CODING_AGENT_DIR = join(dir, "pi");
process.env.CODEX_HOME = join(dir, "codex");
mkdirSync(process.env.PI_CODING_AGENT_DIR);
mkdirSync(process.env.CODEX_HOME);
process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GET, POST, PATCH } = await jiti.import("../app/api/development-tasks/route.ts");
const { allowFileRoot } = await jiti.import("./file-access.ts");
const cwd = join(dir, "project"); mkdirSync(cwd); allowFileRoot(cwd);
const input = { confirmed: true, cwd, title: "API task", goal: "Verify isolated project records", acceptance: ["Task state persists"] };
const req = (method, body, headers = {}) => new Request("http://localhost/api/development-tasks", { method, headers: { host: "localhost", "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

test("read-only browsing, project authorization and same-origin JSON mutation requirements", async () => {
  const listed = await GET(new Request(`http://localhost/api/development-tasks?cwd=${encodeURIComponent(cwd)}`));
  assert.equal(listed.status, 200); assert.equal(listed.headers.get("cache-control"), "no-store");
  assert.equal(existsSync(join(cwd, "dev-notes")), false);
  assert.equal((await GET(new Request("http://localhost/api/development-tasks?cwd=relative"))).status, 400);
  const outside = join(dir, "outside"); mkdirSync(outside);
  assert.equal((await GET(new Request(`http://localhost/api/development-tasks?cwd=${encodeURIComponent(outside)}`))).status, 403);
  assert.equal((await POST(req("POST", input, { origin: "https://other.example" }))).status, 403);
  assert.equal((await POST(req("POST", input, { "content-type": "text/plain" }))).status, 415);
  assert.equal((await POST(new Request("http://localhost/api/development-tasks", { method: "POST", headers: { host: "localhost", "content-type": "application/json" }, body: "invalid" }))).status, 400);
  assert.equal((await POST(req("POST", { ...input, goal: "x".repeat(256 * 1024) }))).status, 413);
  assert.equal(existsSync(join(cwd, "dev-notes")), false);
});

test("task and document endpoints round-trip, reject stale edits and preserve independent fields", async () => {
  const created = await POST(req("POST", input)); assert.equal(created.status, 201);
  const { task } = await created.json();
  const changed = await PATCH(req("PATCH", { cwd, id: task.id, version: task.version, patch: { status: "in_progress" } }));
  assert.equal(changed.status, 200);
  assert.equal((await PATCH(req("PATCH", { cwd, id: task.id, version: task.version, patch: { nextAction: "stale" } }))).status, 409);
  const read = await GET(new Request(`http://localhost/api/development-tasks?cwd=${encodeURIComponent(cwd)}&id=${task.id}&document=progress`));
  const { file } = await read.json();
  assert.equal((await PATCH(req("PATCH", { cwd, id: task.id, document: "progress", version: file.version, content: "# Recorded verification\n" }))).status, 200);
  assert.equal(readFileSync(file.path, "utf8"), "# Recorded verification\n");
  assert.equal((await PATCH(req("PATCH", { cwd, id: task.id, document: "progress", version: file.version, content: "stale" }))).status, 409);
  const linked = await PATCH(req("PATCH", { cwd, id: task.id, action: "link", session: { engine: "pi", id: "actual-session-id" } }));
  assert.equal(linked.status, 200);
  assert.equal((await linked.json()).task.sessions.length, 1);
  assert.equal((await GET(new Request(`http://localhost/api/development-tasks?cwd=${encodeURIComponent(cwd)}&id=${task.id}&document=unknown`))).status, 400);
});
