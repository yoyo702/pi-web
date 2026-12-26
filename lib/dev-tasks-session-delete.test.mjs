import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createJiti } from "jiti";

// Design decision 23: the main chat of an open development task cannot be deleted (archiving stays
// allowed). Ordinary chats pay only a cheap existence check.
const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-dev-tasks-session-delete-")));
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
mkdirSync(process.env.PI_CODING_AGENT_DIR);
process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
const require = createRequire(import.meta.url);
const core = require("../server/dev-tasks/index.cjs");
const root = require("../server/dev-tasks/root.cjs");
const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const { DELETE, PATCH } = await jiti.import("../app/api/sessions/[id]/route.ts");
const { cacheSessionPath } = await jiti.import("./session-reader.ts");

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
function gitProject(name) {
  const path = join(dir, name);
  mkdirSync(path);
  git(path, "init", "-q", "-b", "main"); git(path, "config", "user.email", "d@e.f"); git(path, "config", "user.name", "D");
  writeFileSync(join(path, "a.txt"), "a\n"); git(path, "add", "-A"); git(path, "commit", "-qm", "init");
  return path;
}
function spec(id) {
  return { id, title: `Spec ${id}`, position: "part", goal: "goal", scope: "scope", acceptance: ["works"], steps: ["do"],
    files: [{ path: `lib/${id}.ts`, action: "create" }], interfaces: { consumes: [], produces: [] }, constraints: [], reviewFocus: [], door: "two-way", doorReason: "why", dependsOn: [],
    testCases: [{ id: "t1", acceptance: 0, given: "a", when: "b", then: "c", kind: "unit", file: `lib/${id}.test.mjs` }] };
}
/** A confirmed task whose main chat is `sessionId`. */
function task(cwd, sessionId, title = "主聊天任务") {
  let draft = core.startDraft(cwd, { title, mainSession: { engine: "pi", id: sessionId } });
  draft = core.setDraftState(cwd, draft.id, draft.version, "planning");
  draft = core.setDraftState(cwd, draft.id, draft.version, "reviewing");
  writeFileSync(join(cwd, "dev-tasks", "drafts", draft.id, "plan.json"), JSON.stringify({ schemaVersion: 1, size: "small", specs: [spec("only")], conflicts: [], docs: [], checks: { baseline: ["true"], test: "true", postMerge: [] } }));
  draft = core.recordReview(cwd, draft.id, draft.version, { round: 1, verdicts: [], issues: [] });
  draft = core.planReady(cwd, draft.id, draft.version).draft;
  return core.confirmDraft(cwd, draft.id, draft.version, { doors: {}, approvedTestCases: {}, rulings: {}, targetBranch: "main", targetPath: cwd });
}
let sessions = 0;
/** A Pi session file (anywhere) whose header names `cwd`, registered under `id`. */
function session(id, cwd) {
  const file = join(dir, `session-${++sessions}.jsonl`);
  writeFileSync(file, JSON.stringify({ type: "session", id, version: 3, cwd, timestamp: "2026-12-05T00:00:00Z" }) + "\n");
  cacheSessionPath(id, file);
  return file;
}
const params = (id) => ({ params: Promise.resolve({ id }) });
const remove = (id) => DELETE(new Request(`http://localhost/api/sessions/${id}`, { method: "DELETE" }), params(id));

