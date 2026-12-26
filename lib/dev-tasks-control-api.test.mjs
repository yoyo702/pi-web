import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, realpathSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

// Phase 3 task controls through the web PATCH route: pause/resume, budget, auto-advance, cancel, revert.
const dir = mkdtempSync(join(tmpdir(), "pi-web-dev-tasks-control-api-"));
process.env.PI_WEB_ALLOWED_ROOTS_FILE = join(dir, "allowed.json");
process.env.PI_CODING_AGENT_DIR = join(dir, "pi");
process.env.CODEX_HOME = join(dir, "codex");
mkdirSync(process.env.PI_CODING_AGENT_DIR);
mkdirSync(process.env.CODEX_HOME);
process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
const require = createRequire(import.meta.url);
const core = require("../server/dev-tasks/index.cjs");
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { PATCH } = await jiti.import("../app/api/development-tasks/route.ts");
const { allowFileRoot } = await jiti.import("./file-access.ts");
const { getRpcSession } = await jiti.import("./rpc-manager.ts");

const session = { engine: "pi", id: "control-main" };
const req = (body, headers = {}) => new Request("http://localhost/api/development-tasks", { method: "PATCH", headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const patch = (body, headers) => PATCH(req(body, headers));
const SHA = "a".repeat(40);
const at = (minute) => new Date(Date.UTC(2026, 11, 4, 10, minute)).toISOString();
const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).trim();
function gitProject(name) {
  const path = join(dir, name); mkdirSync(path, { recursive: true });
  const root = realpathSync(path); allowFileRoot(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "T"); git(root, "config", "user.email", "t@example.com");
  writeFileSync(join(root, "a.txt"), "one\n");
  // Task records must not make the target dirty.
  writeFileSync(join(root, ".gitignore"), "dev-tasks/\n");
  git(root, "add", "-A"); git(root, "commit", "-qm", "init");
  return root;
}
const spec = (id, door = "two-way") => ({
  id, title: `Spec ${id}`, position: "part", goal: "goal", scope: "scope", acceptance: ["works"], steps: ["do"],
  files: [{ path: `lib/${id}.ts`, action: "create" }, { path: `lib/${id}.test.mjs`, action: "test" }],
  interfaces: { consumes: [], produces: [`${id}()`] }, constraints: ["none"], reviewFocus: ["edges"], door, doorReason: "why", dependsOn: [],
  testCases: [{ id: "t1", acceptance: 0, given: "a", when: "b", then: "c", kind: "unit", file: `lib/${id}.test.mjs` }],
});
const CHECKS = { baseline: ["true"], test: "node --test {files}", postMerge: ["true"] };
async function pipelineTask(name) {
  const root = gitProject(name);
  let draft = core.startDraft(root, { title: "Control Api", mainSession: session });
  draft = core.setDraftState(root, draft.id, draft.version, "planning");
  draft = core.setDraftState(root, draft.id, draft.version, "reviewing");
  writeFileSync(join(root, "dev-tasks", "drafts", draft.id, "plan.json"), JSON.stringify({ schemaVersion: 1, size: "full", specs: [spec("alpha"), spec("beta")], conflicts: [], docs: [], checks: CHECKS }));
  draft = core.recordReview(root, draft.id, draft.version, { round: 1, verdicts: [], issues: [] });
  draft = core.planReady(root, draft.id, draft.version).draft;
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
// A fake wake dispatcher (the module's process-wide seam) records what the route asks of it.
function fakeWakes(t) {
  const calls = { enqueue: [], retry: [], userAction: [] };
  const previous = globalThis.__piDevTaskWakes;
  globalThis.__piDevTaskWakes = { start() {}, stop() {}, enqueue(input) { calls.enqueue.push(input); }, retryWakes(taskId) { calls.retry.push(taskId); }, userAction(sessionId, kind) { calls.userAction.push([sessionId, kind]); }, deliver: async () => {}, idle: async () => {} };
  t.after(() => { globalThis.__piDevTaskWakes = previous; });
  return calls;
}
const json = async (res) => ({ status: res.status, body: await res.json() });

test("task controls are same-origin JSON only", async () => {
  const { root, task } = await pipelineTask("origin");
  for (const body of [{ action: "pause" }, { action: "cancel" }, { action: "revert", confirm: true }, { action: "budget", budget: { maxCalls: 1, maxCost: null } }, { action: "auto-advance", value: false }]) {
    const res = await patch({ cwd: root, id: task.id, version: task.version, ...body }, { origin: "https://other.example" });
    assert.equal(res.status, 403, body.action);
  }
  assert.equal(core.show(root, task.id).version, task.version, "nothing changed");
});

test("pause blocks new pipeline work; resume lifts it and wakes the main chat", async (t) => {
  const wakes = fakeWakes(t);
  const { root, task } = await pipelineTask("pause");
  wakes.enqueue.length = 0; // confirmation's own wake
  const paused = await json(await patch({ cwd: root, action: "pause", id: task.id, version: task.version }));
  assert.equal(paused.status, 200);
  assert.equal(paused.body.task.paused.reason, "user");
  assert.equal(paused.body.task.decisions.at(-1).kind, "pause");
  assert.deepEqual(wakes.enqueue, [], "pausing wakes nothing");
  const blocked = (() => { try { core.transition(root, task.id, paused.body.task.version, "alpha", "prepare_started"); } catch (error) { return error; } })();
  assert.equal(blocked?.status, 409);
  assert.match(blocked.message, /任务已暂停/);
  // A stale version is a 409 with the core's message.
  const stale = await json(await patch({ cwd: root, action: "resume", id: task.id, version: task.version }));
  assert.equal(stale.status, 409);
  assert.match(stale.body.error, /其他会话修改/);
  const resumed = await json(await patch({ cwd: root, action: "resume", id: task.id, version: paused.body.task.version }));
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.task.paused, null);
  assert.equal(wakes.enqueue.length, 1);
  assert.deepEqual([wakes.enqueue[0].taskId, wakes.enqueue[0].sessionId, wakes.enqueue[0].userAction], [task.id, session.id, true]);
  assert.deepEqual(wakes.retry, [task.id]);
  core.transition(root, task.id, resumed.body.task.version, "alpha", "prepare_started");
});

test("budget: raising it lifts a budget pause and wakes; changing it otherwise does not", async (t) => {
  const wakes = fakeWakes(t);
  let { root, task } = await pipelineTask("budget");
  task = core.addUsage(root, task.id, { calls: 3, role: "main" });
  wakes.enqueue.length = 0;
  const bad = await patch({ cwd: root, action: "budget", id: task.id, version: task.version, budget: { maxCalls: -1, maxCost: null } });
  assert.equal(bad.status, 400);
  const lowered = await json(await patch({ cwd: root, action: "budget", id: task.id, version: task.version, budget: { maxCalls: 2, maxCost: null } }));
  assert.equal(lowered.status, 200);
  assert.equal(lowered.body.task.paused.reason, "budget");
  assert.deepEqual([wakes.enqueue.length, wakes.retry.length], [0, 0]);
  // Resume refuses while over budget, with the core's Chinese reason.
  const refused = await json(await patch({ cwd: root, action: "resume", id: task.id, version: lowered.body.task.version }));
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /加预算/);
  const raised = await json(await patch({ cwd: root, action: "budget", id: task.id, version: lowered.body.task.version, budget: { maxCalls: 10, maxCost: 1.5 } }));
  assert.equal(raised.status, 200);
  assert.equal(raised.body.task.paused, null);
  assert.deepEqual(raised.body.task.budget, { maxCalls: 10, maxCost: 1.5 });
  assert.equal(wakes.enqueue.length, 1);
  assert.equal(wakes.enqueue[0].userAction, true);
  assert.deepEqual(wakes.retry, [task.id]);
  const again = await json(await patch({ cwd: root, action: "budget", id: task.id, version: raised.body.task.version, budget: { maxCalls: 20, maxCost: null } }));
  assert.equal(again.status, 200);
  assert.deepEqual([wakes.enqueue.length, wakes.retry.length], [1, 1], "no pause lifted, no wake");
});

