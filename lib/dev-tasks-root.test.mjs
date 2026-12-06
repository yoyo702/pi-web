import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { resolveRoot, install } = require("../server/dev-tasks/root.cjs");

const temp = (t) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-dev-tasks-root-"))); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const git = (cwd, ...args) => { const r = spawnSync("git", ["-C", cwd, "-c", "user.email=a@b.c", "-c", "user.name=t", ...args], { encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
const sha = (text) => createHash("sha256").update(text).digest("hex");
const task = (id) => ({ schemaVersion: 1, id, title: "T", status: "planned", nextAction: "", checklist: [], steps: [], sessions: [], createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });
function legacy(cwd, extra = {}) {
  const dir = join(cwd, "dev-notes"); mkdirSync(dir);
  const skill = "# Old skill";
  writeFileSync(join(dir, "SKILL.md"), `${skill}\n<!-- tianforge-managed:${sha(skill)} -->\n`);
  const helper = "console.log(1)\n";
  writeFileSync(join(dir, "task.cjs"), `// tianforge-managed:${sha(helper)}\n${helper}`);
  mkdirSync(join(dir, "2026-01-01-a-12345678"));
  writeFileSync(join(dir, "2026-01-01-a-12345678", "task.json"), JSON.stringify(task("2026-01-01-a-12345678")));
  writeFileSync(join(dir, ".write.lock"), "1");
  for (const [name, content] of Object.entries(extra)) writeFileSync(join(dir, name), content);
  return dir;
}

test("resolves a linked worktree to the main repository", (t) => {
  const root = temp(t), main = join(root, "main"), wt = join(root, "wt");
  mkdirSync(main); git(main, "init", "-q"); writeFileSync(join(main, "a"), "a"); git(main, "add", "a"); git(main, "commit", "-qm", "x");
  git(main, "worktree", "add", wt, "-b", "wt");
  const resolved = resolveRoot(wt);
  assert.equal(resolved.directory, join(main, "dev-tasks"));
  assert.equal(resolved.git, true);
  assert.equal(resolved.cwd, wt);
});

test("uses the cwd outside Git", (t) => {
  const cwd = temp(t);
  const resolved = resolveRoot(cwd);
  assert.equal(resolved.directory, join(cwd, "dev-tasks"));
  assert.equal(resolved.git, false);
  assert.equal(resolved.exists, false);
});

test("migrates an app-managed dev-notes folder", (t) => {
  const cwd = temp(t); legacy(cwd);
  const resolved = resolveRoot(cwd, { create: true });
  assert.equal(existsSync(join(cwd, "dev-notes")), false);
  assert.ok(existsSync(join(cwd, "dev-tasks", "2026-01-01-a-12345678", "task.json")));
  assert.deepEqual(resolved.warnings, []);
});

test("leaves dev-notes with user files in place", (t) => {
  const cwd = temp(t); legacy(cwd, { "mine.txt": "mine" });
  const resolved = resolveRoot(cwd, { create: true });
  assert.ok(existsSync(join(cwd, "dev-notes", "mine.txt")));
  assert.match(resolved.warnings[0], /dev-notes/);
});

test("does not migrate when dev-tasks already exists", (t) => {
  const cwd = temp(t); legacy(cwd); mkdirSync(join(cwd, "dev-tasks"));
  const resolved = resolveRoot(cwd, { create: true });
  assert.ok(existsSync(join(cwd, "dev-notes", "task.cjs")));
  assert.match(resolved.warnings[0], /dev-notes/);
});

test("install writes the shim, tool files and ignore rule; user edits survive", (t) => {
  const cwd = temp(t);
  const resolved = resolveRoot(cwd, { create: true });
  const { skillPaths } = install(resolved);
  assert.equal(skillPaths.length, 3);
  assert.match(readFileSync(join(cwd, "dev-tasks", "task.cjs"), "utf8"), /require\("\.\/tool\/cli\.cjs"\)/);
  for (const file of ["fsutil.cjs", "root.cjs", "tasks.cjs", "index.cjs"]) assert.ok(existsSync(join(cwd, "dev-tasks", "tool", file)), file);
  assert.match(readFileSync(join(cwd, ".gitignore"), "utf8"), /^\/dev-tasks\/$/m);
  writeFileSync(join(cwd, "dev-tasks", "tool", "tasks.cjs"), "// mine\n");
  install(resolved);
  assert.equal(readFileSync(join(cwd, "dev-tasks", "tool", "tasks.cjs"), "utf8"), "// mine\n");
});

