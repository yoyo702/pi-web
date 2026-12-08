import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

// Installed managed copies follow the application when a project is read; user files never change.
const require = createRequire(import.meta.url);
const core = require("../server/dev-tasks/index.cjs");
const BUNDLED = readFileSync(new URL("../public/skills/development-tasks/SKILL.md", import.meta.url), "utf8");

const temp = (t) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-dev-tasks-refresh-"))); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const sha = (text) => createHash("sha256").update(text).digest("hex");
const marked = (content) => `${content}\n<!-- tianforge-managed:${sha(content)} -->\n`;
const stripped = (text) => text.replace(/\n<!-- tianforge-managed:[a-f0-9]{64} -->\n$/, "");
const paths = (cwd) => [join(cwd, "dev-tasks", "SKILL.md"), join(cwd, ".agents", "skills", "development-tasks", "SKILL.md"), join(cwd, ".claude", "skills", "development-tasks", "SKILL.md")];
// A new process would have no memory of what it refreshed.
const forget = () => globalThis.__devTasksManagedRefresh?.clear();

test("an older managed Skill and tool copy are refreshed when the project is read, all three Skill copies alike", (t) => {
  const cwd = temp(t);
  core.setup(cwd);
  for (const file of paths(cwd)) assert.equal(stripped(readFileSync(file, "utf8")), BUNDLED, "setup installs the bundled Skill");
  // An application of an earlier version wrote these: valid markers, older content.
  for (const file of paths(cwd)) writeFileSync(file, marked("# An older Skill\n"));
  const tool = join(cwd, "dev-tasks", "tool", "tasks.cjs");
  writeFileSync(tool, `// tianforge-managed:${sha("// old tool\n")}\n// old tool\n`);
  forget();
  core.list(cwd);
  for (const file of paths(cwd)) assert.equal(stripped(readFileSync(file, "utf8")), BUNDLED, file);
  assert.doesNotMatch(readFileSync(tool, "utf8"), /old tool/);
  assert.equal(readFileSync(tool, "utf8").split("\n").slice(1).join("\n"), readFileSync(new URL("../server/dev-tasks/tasks.cjs", import.meta.url), "utf8"), "the tool copy matches the core file");
});

test("a copy the user edited, and one without our marker, are never overwritten", (t) => {
  const cwd = temp(t);
  core.setup(cwd);
  const [own, agents, claude] = paths(cwd);
  writeFileSync(own, `${marked("# older\n")}edited by the user\n`);
  writeFileSync(agents, "# my own skill\n");
  writeFileSync(claude, marked("# older claude copy\n"));
  forget();
  core.list(cwd);
  assert.match(readFileSync(own, "utf8"), /edited by the user/);
  assert.equal(readFileSync(agents, "utf8"), "# my own skill\n");
  assert.equal(stripped(readFileSync(claude, "utf8")), BUNDLED, "an untouched copy beside edited ones still follows");
});

test("a project that was never set up gets no files from a read, and the same stamp is not refreshed twice", (t) => {
  const cwd = temp(t);
  core.list(cwd);
  assert.equal(existsSync(join(cwd, "dev-tasks", "SKILL.md")), false);
  assert.equal(existsSync(join(cwd, ".agents")), false);
  assert.equal(existsSync(join(cwd, ".claude")), false);
  core.setup(cwd);
  const [file] = paths(cwd);
  core.list(cwd);                       // the first read records which sources this process has seen
  writeFileSync(file, marked("# older\n"));
  const past = new Date(Date.now() - 60_000);
  utimesSync(file, past, past);
  core.list(cwd);
  assert.equal(readFileSync(file, "utf8"), marked("# older\n"), "unchanged sources are not looked at again (reads stay cheap)");
  forget();
  core.list(cwd);
  assert.equal(stripped(readFileSync(file, "utf8")), BUNDLED);
  const written = statSync(file).mtimeMs;
  forget();
  core.list(cwd);
  assert.equal(statSync(file).mtimeMs, written, "an up-to-date copy is not rewritten");
});