test("auto-advance: turning it on retries kept wakes; off does not", async (t) => {
  const wakes = fakeWakes(t);
  const { root, task } = await pipelineTask("advance");
  assert.equal((await patch({ cwd: root, action: "auto-advance", id: task.id, version: task.version, value: "yes" })).status, 400);
  const off = await json(await patch({ cwd: root, action: "auto-advance", id: task.id, version: task.version, value: false }));
  assert.equal(off.status, 200);
  assert.equal(off.body.task.autoAdvance, false);
  assert.deepEqual(wakes.retry, []);
  const on = await json(await patch({ cwd: root, action: "auto-advance", id: task.id, version: off.body.task.version, value: true }));
  assert.equal(on.body.task.autoAdvance, true);
  assert.deepEqual(wakes.retry, [task.id]);
  assert.deepEqual(on.body.task.decisions.slice(-2).map((item) => item.kind), ["advance", "advance"]);
});

test("I2: turning auto-advance on releases a Stop hold on the main chat even with no kept wakes", async (t) => {
  const wakes = fakeWakes(t);
  const { root, task } = await pipelineTask("advance-hold");
  const off = await json(await patch({ cwd: root, action: "auto-advance", id: task.id, version: task.version, value: false }));
  assert.deepEqual(wakes.userAction, [], "turning it off releases nothing");
  await patch({ cwd: root, action: "auto-advance", id: task.id, version: off.body.task.version, value: true });
  assert.deepEqual(wakes.userAction, [[session.id, "prompt"]]);
});

