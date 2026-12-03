import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, rmSync, existsSync, chmodSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createRequire } from "node:module";
import { createJiti } from "jiti";

const require = createRequire(import.meta.url);
const store = require("../server/development-tasks.cjs");
const { developmentTaskPrompt, developmentTaskProgress, developmentTaskIdFromPrompt } = await createJiti(import.meta.url).import("./development-tasks.ts");
function project(t, git = false) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-development tasks-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  if (git) assert.equal(spawnSync("git", ["init", "-q", cwd]).status, 0);
  return cwd;
}
const input = { confirmed: true, title: "恢复手机消息", goal: "恢复前台时补齐消息，不打断运行", acceptance: ["补齐消息", "不会重复"] };
const create = (cwd) => store.create(cwd, input);

test("enabling the chat Skill creates no task; only a confirmed plan creates a card", async (t) => {
  const cwd = project(t, true);
  store.setup(cwd);
  assert.deepEqual(store.list(cwd).tasks, []);
  for (const directory of [".agents", ".claude"]) {
    assert.ok(existsSync(join(cwd, directory, "skills/development-tasks/SKILL.md")));
    assert.equal(spawnSync("git", ["-C", cwd, "check-ignore", "-q", `${directory}/skills/development-tasks/SKILL.md`]).status, 0);
  }
  const { loadSkillsFromDir } = await import("@earendil-works/pi-coding-agent");
  const discovered = loadSkillsFromDir({ dir: join(cwd, ".agents/skills"), source: "project" });
  assert.equal(discovered.skills.find((skill) => skill.name === "development-tasks")?.baseDir, join(cwd, ".agents/skills/development-tasks"));
  const file = join(cwd, "dev-notes", ".confirmed-plan.json"); writeFileSync(file, JSON.stringify(input));
  const helper = join(cwd, "dev-notes", "task.cjs");
  assert.equal(spawnSync(process.execPath, [helper, "create", "--file", file]).status, 1);
  assert.deepEqual(store.list(cwd).tasks, []);
  const result = spawnSync(process.execPath, [helper, "create", "--file", file, "--confirmed"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).checklist.length, 2);
  assert.equal(store.list(cwd).tasks.length, 1);
  assert.throws(() => store.create(cwd, { title: "unconfirmed" }), { status: 400 });
  assert.throws(() => store.create(cwd, { ...input, acceptance: [] }), { status: 400 });
});

test("managed workflow updates replace old generated assets and retain user customizations", (t) => {
  const cwd = project(t), task = create(cwd);
  const old = "// Older generated helper\n";
  const digest = require("node:crypto").createHash("sha256").update(old).digest("hex");
  const file = join(cwd, "dev-notes/task.cjs");
  writeFileSync(file, `// tianforge-managed:${digest}\n${old}`);
  store.prepare(cwd, task.id);
  assert.ok(readFileSync(file, "utf8").includes('command === "create"'));
  writeFileSync(file, "// My customized helper\n");
  store.prepare(cwd, task.id);
  assert.equal(readFileSync(file, "utf8"), "// My customized helper\n");
});

test("changing acceptance text invalidates the previous pass instead of reusing completion", (t) => {
  const cwd = project(t);
  let task = create(cwd);
  task = store.update(cwd, task.id, task.version, { checklist: task.checklist.map((item) => ({ ...item, done: true })), status: "completed" });
  task = store.update(cwd, task.id, task.version, { checklist: task.checklist.map((item, i) => i === 0 ? { ...item, text: "不同网络下也能恢复消息" } : item) });
  assert.equal(task.checklist[0].done, false);
  assert.equal(task.checklist[1].done, true);
  assert.equal(task.status, "review");
});

test("updating existing records preserves their file permission bits", (t) => {
  if (process.platform === "win32") return t.skip("POSIX file modes");
  const cwd = project(t);
  writeFileSync(join(cwd, ".gitignore"), "# Existing\n"); chmodSync(join(cwd, ".gitignore"), 0o640);
  const task = create(cwd);
  assert.equal(statSync(join(cwd, ".gitignore")).mode & 0o777, 0o640);
  const doc = store.readDocument(cwd, task.id, "research"); chmodSync(doc.path, 0o640);
  store.writeDocument(cwd, task.id, "research", "Updated finding", doc.version);
  assert.equal(statSync(doc.path).mode & 0o777, 0o640);
});

test("short filesystem reads still return the entire document and metadata", (t) => {
  const cwd = project(t);
  const task = create(cwd);
  const doc = store.readDocument(cwd, task.id, "research");
  const content = "调查结果与边界\n".repeat(20); writeFileSync(doc.path, content);
  const fs = require("node:fs"), original = fs.readSync;
  try {
    fs.readSync = (fd, buffer, offset, length, position) => original(fd, buffer, offset, Math.min(length, 7), position);
    assert.equal(store.readDocument(cwd, task.id, "research").content, content);
    assert.equal(store.list(cwd).tasks[0].id, task.id);
  } finally { fs.readSync = original; }
});

