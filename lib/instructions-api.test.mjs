import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const dir = mkdtempSync(join(tmpdir(), "pi-web-instruction-api-"));
process.env.PI_CODING_AGENT_DIR = join(dir, "pi");
process.env.CLAUDE_CONFIG_DIR = join(dir, "claude");
process.env.CODEX_HOME = join(dir, "codex");
process.env.PI_WEB_ALLOWED_ROOTS_FILE = join(dir, "allowed.json");
process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
for (const folder of ["pi", "claude", "codex", "project"]) mkdirSync(join(dir, folder));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GET, PUT } = await jiti.import("../app/api/instructions/route.ts");
const { allowFileRoot } = await jiti.import("./file-access.ts");
const cwd = join(dir, "project");
allowFileRoot(cwd);
const put = (body) => PUT(new Request("http://localhost/api/instructions", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));

test("instruction endpoints preserve existing text, back up saves and reject stale versions", async () => {
  const file = join(cwd, "AGENTS.md");
  writeFileSync(file, "# Existing conventions\n");
  const response = await GET(new Request(`http://localhost/api/instructions?engine=pi&cwd=${encodeURIComponent(cwd)}`));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const loaded = await response.json();
  assert.equal(loaded.runtime.state, "not-loaded");
  assert.equal(loaded.documents.project.content, "# Existing conventions\n");
  const saved = await put({ engine: "pi", scope: "project", cwd, content: "# Existing conventions\n中文回答\n", version: loaded.documents.project.version });
  assert.equal(saved.status, 200);
  const result = await saved.json();
  assert.equal(readFileSync(result.backupPath, "utf8"), "# Existing conventions\n");
  assert.equal(result.snapshot.documents.project.content, "# Existing conventions\n中文回答\n");
  const conflict = await put({ engine: "pi", scope: "project", cwd, content: "Outdated draft", version: loaded.documents.project.version });
  assert.equal(conflict.status, 409);
  assert.equal(readFileSync(file, "utf8"), "# Existing conventions\n中文回答\n");
});

test("global instructions work without an open project and paths cannot be supplied by clients", async () => {
  const response = await GET(new Request("http://localhost/api/instructions?engine=codex"));
  const loaded = await response.json();
  assert.equal(loaded.documents.project, null);
  assert.equal(loaded.runtime.state, "restart-required");
  const result = await put({ engine: "codex", scope: "global", content: "Global rules", version: loaded.documents.global.version, path: join(cwd, "unrelated.txt") });
  assert.equal(result.status, 200);
  assert.equal(readFileSync(join(dir, "codex", "AGENTS.md"), "utf8"), "Global rules");
  assert.equal((await put({ engine: "unknown", scope: "global", content: "rules", version: "anything" })).status, 400);
  assert.equal((await put({ engine: "pi", scope: "project", content: "rules", version: "anything" })).status, 400);
});

test("Pi loaded/pending/disabled states inspect an existing runtime without starting one", async (t) => {
  const previous = globalThis.__piSessions;
  const session = {
    isAlive: () => true, resourcesChanged: true, forcesEmptySystemPrompt: false,
    inner: { sessionManager: { getCwd: () => cwd }, resourceLoader: { getAgentsFiles: () => ({ agentsFiles: [{ path: join(cwd, "AGENTS.md"), content: "Loaded earlier" }] }) } },
  };
  globalThis.__piSessions = new Map([["live-test", session]]);
  t.after(() => { globalThis.__piSessions = previous; });
  const read = async () => (await GET(new Request(`http://localhost/api/instructions?engine=pi&cwd=${encodeURIComponent(cwd)}&sessionId=live-test`))).json();
  assert.equal((await read()).runtime.state, "pending");
  assert.deepEqual((await read()).runtime.sources, [join(cwd, "AGENTS.md")]);
  session.resourcesChanged = false;
  assert.equal((await read()).runtime.state, "loaded");
  session.forcesEmptySystemPrompt = true;
  assert.equal((await read()).runtime.state, "tools-disabled");
  session.inner.sessionManager.getCwd = () => join(dir, "removed-project");
  assert.equal((await read()).runtime.state, "other-project");
});