test("the main chat of an open task cannot be deleted (409), only archived; it can once the task is cancelled", async () => {
  const project = gitProject("open");
  let record = task(project, "main-chat-open");
  const file = session("main-chat-open", project);
  const before = globalThis.__piSessions?.size ?? 0;
  const res = await remove("main-chat-open");
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, "This is the main chat for “主聊天任务”. Cancel or complete the task before deleting this chat.");
  assert.ok(existsSync(file), "the session file stays");
  assert.equal(globalThis.__piSessions?.size ?? 0, before, "no runtime started");
  // Archiving is not blocked.
  const archived = await PATCH(new Request("http://localhost/api/sessions/main-chat-open", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ archived: true }) }), params("main-chat-open"));
  assert.equal(archived.status, 200, await archived.clone().text());
  // A worktree of the project resolves to the same records.
  const worktree = join(dir, "open-worktree");
  git(project, "worktree", "add", "-q", "-b", "side", worktree);
  session("main-chat-wt", worktree);
  task(project, "main-chat-wt", "工作区任务");
  assert.equal((await remove("main-chat-wt")).status, 409);
  // Cancelled: deletable.
  record = core.cancelTask(project, record.id, core.show(project, record.id).version);
  assert.equal(record.status, "cancelled");
  assert.equal((await remove("main-chat-open")).status, 200);
  assert.equal(existsSync(file), false);
});

test("completed tasks and other chats of the project are not protected", async () => {
  const project = gitProject("done");
  const record = task(project, "main-chat-done");
  const taskFile = join(project, "dev-tasks", record.id, "task.json");
  const raw = JSON.parse(readFileSync(taskFile, "utf8"));
  writeFileSync(taskFile, JSON.stringify({ ...raw, status: "completed", stage: "done" }));
  assert.equal(core.show(project, record.id).status, "completed");
  session("main-chat-done", project);
  assert.equal((await remove("main-chat-done")).status, 200);
  task(project, "someone-else");
  session("other-chat", project);
  assert.equal((await remove("other-chat")).status, 200);
});

test("ordinary chats without dev-tasks records are deleted as before, without resolving the repository", async () => {
  const plain = join(dir, "plain");
  mkdirSync(plain);
  const repo = gitProject("plain-repo");
  const nested = join(repo, "sub");
  mkdirSync(nested);
  for (const [id, cwd] of [["plain-chat", plain], ["repo-chat", repo], ["nested-chat", nested], ["gone-chat", join(dir, "missing")]]) {
    const file = session(id, cwd);
    const calls = root.gitCallCount();
    const res = await remove(id);
    assert.equal(res.status, 200, `${id}: ${await res.clone().text()}`);
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(root.gitCallCount(), calls, `${id}: no git process`);
    assert.equal(existsSync(file), false);
  }
  // A linked worktree whose main repository has no records: the .git file is read with fs, no git spawned.
  const linked = join(dir, "plain-repo-wt");
  git(repo, "worktree", "add", "-q", "-b", "wt-branch", linked);
  const linkedFile = session("linked-chat", linked);
  const before = root.gitCallCount();
  assert.equal((await remove("linked-chat")).status, 200);
  assert.equal(root.gitCallCount(), before, "linked worktree: no git process");
  assert.equal(existsSync(linkedFile), false);
  // The same worktree through a symlinked repository path (the common dir is compared by realpath): still no git.
  try {
    const alias = join(dir, "repo-alias");
    symlinkSync(repo, alias);
    const viaLink = join(dir, "plain-repo-wt2");
    mkdirSync(viaLink);
    writeFileSync(join(viaLink, ".git"), `gitdir: ${join(alias, ".git", "worktrees", "wt-branch")}\n`);
    session("link-chat", viaLink);
    const beforeLink = root.gitCallCount();
    assert.equal((await remove("link-chat")).status, 200);
    assert.equal(root.gitCallCount(), beforeLink, "symlinked gitdir: no git process");
  } catch (error) { if (error.code !== "EPERM" && error.code !== "ENOSYS") throw error; }
  // Positive control: a folder that does hold dev-tasks records is resolved (one git lookup).
  const holder = join(dir, "holder");
  mkdirSync(join(holder, "dev-tasks"), { recursive: true });
  session("holder-chat", holder);
  const calls = root.gitCallCount();
  assert.equal((await remove("holder-chat")).status, 200);
  assert.ok(root.gitCallCount() > calls, "the check runs in the same module instance");
});