test("refuses tracked dev-tasks files", (t) => {
  const cwd = temp(t); git(cwd, "init", "-q");
  mkdirSync(join(cwd, "dev-tasks")); writeFileSync(join(cwd, "dev-tasks", "x"), "x");
  git(cwd, "add", "-f", "dev-tasks/x");
  assert.throws(() => install(resolveRoot(cwd, { create: true })), { status: 409 });
});

test("list migrates an app-managed dev-notes folder without setup", (t) => {
  const cwd = temp(t); legacy(cwd);
  const store = require("../server/development-tasks.cjs");
  const listed = store.list(cwd);
  assert.deepEqual(listed.tasks.map((item) => item.id), ["2026-01-01-a-12345678"]);
  assert.equal(existsSync(join(cwd, "dev-notes")), false);
  assert.match(readFileSync(join(cwd, "dev-tasks", "task.cjs"), "utf8"), /require\("\.\/tool\/cli\.cjs"\)/);
  assert.ok(existsSync(join(cwd, "dev-tasks", "tool", "cli.cjs")));
  assert.equal(existsSync(join(cwd, ".agents")), false);
  assert.equal(existsSync(join(cwd, ".claude")), false);
  assert.equal(existsSync(join(cwd, ".gitignore")), false);
});

test("a worktree's own dev-notes is only warned about", (t) => {
  const root = temp(t), main = join(root, "main"), wt = join(root, "wt");
  mkdirSync(main); git(main, "init", "-q"); writeFileSync(join(main, "a"), "a"); git(main, "add", "a"); git(main, "commit", "-qm", "x");
  git(main, "worktree", "add", wt, "-b", "wt");
  legacy(wt);
  const resolved = resolveRoot(wt, { create: true });
  assert.ok(existsSync(join(wt, "dev-notes", "task.cjs")));
  assert.equal(existsSync(join(main, "dev-tasks", "2026-01-01-a-12345678")), false);
  assert.match(resolved.warnings.join("\n"), /dev-notes/);
  assert.match(resolved.warnings.join("\n"), /worktree/);
});

// ---- Final review fixes ----

test("C1: the core source directory falls back to the project tree when __dirname is a bundle placeholder", () => {
  const { coreSourceDirectory } = require("../server/dev-tasks/root.cjs");
  const real = join(process.cwd(), "server", "dev-tasks");
  assert.equal(coreSourceDirectory(real), real);
  assert.equal(coreSourceDirectory("/ROOT/server/dev-tasks-bundled-placeholder"), real);
});

const status = (cwd) => git(cwd, "status", "--porcelain", "--untracked-files=all");
const excludeRules = (cwd) => (readFileSync(join(cwd, ".git", "info", "exclude"), "utf8").match(/^\/dev-tasks\/$/gm) ?? []).length;

test("C2: a read-path migration keeps dev-tasks out of Git status without editing .gitignore", (t) => {
  const cwd = temp(t); git(cwd, "init", "-q"); legacy(cwd);
  const store = require("../server/development-tasks.cjs");
  store.list(cwd);
  assert.ok(existsSync(join(cwd, "dev-tasks", "2026-01-01-a-12345678")));
  assert.doesNotMatch(status(cwd), /dev-tasks/);
  assert.equal(existsSync(join(cwd, ".gitignore")), false);
  store.list(cwd);
  assert.equal(excludeRules(cwd), 1);
});

test("C2: startDraft in a fresh repository ignores dev-tasks once, keeping existing exclude lines", (t) => {
  const cwd = temp(t); git(cwd, "init", "-q");
  mkdirSync(join(cwd, ".git", "info"), { recursive: true });
  writeFileSync(join(cwd, ".git", "info", "exclude"), "# mine\n*.local");
  const store = require("../server/development-tasks.cjs");
  store.startDraft(cwd, { title: "One", mainSession: { engine: "pi", id: "s1" } });
  store.startDraft(cwd, { title: "Two", mainSession: { engine: "pi", id: "s1" } });
  store.list(cwd);
  assert.doesNotMatch(status(cwd), /dev-tasks/);
  const exclude = readFileSync(join(cwd, ".git", "info", "exclude"), "utf8");
  assert.ok(exclude.startsWith("# mine\n*.local\n"), exclude);
  assert.equal(excludeRules(cwd), 1);
});

test("C2: a missing .git/info/exclude is created; non-Git folders get nothing", (t) => {
  const repo = temp(t); git(repo, "init", "-q");
  rmSync(join(repo, ".git", "info"), { recursive: true, force: true });
  const store = require("../server/development-tasks.cjs");
  store.startDraft(repo, { title: "One", mainSession: { engine: "pi", id: "s1" } });
  assert.equal(excludeRules(repo), 1);
  assert.doesNotMatch(status(repo), /dev-tasks/);
  const plain = temp(t);
  store.startDraft(plain, { title: "One", mainSession: { engine: "pi", id: "s1" } });
  assert.equal(existsSync(join(plain, ".gitignore")), false);
  assert.equal(existsSync(join(plain, ".git")), false);
});