test("simultaneous stale-lock recovery cannot steal another writer's new lock", async (t) => {
  const cwd = project(t), task = create(cwd);
  writeFileSync(join(cwd, "dev-notes/.write.lock"), "2147483647");
  const children = [];
  t.after(() => { for (const child of children) if (child.exitCode === null) child.kill(); });
  const writer = (name) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("../server/agents/fixtures/development-task-lock-writer.cjs", import.meta.url)), fileURLToPath(new URL("../server/development-tasks.cjs", import.meta.url)), cwd, task.id, task.version, name], { stdio: "ignore" });
    children.push(child); return child;
  };
  const until = async (condition) => {
    const deadline = Date.now() + 5000;
    while (!condition()) { if (Date.now() > deadline) throw new Error("Writer synchronization timed out"); await new Promise((resolve) => setTimeout(resolve, 5)); }
  };
  const a = writer("A");
  await until(() => existsSync(join(cwd, "A-recovering")));
  const b = writer("B");
  await until(() => existsSync(join(cwd, "B-recovering")) || existsSync(join(cwd, "B-result")));
  writeFileSync(join(cwd, "A-recover"), "go");
  await until(() => existsSync(join(cwd, "A-writing")));
  writeFileSync(join(cwd, "B-recover"), "go");
  await until(() => existsSync(join(cwd, "B-result")));
  writeFileSync(join(cwd, "A-commit"), "go");
  await until(() => existsSync(join(cwd, "A-result")));
  await until(() => a.exitCode !== null && b.exitCode !== null);
  assert.equal(readFileSync(join(cwd, "A-result"), "utf8"), "saved");
  assert.match(readFileSync(join(cwd, "B-result"), "utf8"), /^409:/);
  assert.equal(store.list(cwd).tasks[0].nextAction, "A");
});

