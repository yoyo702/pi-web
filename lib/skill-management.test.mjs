import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createJiti } from "jiti";

const home = mkdtempSync(join(tmpdir(), "pi-web-skill-test-"));
process.env.HOME = home;
const agent = process.env.PI_CODING_AGENT_DIR = join(home, ".pi/agent");
const cwd = join(home, "work");
const roots = new Set([cwd]);
mkdirSync(cwd);
mkdirSync(agent, { recursive: true });
process.once("exit", () => rmSync(home, { recursive: true, force: true }));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { skillManagement, toggleSkillContent } = await jiti.import("./skill-management.ts");
const { GET, DELETE, PATCH } = await jiti.import("../app/api/skills/route.ts");
const origin = "http://localhost:30141";
const request = (method, data, source = origin) => new Request(origin + "/api/skills?cwd=" + encodeURIComponent(cwd), {
  method, headers: { host: "localhost:30141", origin: source, "content-type": "application/json" },
  body: data && JSON.stringify({ cwd, ...data }),
});
function createSkill(folder, name) {
  mkdirSync(folder, { recursive: true });
  const filePath = join(folder, "SKILL.md");
  writeFileSync(filePath, `---\nname: ${name}\ndescription: Temporary skill\n---\nBody\n`);
  return filePath;
}
async function list() {
  globalThis.__piAllowedRootsCache = { roots, expiresAt: Date.now() + 50000 };
  const res = await GET(request("GET"));
  assert.equal(res.status, 200);
  return (await res.json()).skills;
}

test("global .agents skill toggles, requires fresh confirmation and disappears without destroying its files", async () => {
  const folder = join(home, ".agents/skills/demo");
  const filePath = createSkill(folder, "demo");
  const original = readFileSync(filePath, "utf8");
  const skill = (await list()).find(s => s.name === "demo");
  assert.equal(skill.canToggle, true);
  const action = { filePath, version: skill.removal.version, confirm: true };
  assert.equal(skill.workspaceLocal, false);
  assert.equal((await DELETE(request("DELETE", { ...action, workspaceOnly: true }))).status, 403);
  assert.equal((await PATCH(request("PATCH", { filePath, workspaceOnly: true, disableModelInvocation: true }))).status, 403);
  assert.equal(readFileSync(filePath, "utf8"), original);
  assert.equal((await DELETE(request("DELETE", action, "https://unrelated.invalid"))).status, 403);
  assert.equal((await DELETE(request("DELETE", { ...action, confirm: false }))).status, 400);
  const toggle = await PATCH(request("PATCH", { filePath, disableModelInvocation: true }));
  assert.equal(toggle.status, 200);
  assert.equal((await list()).find(s => s.name === "demo").disableModelInvocation, true);
  assert.equal((await DELETE(request("DELETE", action))).status, 409);
  const enabled = await PATCH(request("PATCH", { filePath, disableModelInvocation: false }));
  assert.equal(readFileSync(filePath, "utf8"), original);
  const deleted = await DELETE(request("DELETE", { ...action, version: (await enabled.json()).removal.version }));
  assert.equal(deleted.status, 200);
  assert.equal(existsSync(folder), false);
  assert.equal(readFileSync(join((await deleted.json()).backup, "SKILL.md"), "utf8"), original);
  assert.ok(!(await list()).some(s => s.name === "demo"));
});

test("removing a global directory link leaves its target intact", async () => {
  const source = join(home, "repo");
  const file = createSkill(source, "linked");
  const path = join(agent, "skills/linked");
  mkdirSync(join(agent, "skills"), { recursive: true });
  symlinkSync(source, path);
  const skill = (await list()).find(s => s.name === "linked");
  assert.equal(skill.removal.link, true);
  const res = await DELETE(request("DELETE", { filePath: skill.filePath, version: skill.removal.version, confirm: true }));
  assert.equal(res.status, 200);
  assert.ok(existsSync(file));
  assert.ok(!existsSync(path));
});

test("reject arbitrary paths, plugin removal and project links to external files", async () => {
  const outside = createSkill(join(home, "outside"), "external");
  const path = join(cwd, ".agents/skills/external");
  mkdirSync(path, { recursive: true });
  symlinkSync(outside, join(path, "SKILL.md"));
  await list();
  const edit = filePath => PATCH(request("PATCH", { filePath, disableModelInvocation: true }));
  assert.equal((await edit(outside)).status, 409);
  assert.equal((await edit(join(path, "SKILL.md"))).status, 403);
  assert.equal(skillManagement({ filePath: outside, sourceInfo: { origin: "package" } }, roots, agent).removal, undefined);
});

test("frontmatter edits preserve the body, line endings and avoid duplicate keys", () => {
  const text = "---\r\nname: x\r\ndisable-model-invocation: false\r\n---\r\ndisable-model-invocation: example";
  const disabled = toggleSkillContent(text, true);
  assert.equal(disabled, "---\r\ndisable-model-invocation: true\r\nname: x\r\n---\r\ndisable-model-invocation: example");
  assert.equal(toggleSkillContent(disabled, false), text.replace("disable-model-invocation: false\r\n", ""));
});
