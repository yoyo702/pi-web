import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, realpathSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

// Phase 3 "改需求" through the web PATCH route: revise, confirm a revision, abandon it.
const dir = mkdtempSync(join(tmpdir(), "pi-web-dev-tasks-revision-api-"));
process.env.PI_WEB_ALLOWED_ROOTS_FILE = join(dir, "allowed.json");
process.env.PI_CODING_AGENT_DIR = join(dir, "pi");
process.env.CODEX_HOME = join(dir, "codex");
mkdirSync(process.env.PI_CODING_AGENT_DIR);
mkdirSync(process.env.CODEX_HOME);
process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
const require = createRequire(import.meta.url);
const core = require("../server/dev-tasks/index.cjs");
const notifications = require("../server/notifications.cjs");
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { PATCH } = await jiti.import("../app/api/development-tasks/route.ts");
const { allowFileRoot } = await jiti.import("./file-access.ts");
const { getRpcSession } = await jiti.import("./rpc-manager.ts");

const session = { engine: "pi", id: "revision-main" };
const req = (body, headers = {}) => new Request("http://localhost/api/development-tasks", { method: "PATCH", headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const patch = (body, headers) => PATCH(req(body, headers));
const json = async (res) => ({ status: res.status, body: await res.json() });
const SHA = "a".repeat(40);
const at = (minute) => new Date(Date.UTC(2026, 11, 4, 10, minute)).toISOString();
const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).trim();
function gitProject(name) {
  const path = join(dir, name); mkdirSync(path, { recursive: true });
  const root = realpathSync(path); allowFileRoot(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "T"); git(root, "config", "user.email", "t@example.com");
  writeFileSync(join(root, "a.txt"), "one\n");
  writeFileSync(join(root, ".gitignore"), "dev-tasks/\n");
  git(root, "add", "-A"); git(root, "commit", "-qm", "init");
  return root;
}
const spec = (id, overrides = {}) => ({
  id, title: `Spec ${id}`, position: "part", goal: `goal ${id}`, scope: "scope", acceptance: ["works"], steps: ["do"],
  files: [{ path: `lib/${id}.ts`, action: "create" }, { path: `lib/${id}.test.mjs`, action: "test" }],
  interfaces: { consumes: [], produces: [`${id}()`] }, constraints: ["none"], reviewFocus: ["edges"], door: "two-way", doorReason: "why", dependsOn: [],
  testCases: [{ id: "t1", acceptance: 0, given: "a", when: "b", then: "c", kind: "unit", file: `lib/${id}.test.mjs` }],
  ...overrides,
});
const CHECKS = { baseline: ["true"], test: "node --test {files}", postMerge: ["true"] };
function reviewed(root, draft, specs) {
  draft = core.setDraftState(root, draft.id, draft.version, "planning");
  draft = core.setDraftState(root, draft.id, draft.version, "reviewing");
  writeFileSync(join(root, "dev-tasks", "drafts", draft.id, "plan.json"), JSON.stringify({ schemaVersion: 1, size: "full", specs, conflicts: [], docs: [], checks: CHECKS }));
  draft = core.recordReview(root, draft.id, draft.version, { round: 1, verdicts: [], issues: [] });
  return core.planReady(root, draft.id, draft.version).draft;
}
async function pipelineTask(name) {
  const root = gitProject(name);
  const draft = reviewed(root, core.startDraft(root, { title: "Revision Api", mainSession: session }), [spec("alpha"), spec("beta")]);
  const res = await patch({ cwd: root, action: "confirm", draftId: draft.id, version: draft.version, doors: {}, approvedTestCases: {}, rulings: {} });
  assert.equal(res.status, 200, await res.clone().text());
  return { root, task: (await res.json()).task };
}
function rewrite(root, task, change) {
  const file = join(root, "dev-tasks", task.id, "task.json");
  const data = JSON.parse(readFileSync(file, "utf8"));
  change(data);
  writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
  return core.show(root, task.id);
}
function fakeWakes(t) {
  const calls = { enqueue: [], retry: [], userAction: [] };
  const previous = globalThis.__piDevTaskWakes;
  globalThis.__piDevTaskWakes = { start() {}, stop() {}, enqueue(input) { calls.enqueue.push(input); }, retryWakes(taskId) { calls.retry.push(taskId); }, userAction(sessionId, kind) { calls.userAction.push([sessionId, kind]); }, deliver: async () => {}, idle: async () => {} };
  t.after(() => { globalThis.__piDevTaskWakes = previous; });
  return calls;
}
const JOB_LIVE = "33333333-3333-4333-8333-333333333333";
function liveWrapper(t, known) {
  getRpcSession(session.id);
  const cancelled = [];
  const jobs = new Map(known.map((id) => [id, { id, name: "implementer", status: "running" }]));
  globalThis.__piSessions.set(session.id, {
    isAlive: () => true,
    subagents: { get: (id) => jobs.get(id), list: () => [...jobs.values()], async cancel(id) { cancelled.push(id); jobs.get(id).status = "cancelled"; return jobs.get(id); } },
  });
  t.after(() => globalThis.__piSessions.delete(session.id));
  return cancelled;
}

test("revise is same-origin only and opens a revision draft that pauses the task", async (t) => {
  const wakes = fakeWakes(t);
  const { root, task } = await pipelineTask("revise");
  wakes.enqueue.length = 0;
  const foreign = await patch({ cwd: root, action: "revise", id: task.id, version: task.version }, { origin: "https://other.example" });
  assert.equal(foreign.status, 403);
  assert.equal(core.show(root, task.id).version, task.version, "nothing changed");
  const res = await json(await patch({ cwd: root, action: "revise", id: task.id, version: task.version }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.draft.revisionOf, task.id);
  assert.equal(res.body.task.paused.reason, "revision");
  assert.equal(res.body.task.paused.draftId, res.body.draft.id);
  assert.deepEqual(wakes.enqueue, [], "starting a revision wakes nothing");
  const again = await json(await patch({ cwd: root, action: "revise", id: task.id, version: res.body.task.version }));
  assert.equal(again.status, 409);
  // Resume is refused while the revision is open.
  const resume = await json(await patch({ cwd: root, action: "resume", id: task.id, version: res.body.task.version }));
  assert.equal(resume.status, 409);
});

test("confirming a revision through confirm updates the task, stops changed specs' live jobs, wakes and notifies", async (t) => {
  const wakes = fakeWakes(t);
  const { root, task: confirmed } = await pipelineTask("revise-confirm");
  // beta implementing with a live job; alpha merged.
  const task = rewrite(root, confirmed, (data) => {
    data.status = "in_progress";
    data.specs[0] = { ...data.specs[0], status: "merged", steps: data.specs[0].steps.map((s) => ({ ...s, status: "completed" })), checklist: data.specs[0].checklist.map((c) => ({ ...c, done: true })),
      merge: { commitSha: SHA, hiddenRef: `refs/dev-tasks/${confirmed.id}/alpha`, mergedAt: at(1) } };
    data.specs[1] = { ...data.specs[1], status: "implementing", worktree: { path: `/tmp/wt-beta`, branch: "dev-tasks/x/beta", baseSha: SHA },
      testGate: { redSha: SHA, redExit: 1, redLog: "specs/beta/checks/001-test.log", redAt: at(2), reviewPassed: true },
      jobs: [{ role: "implementer", phase: "implement", jobId: JOB_LIVE, status: "running", startedAt: at(3) }] };
  });
  const started = await json(await patch({ cwd: root, action: "revise", id: task.id, version: task.version }));
  const draft = reviewed(root, core.loadDraft(root, started.body.draft.id), [spec("beta", { goal: "new goal" }), spec("gamma")]);
  const cancelled = liveWrapper(t, [JOB_LIVE]);
  wakes.enqueue.length = 0;
  const foreign = await patch({ cwd: root, action: "confirm", draftId: draft.id, version: draft.version, doors: {}, approvedTestCases: {}, rulings: {} }, { origin: "https://other.example" });
  assert.equal(foreign.status, 403);
  const res = await json(await patch({ cwd: root, action: "confirm", draftId: draft.id, version: draft.version, doors: {}, approvedTestCases: {}, rulings: {} }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.task.id, task.id, "the existing task is updated");
  assert.deepEqual(cancelled, [JOB_LIVE]);
  assert.deepEqual(res.body.jobs, { cancelled: [JOB_LIVE], left: [] });
  assert.deepEqual(res.body.revision.changed, ["beta"]);
  assert.deepEqual(res.body.revision.added, ["gamma"]);
  assert.deepEqual(res.body.revision.droppedMerged, ["alpha"]);
  const beta = res.body.task.specs.find((item) => item.id === "beta");
  assert.equal(beta.status, "pending");
  assert.equal(beta.jobs[0].status, "cancelled");
  assert.equal(res.body.task.paused, null);
  assert.equal(core.list(root).tasks.length, 1, "no new task");
  assert.equal(wakes.enqueue.length, 1);
  assert.deepEqual([wakes.enqueue[0].taskId, wakes.enqueue[0].sessionId, wakes.enqueue[0].userAction], [task.id, session.id, true]);
  assert.match(wakes.enqueue[0].reason, /需求修订/);
  assert.deepEqual(wakes.retry, [task.id]);
  // The merged spec the revision dropped asks the user whether to revert it.
  const notices = notifications.list().filter((entry) => entry.targetId === session.id && entry.source === "dev-task");
  assert.ok(notices.some((entry) => entry.event === "approval" && /alpha/.test(entry.detail) && /revert/.test(entry.detail)), JSON.stringify(notices));
});

test("a revision confirmation without a live main chat records running jobs interrupted and starts no runtime", async (t) => {
  fakeWakes(t);
  const { root, task: confirmed } = await pipelineTask("revise-released");
  const task = rewrite(root, confirmed, (data) => {
    data.specs[1] = { ...data.specs[1], status: "implementing", worktree: { path: `/tmp/wt-beta`, branch: "dev-tasks/x/beta", baseSha: SHA },
      testGate: { redSha: SHA, redExit: 1, redLog: "specs/beta/checks/001-test.log", redAt: at(2), reviewPassed: true },
      jobs: [{ role: "implementer", phase: "implement", jobId: JOB_LIVE, status: "running", startedAt: at(3) }] };
  });
  const started = await json(await patch({ cwd: root, action: "revise", id: task.id, version: task.version }));
  const draft = reviewed(root, core.loadDraft(root, started.body.draft.id), [spec("alpha"), spec("beta", { scope: "narrower" })]);
  const res = await json(await patch({ cwd: root, action: "confirm", draftId: draft.id, version: draft.version, doors: {}, approvedTestCases: {}, rulings: {} }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.jobs, { cancelled: [], left: [JOB_LIVE] });
  assert.equal(res.body.task.specs[1].jobs[0].status, "interrupted");
  assert.equal(getRpcSession(session.id), undefined, "no runtime was started");
});

test("a refused revision confirmation stops no job", async (t) => {
  fakeWakes(t);
  const { root, task: confirmed } = await pipelineTask("revise-refused");
  const task = rewrite(root, confirmed, (data) => {
    data.specs[1] = { ...data.specs[1], status: "implementing", worktree: { path: `/tmp/wt-beta`, branch: "dev-tasks/x/beta", baseSha: SHA },
      testGate: { redSha: SHA, redExit: 1, redLog: "specs/beta/checks/001-test.log", redAt: at(2), reviewPassed: true },
      jobs: [{ role: "implementer", phase: "implement", jobId: JOB_LIVE, status: "running", startedAt: at(3) }] };
  });
  const started = await json(await patch({ cwd: root, action: "revise", id: task.id, version: task.version }));
  const draft = reviewed(root, core.loadDraft(root, started.body.draft.id), [spec("alpha"), spec("beta", { door: "one-way" })]);
  const cancelled = liveWrapper(t, [JOB_LIVE]);
  // beta became one-way: its test cases need approval first.
  const res = await json(await patch({ cwd: root, action: "confirm", draftId: draft.id, version: draft.version, doors: {}, approvedTestCases: {}, rulings: {} }));
  assert.equal(res.status, 400);
  assert.deepEqual(cancelled, []);
  assert.equal(core.show(root, task.id).paused.reason, "revision");
});

test("abandoning a revision draft clears the pause and wakes the task through the card-action path", async (t) => {
  const wakes = fakeWakes(t);
  const { root, task } = await pipelineTask("revise-abandon");
  const started = await json(await patch({ cwd: root, action: "revise", id: task.id, version: task.version }));
  wakes.enqueue.length = 0;
  const res = await json(await patch({ cwd: root, action: "abandon", draftId: started.body.draft.id, version: started.body.draft.version }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const after = core.show(root, task.id);
  assert.equal(after.paused, null);
  assert.equal(existsSync(join(root, "dev-tasks", "drafts", started.body.draft.id)), false);
  assert.equal(wakes.enqueue.length, 1);
  assert.equal(wakes.enqueue[0].userAction, true);
  assert.deepEqual(wakes.retry, [task.id]);
});

test("a task the user paused before revising stays paused after abandon or confirm and is not woken", async (t) => {
  const wakes = fakeWakes(t);
  const { root, task } = await pipelineTask("revise-prior-pause");
  const paused = await json(await patch({ cwd: root, action: "pause", id: task.id, version: task.version }));
  let started = await json(await patch({ cwd: root, action: "revise", id: task.id, version: paused.body.task.version }));
  assert.equal(started.body.task.paused.prior.reason, "user");
  wakes.enqueue.length = 0; wakes.retry.length = 0;
  const abandoned = await json(await patch({ cwd: root, action: "abandon", draftId: started.body.draft.id, version: started.body.draft.version }));
  assert.equal(abandoned.status, 200);
  assert.equal(core.show(root, task.id).paused.reason, "user");
  started = await json(await patch({ cwd: root, action: "revise", id: task.id, version: core.show(root, task.id).version }));
  const draft = reviewed(root, core.loadDraft(root, started.body.draft.id), [spec("alpha"), spec("beta")]);
  const res = await json(await patch({ cwd: root, action: "confirm", draftId: draft.id, version: draft.version, doors: {}, approvedTestCases: {}, rulings: {} }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.task.paused.reason, "user");
  assert.deepEqual(wakes.enqueue, []);
  assert.deepEqual(wakes.retry, []);
});