test("browsing is read-only; creation keeps records local, readable and excluded from Git", (t) => {
  const cwd = project(t, true);
  writeFileSync(join(cwd, ".gitignore"), "# Existing\r\nnode_modules/\r\n");
  assert.deepEqual(store.list(cwd).tasks, []);
  assert.equal(existsSync(join(cwd, "dev-notes")), false);
  const task = create(cwd);
  assert.equal(task.title, input.title);
  assert.equal(task.status, "planned");
  assert.deepEqual(developmentTaskProgress(task), { done: 0, total: 2 });
  assert.equal(spawnSync("git", ["-C", cwd, "check-ignore", "-q", `dev-notes/${task.id}/task.json`]).status, 0);
  assert.ok(readFileSync(join(cwd, ".gitignore"), "utf8").startsWith("# Existing\r\nnode_modules/\r\n"));
  const list = store.list(cwd);
  assert.equal(list.initialized, true);
  assert.equal(list.tasks.length, 1);
  for (const name of ["requirements", "research", "progress", "summary"]) assert.ok(store.readDocument(cwd, task.id, name).content);
  assert.ok(readFileSync(join(cwd, "dev-notes", "SKILL.md"), "utf8").includes("name: development-tasks"));
  create(cwd);
  assert.equal(readFileSync(join(cwd, ".gitignore"), "utf8").match(/\/dev-notes\//g).length, 1);
});

test("a later Git negation cannot silently re-enable tracking process documents", (t) => {
  const cwd = project(t, true);
  writeFileSync(join(cwd, ".gitignore"), "/dev-notes/\n!/dev-notes/\n");
  const task = create(cwd);
  assert.equal(spawnSync("git", ["-C", cwd, "check-ignore", "-q", `dev-notes/${task.id}/task.json`]).status, 0);
});

test("metadata and document writes reject stale snapshots and preserve unrelated changes", (t) => {
  const cwd = project(t);
  const first = create(cwd);
  const saved = store.update(cwd, first.id, first.version, { nextAction: "检查重复消息", status: "in_progress" });
  assert.throws(() => store.update(cwd, first.id, first.version, { title: "stale" }), { status: 409 });
  assert.equal(store.list(cwd).tasks[0].nextAction, "检查重复消息");
  const file = store.readDocument(cwd, first.id, "progress");
  writeFileSync(file.path, "External agent result\n");
  assert.throws(() => store.writeDocument(cwd, first.id, "progress", "stale draft", file.version), { status: 409 });
  assert.equal(readFileSync(file.path, "utf8"), "External agent result\n");
  const current = store.readDocument(cwd, first.id, "progress");
  store.writeDocument(cwd, first.id, "progress", "Merged result\n", current.version);
  assert.equal(store.list(cwd).tasks[0].version, saved.version, "a document save does not falsely invalidate unrelated metadata");
  assert.equal(store.readDocument(cwd, first.id, "progress").content, "Merged result\n");
});

test("completion requires evidence items and reopening an item reopens the task", (t) => {
  const cwd = project(t);
  let task = create(cwd);
  assert.throws(() => store.update(cwd, task.id, task.version, { status: "completed" }), { status: 400 });
  task = store.update(cwd, task.id, task.version, { checklist: task.checklist.map((item) => ({ ...item, done: true })), status: "completed" });
  assert.equal(task.status, "completed");
  task = store.update(cwd, task.id, task.version, { checklist: task.checklist.map((item, i) => i === 0 ? { ...item, done: false } : item) });
  assert.equal(task.status, "review");
  assert.throws(() => store.update(cwd, task.id, task.version, { checklist: [], status: "completed" }), { status: 400 });
  assert.throws(() => store.update(cwd, task.id, task.version, { id: "changed" }), { status: 400 });
});

test("malformed records are reported and symlinks cannot escape the project", (t) => {
  const cwd = project(t);
  const external = project(t);
  const task = create(cwd);
  mkdirSync(join(cwd, "dev-notes", "broken"));
  writeFileSync(join(cwd, "dev-notes", "broken", "task.json"), "bad json");
  symlinkSync(external, join(cwd, "dev-notes", "outside"), "dir");
  const list = store.list(cwd);
  assert.equal(list.tasks.length, 1);
  assert.equal(list.warnings.length, 2);
  const file = store.readDocument(cwd, task.id, "progress");
  const target = join(external, "private.md"); writeFileSync(target, "untouched");
  rmSync(file.path); symlinkSync(target, file.path);
  assert.throws(() => store.readDocument(cwd, task.id, "progress"), { status: 400 });
  assert.throws(() => store.writeDocument(cwd, task.id, "progress", "overwrite", file.version), { status: 400 });
  assert.throws(() => store.readDocument(cwd, "../outside", "progress"), { status: 400 });
  assert.throws(() => store.readDocument(cwd, task.id, "../../private"), { status: 400 });
  assert.equal(readFileSync(target, "utf8"), "untouched");
  const another = project(t); symlinkSync(external, join(another, "dev-notes"), "dir");
  assert.throws(() => store.list(another), { status: 400 });
  assert.throws(() => create(another), { status: 400 });
});

test("initialization refuses tracked notes or a symbolic .gitignore and leaves them intact", (t) => {
  const cwd = project(t, true);
  mkdirSync(join(cwd, "dev-notes"));
  writeFileSync(join(cwd, "dev-notes", "existing.md"), "existing tracked record");
  assert.equal(spawnSync("git", ["-C", cwd, "add", "dev-notes/existing.md"]).status, 0);
  assert.throws(() => create(cwd), { status: 409 });
  assert.equal(existsSync(join(cwd, ".gitignore")), false);
  const another = project(t), outside = project(t);
  const target = join(outside, "ignore"); writeFileSync(target, "untouched");
  symlinkSync(target, join(another, ".gitignore"));
  assert.throws(() => create(another), { status: 400 });
  assert.equal(readFileSync(target, "utf8"), "untouched");
});

test("links are relative idempotent mutations and limits apply to external file edits too", (t) => {
  const cwd = project(t);
  const task = create(cwd);
  const changed = store.update(cwd, task.id, task.version, { nextAction: "Concurrent change" });
  const linked = store.linkSession(cwd, task.id, { engine: "codex", id: "real-thread-123" });
  assert.equal(linked.nextAction, changed.nextAction);
  assert.equal(store.linkSession(cwd, task.id, linked.sessions[0]).sessions.length, 1);
  assert.throws(() => store.linkSession(cwd, task.id, { engine: "unknown", id: "bad" }), { status: 400 });
  const file = store.readDocument(cwd, task.id, "progress");
  assert.throws(() => store.writeDocument(cwd, task.id, "progress", "x".repeat(128 * 1024 + 1), file.version), { status: 400 });
  writeFileSync(file.path, "x".repeat(128 * 1024 + 1));
  assert.throws(() => store.readDocument(cwd, task.id, "progress"), { status: 400 });
});

test("the copied helper works in project paths with spaces, shares locks and rejects stale agent writes", (t) => {
  const cwd = project(t);
  const task = create(cwd);
  const cli = (...args) => spawnSync(process.execPath, [join(cwd, "dev-notes", "task.cjs"), ...args], { encoding: "utf8" });
  let result = cli("show", task.id);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).version, task.version);
  result = cli("update", task.id, "--version", task.version, "--status", "in_progress", "--next", "验证真实行为");
  assert.equal(result.status, 0, result.stderr);
  const updated = JSON.parse(result.stdout);
  result = cli("check", task.id, task.checklist[0].id, "--version", task.version, "--done", "true");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /修改/);
  result = cli("check", task.id, task.checklist[0].id, "--version", updated.version, "--done", "true");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(store.list(cwd).tasks[0].checklist[0].done, true);
  writeFileSync(join(cwd, "dev-notes", ".write.lock"), String(process.pid));
  assert.throws(() => store.update(cwd, task.id, JSON.parse(result.stdout).version, {}), { status: 409 });
  assert.equal(readFileSync(join(cwd, "dev-notes", ".write.lock"), "utf8"), String(process.pid));
  writeFileSync(join(cwd, "dev-notes", ".write.lock"), "2147483647");
  const patchFile = join(cwd, "task-patch.json");
  writeFileSync(patchFile, JSON.stringify({ title: "Refined acceptance", nextAction: "Verify the new scope" }));
  result = cli("update", task.id, "--version", JSON.parse(result.stdout).version, "--file", patchFile);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(store.list(cwd).tasks[0].title, "Refined acceptance");
  const doc = JSON.parse(cli("read", task.id, "progress").stdout);
  const draftFile = join(cwd, "draft with spaces.md");
  writeFileSync(draftFile, "Literal `code` and $(not-a-command)\n");
  result = cli("write", task.id, "progress", "--version", doc.version, "--file", draftFile);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(store.readDocument(cwd, task.id, "progress").content, "Literal `code` and $(not-a-command)\n");
});