const JOB_LIVE = "11111111-1111-4111-8111-111111111111", JOB_GONE = "22222222-2222-4222-8222-222222222222";
const runningSpec = (spec, jobId, status = "implementing") => ({
  ...spec, status, worktree: { path: `/tmp/wt-${spec.id}`, branch: `dev-tasks/x/${spec.id}`, baseSha: SHA },
  testGate: { redSha: SHA, redExit: 1, redLog: `specs/${spec.id}/checks/001-test.log`, redAt: at(0), reviewPassed: true },
  jobs: [{ role: "implementer", phase: "implement", jobId, status: "running", startedAt: at(1) }],
});
// A fake live main-chat wrapper whose sub-agent runtime knows `known` jobs (all running). `onCancel`
// runs when a job is stopped, before the stop returns (the real runtime records job_ended there).
function liveWrapper(t, known, onCancel = () => {}) {
  getRpcSession(session.id);
  const cancelled = [];
  const jobs = new Map(known.map((id) => [id, { id, name: "implementer", status: "running" }]));
  globalThis.__piSessions.set(session.id, {
    isAlive: () => true,
    subagents: {
      get: (id) => jobs.get(id),
      list: () => [...jobs.values()],
      async cancel(id) { cancelled.push(id); jobs.get(id).status = "cancelled"; onCancel(id); return jobs.get(id); },
    },
  });
  t.after(() => globalThis.__piSessions.delete(session.id));
  return cancelled;
}

test("cancel records the task cancelled, then stops its running jobs through the live main chat only", async (t) => {
  const wakes = fakeWakes(t);
  const { root, task: confirmed } = await pipelineTask("cancel");
  const task = rewrite(root, confirmed, (data) => { data.specs[0] = runningSpec(data.specs[0], JOB_LIVE); data.specs[1] = runningSpec(data.specs[1], JOB_GONE); });
  const cancelled = liveWrapper(t, [JOB_LIVE]);
  wakes.enqueue.length = 0;
  const res = await json(await patch({ cwd: root, action: "cancel", id: task.id, version: task.version, reason: "不需要了" }));
  assert.equal(res.status, 200);
  assert.equal(res.body.task.status, "cancelled");
  assert.deepEqual(cancelled, [JOB_LIVE]);
  assert.deepEqual(res.body.jobs, { cancelled: [JOB_LIVE], left: [JOB_GONE] });
  assert.equal(res.body.task.decisions.at(-1).detail, "不需要了");
  assert.deepEqual(wakes.enqueue, []);
  // Cancelled tasks are read-only.
  const again = await json(await patch({ cwd: root, action: "pause", id: task.id, version: res.body.task.version }));
  assert.equal(again.status, 409);
  assert.match(again.body.error, /已取消/);
});

test("cancel without a live main chat starts no runtime and leaves the jobs to the interruption check", async (t) => {
  fakeWakes(t);
  const { root, task: confirmed } = await pipelineTask("cancel-released");
  const task = rewrite(root, confirmed, (data) => { data.specs[0] = runningSpec(data.specs[0], JOB_LIVE); });
  const res = await json(await patch({ cwd: root, action: "cancel", id: task.id, version: task.version }));
  assert.equal(res.status, 200);
  assert.equal(res.body.task.status, "cancelled");
  assert.deepEqual(res.body.jobs, { cancelled: [], left: [JOB_LIVE] });
  assert.equal(getRpcSession(session.id), undefined, "no runtime was started");
});