test("I1: repeated reads within the TTL resolve the main repository once", (t) => {
  const cwd = temp(t); git(cwd, "init", "-q");
  const root = require("../server/dev-tasks/root.cjs");
  const store = require("../server/development-tasks.cjs");
  const before = root.gitCallCount();
  store.list(cwd);
  const first = root.gitCallCount() - before;
  assert.ok(first >= 1);
  store.list(cwd);
  store.list(root.locateBase(cwd));
  assert.equal(root.gitCallCount() - before, first);
});

test("I2: OS and write-temp leftovers do not block migration", (t) => {
  const cwd = temp(t);
  legacy(cwd, { ".DS_Store": "x", ".write-1234": "x", ".confirmed-plan-abc.json": "{}" });
  const store = require("../server/development-tasks.cjs");
  const listed = store.list(cwd);
  assert.deepEqual(listed.warnings, []);
  assert.equal(existsSync(join(cwd, "dev-notes")), false);
  assert.deepEqual(listed.tasks.map((item) => item.id), ["2026-01-01-a-12345678"]);
});

for (const [name, prepare] of [
  ["user files", (cwd) => legacy(cwd, { "mine.txt": "mine" })],
  ["an existing dev-tasks", (cwd) => { legacy(cwd); mkdirSync(join(cwd, "dev-tasks")); }],
]) {
  test(`I2: refused migration (${name}) still lists legacy tasks read-only`, (t) => {
    const cwd = temp(t); prepare(cwd);
    writeFileSync(join(cwd, "dev-notes", "2026-01-01-a-12345678", "progress.md"), "# old progress\n");
    const store = require("../server/development-tasks.cjs");
    const listed = store.list(cwd);
    assert.ok(existsSync(join(cwd, "dev-notes")));
    assert.match(listed.warnings.join("\n"), /dev-notes/);
    assert.deepEqual(listed.tasks.map((item) => [item.id, item.legacy]), [["2026-01-01-a-12345678", true]]);
    assert.equal(store.readDocument(cwd, "2026-01-01-a-12345678", "progress").content, "# old progress\n");
    const task = listed.tasks[0];
    assert.throws(() => store.update(cwd, task.id, task.version, { title: "x" }), (error) => [403, 404].includes(error.status));
    assert.throws(() => store.writeDocument(cwd, task.id, "progress", "x", "missing"), (error) => [403, 404].includes(error.status));
  });
}

test("I2: a migration refreshes present managed native Skill copies, never user-edited or absent ones", (t) => {
  const cwd = temp(t); legacy(cwd);
  const old = "# Old native skill";
  mkdirSync(join(cwd, ".agents", "skills", "development-tasks"), { recursive: true });
  writeFileSync(join(cwd, ".agents", "skills", "development-tasks", "SKILL.md"), `${old}\n<!-- tianforge-managed:${sha(old)} -->\n`);
  mkdirSync(join(cwd, ".claude", "skills", "development-tasks"), { recursive: true });
  writeFileSync(join(cwd, ".claude", "skills", "development-tasks", "SKILL.md"), "# my own skill\n");
  const store = require("../server/development-tasks.cjs");
  store.list(cwd);
  const source = readFileSync(join(process.cwd(), "public", "skills", "development-tasks", "SKILL.md"), "utf8");
  assert.ok(readFileSync(join(cwd, ".agents", "skills", "development-tasks", "SKILL.md"), "utf8").startsWith(source));
  assert.equal(readFileSync(join(cwd, ".claude", "skills", "development-tasks", "SKILL.md"), "utf8"), "# my own skill\n");

  const bare = temp(t); legacy(bare);
  store.list(bare);
  assert.equal(existsSync(join(bare, ".agents")), false);
  assert.equal(existsSync(join(bare, ".claude")), false);
});

test("I2: a subfolder's dev-notes is described as a subfolder, not a worktree", (t) => {
  const main = temp(t); git(main, "init", "-q");
  const sub = join(main, "packages", "app"); mkdirSync(sub, { recursive: true });
  legacy(sub);
  const resolved = resolveRoot(sub);
  const warning = resolved.warnings.join("\n");
  assert.match(warning, /dev-notes/);
  assert.doesNotMatch(warning, /worktree/);
  assert.match(warning, /subfolder/);
});