test("handoffs include the local skill and durable task context without auto-committing", (t) => {
  const task = create(project(t));
  const prompt = developmentTaskPrompt(task);
  assert.ok(prompt.includes(`dev-notes/${task.id}/task.json`));
  assert.match(prompt, /dev-notes\/SKILL.md/);
  assert.match(prompt, /node dev-notes\/task.cjs/);
  assert.match(developmentTaskPrompt(task, true), /summary.md/);
  assert.match(developmentTaskPrompt(task, true), /不要自动提交/);
  assert.equal(developmentTaskIdFromPrompt(prompt), task.id);
  assert.equal(developmentTaskIdFromPrompt(developmentTaskPrompt(task, true)), task.id);
  assert.equal(developmentTaskIdFromPrompt(`Explain dev-notes/${task.id}/task.json`), null);
});

test("development steps keep stable IDs and completion separate from acceptance", (t) => {
  const cwd = project(t);
  let task = store.create(cwd, { ...input, steps: ["实现恢复", "验证消息"] });
  assert.deepEqual(task.steps.map((item) => item.status), ["pending", "pending"]);
  task = store.update(cwd, task.id, task.version, { steps: task.steps.map((item, i) => ({ ...item, status: i ? "pending" : "completed" })), checklist: task.checklist.map((item) => ({ ...item, done: true })) });
  assert.throws(() => store.update(cwd, task.id, task.version, { status: "completed" }), /所有开发步骤/);
  task = store.update(cwd, task.id, task.version, { steps: task.steps.map((item) => ({ ...item, status: "completed" })), status: "completed" });
  task = store.update(cwd, task.id, task.version, { steps: task.steps.map((item, i) => i ? item : { ...item, text: "新的恢复方案" }) });
  assert.equal(task.status, "review");
  assert.equal(task.steps[0].status, "pending");
  assert.equal(task.steps[1].status, "completed");
  assert.throws(() => store.update(cwd, task.id, task.version, { steps: [task.steps[0], task.steps[0]] }), /Duplicate/);
  assert.throws(() => store.create(cwd, { ...input, steps: [null] }), { status: 400 });
  const legacy = create(cwd);
  const file = join(cwd, "dev-notes", legacy.id, "task.json");
  const data = JSON.parse(readFileSync(file, "utf8")); delete data.steps;
  writeFileSync(file, JSON.stringify(data));
  assert.deepEqual(store.list(cwd).tasks.find((item) => item.id === legacy.id).steps, []);
});

test("inline selection uses actual engine/session links and labels unlinked work separately", async (t) => {
  const { developmentTasksForChat } = await createJiti(import.meta.url).import("./development-tasks.ts");
  const cwd = project(t);
  const own = store.create(cwd, { ...input, sessions: [{ engine: "pi", id: "chat-a" }] });
  const other = store.create(cwd, { ...input, sessions: [{ engine: "codex", id: "chat-a" }] });
  const unlinked = create(cwd);
  const tasks = [own, other, unlinked, { ...unlinked, id: "old-done", status: "completed" }];
  assert.deepEqual(developmentTasksForChat(tasks, "pi", "chat-a").map((item) => item.id), [own.id, unlinked.id]);
  assert.deepEqual(developmentTasksForChat(tasks, "claude", null, other.id).map((item) => item.id), [other.id, unlinked.id]);
});