test("cancel reports jobs as left when the live runtime throws, after recording the cancellation", async (t) => {
  fakeWakes(t);
  const { root, task: confirmed } = await pipelineTask("cancel-throws");
  const task = rewrite(root, confirmed, (data) => { data.specs[0] = runningSpec(data.specs[0], JOB_LIVE); });
  getRpcSession(session.id);
  globalThis.__piSessions.set(session.id, { isAlive: () => true, get subagents() { throw new Error("runtime gone"); } });
  t.after(() => globalThis.__piSessions.delete(session.id));
  const res = await json(await patch({ cwd: root, action: "cancel", id: task.id, version: task.version }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.task.status, "cancelled");
  assert.deepEqual(res.body.jobs, { cancelled: [], left: [JOB_LIVE] });
});

test("cancel during a merge is refused and stops no job", async (t) => {
  fakeWakes(t);
  const { root, task: confirmed } = await pipelineTask("cancel-merging");
  const task = rewrite(root, confirmed, (data) => { data.specs[0] = runningSpec(data.specs[0], JOB_LIVE); data.specs[1] = { ...runningSpec(data.specs[1], JOB_GONE), status: "merging", jobs: [] }; });
  const cancelled = liveWrapper(t, [JOB_LIVE]);
  const res = await json(await patch({ cwd: root, action: "cancel", id: task.id, version: task.version }));
  assert.equal(res.status, 409);
  assert.match(res.body.error, /正在准备或合并/);
  assert.deepEqual(cancelled, []);
  assert.equal(core.show(root, task.id).status, task.status);
});

// ---- Whole-task revert ----
function commit(root, file, text, message) {
  writeFileSync(join(root, file), text);
  git(root, "add", "-A"); git(root, "commit", "-qm", message);
  return git(root, "rev-parse", "HEAD");
}
/** alpha and beta merged as squash commits with their trailers (alpha first). */
async function mergedTask(name, { alphaFile = "b.txt", userEdit } = {}) {
  const { root, task: confirmed } = await pipelineTask(name);
  const base = git(root, "rev-parse", "HEAD");
  const alpha = commit(root, alphaFile, "alpha\n", `feat: alpha\n\nDev-Task: ${confirmed.id}/alpha`);
  const beta = commit(root, "c.txt", "beta\n", `feat: beta\n\nDev-Task: ${confirmed.id}/beta`);
  if (userEdit) commit(root, ...userEdit);
  const merged = (spec, sha, minute) => ({ ...spec, status: "merged", worktree: { path: `/tmp/wt-${spec.id}`, branch: `dev-tasks/x/${spec.id}`, baseSha: base },
    steps: spec.steps.map((item) => ({ ...item, status: "completed" })), checklist: spec.checklist.map((item) => ({ ...item, done: true })),
    merge: { commitSha: sha, hiddenRef: `refs/dev-tasks/${confirmed.id}/${spec.id}`, mergedAt: at(minute) } });
  const task = rewrite(root, confirmed, (data) => { data.specs = [merged(data.specs[0], alpha, 5), merged(data.specs[1], beta, 6)]; data.status = "review"; data.stage = "review"; });
  return { root, task, alpha, beta, base };
}

test("revert needs confirm: true and reverts every merged spec in reverse merge order", async (t) => {
  fakeWakes(t);
  const { root, task, alpha, beta } = await mergedTask("revert");
  const head = git(root, "rev-parse", "HEAD");
  for (const confirm of [undefined, false, "true"]) {
    const res = await json(await patch({ cwd: root, action: "revert", id: task.id, version: task.version, confirm }));
    assert.equal(res.status, 400);
    assert.match(res.body.error, /confirm/);
  }
  assert.equal(git(root, "rev-parse", "HEAD"), head, "nothing reverted without confirmation");
  const res = await json(await patch({ cwd: root, action: "revert", id: task.id, version: task.version, confirm: true }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.task.status, "reverted");
  assert.equal(res.body.stopped, undefined);
  assert.deepEqual(res.body.reverted.map((item) => [item.specId, item.sha]), [["beta", beta], ["alpha", alpha]]);
  assert.deepEqual(git(root, "log", "--format=%s", "-2").split("\n"), ['Revert "feat: alpha"', 'Revert "feat: beta"']);
  assert.equal(existsSync(join(root, "b.txt")) || existsSync(join(root, "c.txt")), false);
  assert.equal(git(root, "status", "--porcelain"), "");
  assert.deepEqual(res.body.task.revert.commits.map((item) => [item.specId, item.revertSha]), res.body.reverted.map((item) => [item.specId, item.revertSha]));
  assert.equal(res.body.task.decisions.at(-1).kind, "revert");
  // Reverted tasks are read-only; a second revert is refused.
  const again = await json(await patch({ cwd: root, action: "revert", id: task.id, version: res.body.task.version, confirm: true }));
  assert.equal(again.status, 409);
});

test("revert also reverts a merged spec that a revision dropped", async (t) => {
  fakeWakes(t);
  const { root, task: merged, alpha, beta } = await mergedTask("revert-dropped");
  // A confirmed revision removed beta after it merged: it is dropped but keeps its merge record.
  const task = rewrite(root, merged, (data) => { data.specs[1].status = "dropped"; data.status = "review"; });
  const res = await json(await patch({ cwd: root, action: "revert", id: task.id, version: task.version, confirm: true }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.reverted.map((item) => [item.specId, item.sha]), [["beta", beta], ["alpha", alpha]]);
  assert.equal(res.body.task.status, "reverted");
  assert.equal(existsSync(join(root, "c.txt")), false, "the dropped spec's change is reverted too");
});

test("revert stops at a conflict with git revert --abort, keeps a clean tree and records a partial revert", async (t) => {
  fakeWakes(t);
  // alpha changed a.txt; the user edited it afterwards, so alpha's revert conflicts. beta (merged later) reverts first.
  const { root, task, alpha, beta } = await mergedTask("revert-conflict", { alphaFile: "a.txt", userEdit: ["a.txt", "user\n", "user: edit a"] });
  const res = await json(await patch({ cwd: root, action: "revert", id: task.id, version: task.version, confirm: true }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.reverted.map((item) => [item.specId, item.sha]), [["beta", beta]]);
  assert.equal(res.body.stopped.specId, "alpha");
  assert.equal(res.body.stopped.sha, alpha);
  assert.deepEqual(res.body.stopped.files, ["a.txt"]);
  assert.equal(res.body.task.revert.partial, true);
  assert.notEqual(res.body.task.status, "reverted");
  assert.equal(git(root, "status", "--porcelain"), "");
  assert.equal(existsSync(join(root, ".git", "REVERT_HEAD")), false);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "user\n");
  // The user resolves it by hand-editing back; a retry reverts only what is left.
  commit(root, "a.txt", "alpha\n", "user: restore alpha's text");
  const retry = await json(await patch({ cwd: root, action: "revert", id: task.id, version: res.body.task.version, confirm: true }));
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.deepEqual(retry.body.reverted.map((item) => item.specId), ["alpha"]);
  assert.equal(retry.body.task.status, "reverted");
});

test("revert refuses a target on another branch or with uncommitted changes (409) and changes nothing", async (t) => {
  fakeWakes(t);
  const { root, task } = await mergedTask("revert-refused");
  const head = git(root, "rev-parse", "HEAD");
  git(root, "checkout", "-qb", "other");
  const wrong = await json(await patch({ cwd: root, action: "revert", id: task.id, version: task.version, confirm: true }));
  assert.equal(wrong.status, 409);
  assert.match(wrong.body.error, /main/);
  git(root, "checkout", "-q", "main");
  writeFileSync(join(root, "a.txt"), "dirty\n");
  const dirty = await json(await patch({ cwd: root, action: "revert", id: task.id, version: task.version, confirm: true }));
  assert.equal(dirty.status, 409);
  assert.match(dirty.body.error, /未提交/);
  assert.equal(git(root, "rev-parse", "HEAD"), head);
  assert.equal(core.show(root, task.id).version, task.version, "nothing recorded");
  const stale = await json(await patch({ cwd: root, action: "revert", id: task.id, version: "stale", confirm: true }));
  assert.equal(stale.status, 409);
});

test("revert counts a spec whose merge landed no commit as having nothing to revert", async (t) => {
  fakeWakes(t);
  const { root, task: merged, base } = await mergedTask("revert-empty");
  // alpha's merge was empty: its commitSha is the HEAD before the merge, which carries no alpha trailer.
  const task = rewrite(root, merged, (data) => { data.specs[0].merge.commitSha = base; data.specs[0].merge.note = "子 Spec 没有需要合并的改动"; });
  const res = await json(await patch({ cwd: root, action: "revert", id: task.id, version: task.version, confirm: true }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.task.status, "reverted");
  assert.deepEqual(res.body.task.revert.commits.find((item) => item.specId === "alpha"), { specId: "alpha", sha: base, empty: true });
  assert.equal(git(root, "log", "--format=%s", "-1"), 'Revert "feat: beta"');
  assert.equal(git(root, "log", "--format=%s", "-2").split("\n")[1], "feat: beta", "the base commit was not reverted");
});

test("revert refuses a merge commit that is not the spec's own (no trailer, not an empty merge) before reverting anything", async (t) => {
  fakeWakes(t);
  const { root, task: merged, base } = await mergedTask("revert-foreign");
  const task = rewrite(root, merged, (data) => { data.specs[0].merge.commitSha = base; });
  const head = git(root, "rev-parse", "HEAD");
  const res = await json(await patch({ cwd: root, action: "revert", id: task.id, version: task.version, confirm: true }));
  assert.equal(res.status, 409);
  assert.match(res.body.error, /alpha.*manually/);
  assert.equal(git(root, "rev-parse", "HEAD"), head, "beta was not reverted either");
  assert.equal(core.show(root, task.id).revert, null);
});

test("cancelTaskJobs bounds each stop and counts only jobs confirmed ended as cancelled", async () => {
  const { cancelTaskJobs } = await jiti.import("./dev-tasks-control.ts");
  const task = { mainSession: { id: "m" }, specs: [{ jobs: [{ jobId: "slow", status: "running" }, { jobId: "broken", status: "running" }, { jobId: "done", status: "completed" }, { jobId: "ended", status: "running" },
    { jobId: "stops", status: "running" }, { jobId: "lags", status: "running" }] }] };
  const statuses = { slow: "running", broken: "running", ended: "completed", stops: "running", lags: "running" };
  const runtime = { get: (id) => statuses[id] ? { status: statuses[id] } : undefined,
    cancel: (id) => id === "slow" ? new Promise(() => {}) : id === "stops" ? Promise.resolve(statuses.stops = "cancelled") : id === "lags" ? Promise.resolve() : Promise.reject(new Error("gone")) };
  const result = await cancelTaskJobs(task, () => ({ isAlive: () => true, subagents: runtime }), 20);
  // slow: still ending after the wait; lags: the stop returned but the runtime still shows it running.
  assert.deepEqual(result, { cancelled: ["stops"], left: ["slow", "broken", "ended", "lags"] });
  statuses.stops = "running";
  assert.deepEqual(await cancelTaskJobs(task, () => ({ isAlive: () => false, subagents: runtime }), 20), { cancelled: [], left: ["slow", "broken", "ended", "stops", "lags"] });
});

test("I1: revert waits for another merge holding the target's merge lock", async (t) => {
  fakeWakes(t);
  const { withLock } = await jiti.import("./dev-tasks-pipeline-tools.ts");
  const { root, task } = await mergedTask("revert-lock");
  const head = git(root, "rev-parse", "HEAD");
  let release;
  const holding = new Promise((resolve) => { release = resolve; });
  let entered;
  const entry = new Promise((resolve) => { entered = resolve; });
  const merge = withLock(`merge:${realpathSync(root)}`, async () => { entered(); await holding; });
  await entry;
  let settled = false;
  const pending = patch({ cwd: root, action: "revert", id: task.id, version: task.version, confirm: true }).then((res) => { settled = true; return res; });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(settled, false, "the revert waits for the lock");
  assert.equal(git(root, "rev-parse", "HEAD"), head, "nothing reverted while the merge holds the lock");
  // A second revert of the same task meanwhile is refused.
  const twice = await json(await patch({ cwd: root, action: "revert", id: task.id, version: task.version, confirm: true }));
  assert.equal(twice.status, 409);
  assert.match(twice.body.error, /Revert in progress/);
  release();
  await merge;
  const res = await json(await pending);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.task.status, "reverted");
});

test("a small task's revert is refused while a running job cannot be stopped (no live main chat), naming it", async (t) => {
  fakeWakes(t);
  const { root, task: merged } = await mergedTask("revert-small-running");
  const task = rewrite(root, merged, (data) => { data.size = "small"; data.specs[1].jobs = [{ role: "implementer", phase: "implement", jobId: JOB_LIVE, status: "running", startedAt: at(7) }]; });
  const head = git(root, "rev-parse", "HEAD");
  const res = await json(await patch({ cwd: root, action: "revert", id: task.id, version: task.version, confirm: true }));
  assert.equal(res.status, 409);
  assert.match(res.body.error, /running/);
  assert.match(res.body.error, new RegExp(JOB_LIVE));
  assert.equal(git(root, "rev-parse", "HEAD"), head);
});

// ---- Final review I4: revert/cancel stop running jobs and abandon an open revision draft ----

// The real runtime records job_ended (pipeline jobEndedByServer) before its stop returns.
const recordEnd = (root, taskId, specId) => (jobId) => { const latest = core.show(root, taskId); core.transition(root, taskId, latest.version, specId, "job_ended", { jobId, status: "cancelled" }); };

test("I4: revert first cancels the task's running jobs through the live main chat, then reverts", async (t) => {
  fakeWakes(t);
  const { root, task: merged, alpha, beta } = await mergedTask("revert-cancels-jobs");
  const task = rewrite(root, merged, (data) => { data.size = "small"; data.specs[1].jobs = [{ role: "implementer", phase: "implement", jobId: JOB_LIVE, status: "running", startedAt: at(7) }]; });
  const cancelled = liveWrapper(t, [JOB_LIVE], recordEnd(root, task.id, "beta"));
  const res = await json(await patch({ cwd: root, action: "revert", id: task.id, version: task.version, confirm: true }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(cancelled, [JOB_LIVE]);
  assert.equal(res.body.task.status, "reverted");
  assert.deepEqual(res.body.reverted.map((item) => item.sha), [beta, alpha]);
  assert.deepEqual(res.body.jobs, { cancelled: [JOB_LIVE], left: [] });
});

test("I4: revert is refused (409, naming the job) when a running job cannot be stopped, and reverts nothing", async (t) => {
  fakeWakes(t);
  const { root, task: merged } = await mergedTask("revert-stuck-job");
  const task = rewrite(root, merged, (data) => { data.specs[1].jobs = [{ role: "implementer", phase: "implement", jobId: JOB_LIVE, status: "running", startedAt: at(7) }]; });
  getRpcSession(session.id);
  globalThis.__piSessions.set(session.id, { isAlive: () => true, subagents: { get: () => ({ status: "running" }), list: () => [], cancel: async () => { throw new Error("stuck"); } } });
  t.after(() => globalThis.__piSessions.delete(session.id));
  const head = git(root, "rev-parse", "HEAD");
  const res = await json(await patch({ cwd: root, action: "revert", id: task.id, version: task.version, confirm: true }));
  assert.equal(res.status, 409);
  assert.match(res.body.error, new RegExp(JOB_LIVE));
  assert.equal(git(root, "rev-parse", "HEAD"), head);
  assert.equal(core.show(root, task.id).revert, null);
});

test("I4: revert abandons an open revision draft", async (t) => {
  fakeWakes(t);
  const { root, task } = await mergedTask("revert-revision");
  const started = await json(await patch({ cwd: root, action: "revise", id: task.id, version: task.version }));
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const draftId = started.body.draft.id;
  const res = await json(await patch({ cwd: root, action: "revert", id: task.id, version: started.body.task.version, confirm: true }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.task.status, "reverted");
  assert.equal(res.body.task.paused, null);
  assert.equal(existsSync(join(root, "dev-tasks", "drafts", draftId)), false, "the revision draft is abandoned");
});

test("I4: cancel abandons an open revision draft", async (t) => {
  fakeWakes(t);
  const { root, task } = await pipelineTask("cancel-revision");
  const started = await json(await patch({ cwd: root, action: "revise", id: task.id, version: task.version }));
  const draftId = started.body.draft.id;
  const res = await json(await patch({ cwd: root, action: "cancel", id: task.id, version: started.body.task.version }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.task.status, "cancelled");
  assert.equal(existsSync(join(root, "dev-tasks", "drafts", draftId)), false, "the revision draft is abandoned");
});

// ---- Phase 4 T1: revert only after confirmed job ends, against the user's confirmed version ----

test("T1: a full task's revert is refused (409) when a job's stop is not confirmed ended within the wait", async (t) => {
  fakeWakes(t);
  const { revertTask } = await jiti.import("./dev-tasks-control.ts");
  const { root, task: merged } = await mergedTask("revert-unconfirmed");
  const task = rewrite(root, merged, (data) => { data.specs[1].jobs = [{ role: "implementer", phase: "implement", jobId: JOB_LIVE, status: "running", startedAt: at(7) }]; });
  const runtime = { get: () => ({ status: "running" }), cancel: () => new Promise(() => {}) };
  const head = git(root, "rev-parse", "HEAD");
  await assert.rejects(revertTask(root, task.id, task.version, () => ({ isAlive: () => true, subagents: runtime }), 20), (error) => error.status === 409 && error.message.includes(JOB_LIVE));
  assert.equal(git(root, "rev-parse", "HEAD"), head);
  assert.equal(core.show(root, task.id).revert, null);
});

test("T1: a small task's revert is refused while its record still shows a stopped job running (no stopped exemption)", async (t) => {
  fakeWakes(t);
  const { root, task: merged } = await mergedTask("revert-small-unrecorded");
  const task = rewrite(root, merged, (data) => { data.size = "small"; data.specs[1].jobs = [{ role: "implementer", phase: "implement", jobId: JOB_LIVE, status: "running", startedAt: at(7) }]; });
  const cancelled = liveWrapper(t, [JOB_LIVE]);
  const head = git(root, "rev-parse", "HEAD");
  const res = await json(await patch({ cwd: root, action: "revert", id: task.id, version: task.version, confirm: true }));
  assert.deepEqual(cancelled, [JOB_LIVE]);
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.equal(git(root, "rev-parse", "HEAD"), head);
});

test("T1: revert checks the user's confirmed version before stopping any job", async (t) => {
  fakeWakes(t);
  const { root, task: merged } = await mergedTask("revert-stale-first");
  const task = rewrite(root, merged, (data) => { data.specs[1].jobs = [{ role: "implementer", phase: "implement", jobId: JOB_LIVE, status: "running", startedAt: at(7) }]; });
  const cancelled = liveWrapper(t, [JOB_LIVE], recordEnd(root, task.id, "beta"));
  const res = await json(await patch({ cwd: root, action: "revert", id: task.id, version: merged.version, confirm: true }));
  assert.equal(res.status, 409);
  assert.deepEqual(cancelled, [], "no job stopped for a stale confirmation");
});

test("T1: revert is refused (409) when anything besides job ends changed while its jobs were stopped", async (t) => {
  fakeWakes(t);
  const { root, task: merged } = await mergedTask("revert-changed-meanwhile");
  const task = rewrite(root, merged, (data) => { data.specs[1].jobs = [{ role: "implementer", phase: "implement", jobId: JOB_LIVE, status: "running", startedAt: at(7) }]; });
  const cancelled = liveWrapper(t, [JOB_LIVE], (jobId) => {
    recordEnd(root, task.id, "beta")(jobId);
    const latest = core.show(root, task.id);
    core.pauseTask(root, task.id, latest.version);
  });
  const head = git(root, "rev-parse", "HEAD");
  const res = await json(await patch({ cwd: root, action: "revert", id: task.id, version: task.version, confirm: true }));
  assert.deepEqual(cancelled, [JOB_LIVE]);
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.equal(git(root, "rev-parse", "HEAD"), head);
  assert.equal(core.show(root, task.id).revert, null);
});

test("T1: a full task's revert proceeds when only the stopped jobs' ends were recorded meanwhile", async (t) => {
  fakeWakes(t);
  const { root, task: merged, alpha, beta } = await mergedTask("revert-job-ends-only");
  const task = rewrite(root, merged, (data) => { data.specs[1].jobs = [{ role: "implementer", phase: "implement", jobId: JOB_LIVE, status: "running", startedAt: at(7) }]; });
  const cancelled = liveWrapper(t, [JOB_LIVE], recordEnd(root, task.id, "beta"));
  const res = await json(await patch({ cwd: root, action: "revert", id: task.id, version: task.version, confirm: true }));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(cancelled, [JOB_LIVE]);
  assert.deepEqual(res.body.reverted.map((item) => item.sha), [beta, alpha]);
  assert.equal(res.body.task.specs[1].jobs[0].status, "cancelled");
});
