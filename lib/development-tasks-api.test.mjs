import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, existsSync, rmSync, readFileSync, writeFileSync, realpathSync, symlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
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
const require = createRequire(import.meta.url);
const core = require("../server/dev-tasks/index.cjs");
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GET, POST, PATCH } = await jiti.import("../app/api/development-tasks/route.ts");
const { allowFileRoot } = await jiti.import("./file-access.ts");
const cwd = join(dir, "project"); mkdirSync(cwd); allowFileRoot(cwd);
const input = { confirmed: true, cwd, title: "API task", goal: "Verify isolated project records", acceptance: ["Task state persists"] };
const req = (method, body, headers = {}) => new Request("http://localhost/api/development-tasks", { method, headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

test("read-only browsing, project authorization and same-origin JSON mutation requirements", async () => {
  const listed = await GET(new Request(`http://localhost/api/development-tasks?cwd=${encodeURIComponent(cwd)}`));
  assert.equal(listed.status, 200); assert.equal(listed.headers.get("cache-control"), "no-store");
  assert.equal(existsSync(join(cwd, "dev-tasks")), false);
  assert.equal((await GET(new Request("http://localhost/api/development-tasks?cwd=relative"))).status, 400);
  const outside = join(dir, "outside"); mkdirSync(outside);
  assert.equal((await GET(new Request(`http://localhost/api/development-tasks?cwd=${encodeURIComponent(outside)}`))).status, 403);
  assert.equal((await PATCH(req("PATCH", input, { origin: "https://other.example" }))).status, 403);
  assert.equal((await PATCH(req("PATCH", input, { "content-type": "text/plain" }))).status, 415);
  assert.equal((await PATCH(new Request("http://localhost/api/development-tasks", { method: "PATCH", headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify(input) }))).status, 403, "a request without Origin or Sec-Fetch-Site is not a browser");
  assert.equal((await PATCH(new Request("http://localhost/api/development-tasks", { method: "PATCH", headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json" }, body: "invalid" }))).status, 400);
  assert.equal((await PATCH(req("PATCH", { ...input, goal: "x".repeat(256 * 1024) }))).status, 413);
  assert.equal(existsSync(join(cwd, "dev-tasks")), false);
});

const session = { engine: "pi", id: "abc-123" };
const get = (root, query) => GET(new Request(`http://localhost/api/development-tasks?cwd=${encodeURIComponent(root)}&${query}`));
const spec = (id, door = "two-way") => ({
  id, title: `Spec ${id}`, position: "part", goal: "goal", scope: "scope", acceptance: ["works"], steps: ["do"],
  files: [{ path: `lib/${id}.ts`, action: "create" }, { path: `lib/${id}.test.mjs`, action: "test" }],
  interfaces: { consumes: [], produces: [`${id}()`] }, constraints: ["none"], reviewFocus: ["edges"], door, doorReason: "why", dependsOn: [],
  testCases: [{ id: "t1", acceptance: 0, given: "a", when: "b", then: "c", kind: "unit", file: `lib/${id}.test.mjs` }],
});
// A draft awaiting confirmation with a one-way spec "beta" and an unresolved issue "i2".
function awaiting(root) {
  let draft = core.startDraft(root, { title: "Api Flow", mainSession: session });
  draft = core.setDraftState(root, draft.id, draft.version, "planning");
  draft = core.setDraftState(root, draft.id, draft.version, "reviewing");
  writeFileSync(join(root, "dev-tasks", "drafts", draft.id, "plan.json"), JSON.stringify({ schemaVersion: 1, size: "full", specs: [spec("alpha"), spec("beta", "one-way")], conflicts: [], docs: [] }));
  const issue = (id, severity) => ({ id, severity, target: "plan", text: `issue ${id}` });
  draft = core.recordReview(root, draft.id, draft.version, { round: 1, verdicts: [], issues: [issue("i1", "critical"), issue("i2", "important")] });
  draft = core.recordReview(root, draft.id, draft.version, { round: 2, verdicts: [{ issueId: "i1", resolved: true }, { issueId: "i2", resolved: false }], issues: [], replies: [{ issueId: "i1", action: "changed", note: "fixed" }, { issueId: "i2", action: "rebutted", note: "no" }] });
  return core.planReady(root, draft.id, draft.version).draft;
}
const project = (name) => { const path = join(dir, name); mkdirSync(path, { recursive: true }); const root = realpathSync(path); allowFileRoot(root); return root; };
// Confirmation locks the request cwd's current branch, so these projects are Git repositories on main.
const gitProject = (name) => {
  const root = project(name);
  const run = (...args) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "ignore" });
  run("init", "-q", "-b", "main"); run("commit", "-q", "--allow-empty", "-m", "init");
  return { root, run };
};
const confirmBody = (root, draft, extra = {}) => ({ cwd: root, action: "confirm", draftId: draft.id, version: draft.version, doors: {}, approvedTestCases: { beta: true }, rulings: { i2: "keep as is" }, ...extra });
const patch = (body, headers) => PATCH(req("PATCH", body, headers));

test("POST is no longer accepted", async () => {
  assert.equal((await POST(req("POST", input))).status, 405);
});

test("confirm creates the task only through same-origin PATCH, then documents round-trip", async () => {
  const root = project("confirm");
  const draft = awaiting(root);
  const listed = await (await GET(new Request(`http://localhost/api/development-tasks?cwd=${encodeURIComponent(root)}`))).json();
  assert.equal(listed.drafts.length, 1);
  const view = await (await get(root, `draftId=${draft.id}`)).json();
  assert.equal(view.draft.id, draft.id); assert.equal(view.plan.specs.length, 2); assert.equal(view.disputes.length, 1);
  assert.equal((await patch(confirmBody(root, draft), { origin: "https://other.example" })).status, 403);
  assert.equal(core.loadDraft(root, draft.id).state, "awaiting_confirmation");
  const confirmed = await patch(confirmBody(root, draft));
  assert.equal(confirmed.status, 200);
  const { task } = await confirmed.json();
  assert.equal(task.schemaVersion, 2);
  const read = await (await get(root, `id=${task.id}&document=plan-review`)).json();
  assert.match(read.file.content, /i2/);
  assert.equal((await patch({ cwd: root, id: task.id, document: "plan-review", version: read.file.version, content: "# edited\n" })).status, 200);
  assert.equal(readFileSync(read.file.path, "utf8"), "# edited\n");
  assert.equal((await patch({ cwd: root, id: task.id, document: "plan-review", version: read.file.version, content: "stale" })).status, 409);
  const requirements = await (await get(root, `id=${task.id}&document=requirements`)).json();
  assert.equal((await patch({ cwd: root, id: task.id, document: "requirements", version: requirements.file.version, content: "# r\n" })).status, 200);
});

test("confirm with a stale version returns 409 and leaves the draft awaiting confirmation", async () => {
  const root = project("stale");
  const draft = awaiting(root);
  assert.equal((await patch(confirmBody(root, draft, { version: "0".repeat(64) }))).status, 409);
  assert.equal(core.loadDraft(root, draft.id).state, "awaiting_confirmation");
});

test("confirm locks the request cwd's branch and real path", async () => {
  const { root, run } = gitProject("target");
  const draft = awaiting(root);
  const { task } = await (await patch(confirmBody(root, draft))).json();
  assert.deepEqual([task.targetBranch, task.targetPath], ["main", root]);
  // From a linked worktree of the same repository, the worktree's own branch and path are locked.
  const wt = join(dir, "target-wt"); run("worktree", "add", "-q", wt, "-b", "feature/x");
  const real = realpathSync(wt); allowFileRoot(real);
  const second = awaiting(root);
  const res = await patch(confirmBody(real, second));
  assert.equal(res.status, 200);
  const locked = (await res.json()).task;
  assert.deepEqual([locked.targetBranch, locked.targetPath], ["feature/x", real]);
});

test("confirm refuses a detached HEAD with a clear 409", async () => {
  const { root, run } = gitProject("detached");
  const draft = awaiting(root);
  run("checkout", "-q", "--detach");
  const res = await patch(confirmBody(root, draft));
  assert.equal(res.status, 409);
  assert.match((await res.json()).error, /target branch/);
  assert.equal(core.loadDraft(root, draft.id).state, "awaiting_confirmation");
});

test("confirm outside Git or before the first commit succeeds without a target", async () => {
  const plain = project("no-git");
  const { task } = await (await patch(confirmBody(plain, awaiting(plain)))).json();
  assert.equal(task.schemaVersion, 2);
  assert.deepEqual([task.targetBranch, task.targetPath], [undefined, undefined]);
  const unborn = project("unborn");
  execFileSync("git", ["-C", unborn, "init", "-q", "-b", "main"], { stdio: "ignore" });
  const res = await patch(confirmBody(unborn, awaiting(unborn)));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).task.targetBranch, undefined);
});

test("draft-state lets the user send a draft back, and nothing else", async () => {
  const root = project("state");
  const draft = awaiting(root);
  const body = (state) => ({ cwd: root, action: "draft-state", draftId: draft.id, version: draft.version, state });
  assert.equal((await patch(body("confirmed"))).status, 400);
  assert.equal((await patch(body("reviewing"), { origin: "https://other.example" })).status, 403);
  const back = await patch(body("reviewing"));
  assert.equal(back.status, 200);
  assert.equal((await back.json()).draft.state, "reviewing");
});

test("draft-state refuses drafts that are not awaiting confirmation", async () => {
  const root = project("state-forward");
  let draft = core.startDraft(root, { title: "Early", mainSession: session });
  for (const stage of ["aligning", "planning"]) {
    for (const state of ["reviewing", "planning"]) {
      assert.equal((await patch({ cwd: root, action: "draft-state", draftId: draft.id, version: draft.version, state })).status, 400);
    }
    assert.equal(core.loadDraft(root, draft.id).state, stage);
    if (stage === "aligning") draft = core.setDraftState(root, draft.id, draft.version, "planning");
  }
  draft = core.setDraftState(root, draft.id, draft.version, "reviewing");
  assert.equal((await patch({ cwd: root, action: "draft-state", draftId: draft.id, version: draft.version, state: "planning" })).status, 400);
  assert.equal(core.loadDraft(root, draft.id).state, "reviewing");
});

test("draft roles and abandon", async () => {
  const root = project("roles");
  const draft = awaiting(root);
  const roles = { author: null, reviewer: { provider: "p", model: "m", thinkingLevel: "low" }, implementer: null, codeReviewer: null };
  const set = await patch({ cwd: root, action: "draft-roles", draftId: draft.id, version: draft.version, roles });
  assert.equal(set.status, 200);
  const next = (await set.json()).draft;
  assert.equal(next.roles.reviewer.model, "m");
  assert.equal((await patch({ cwd: root, action: "abandon", draftId: draft.id, version: draft.version })).status, 409);
  const gone = await patch({ cwd: root, action: "abandon", draftId: draft.id, version: next.version });
  assert.equal(gone.status, 200); assert.deepEqual(await gone.json(), { ok: true });
});

test("user door downgrade is accepted and recorded", async () => {
  const root = project("door");
  const draft = awaiting(root);
  const { task } = await (await patch(confirmBody(root, draft))).json();
  const res = await patch({ cwd: root, action: "spec-door", id: task.id, version: task.version, specId: "beta", door: "two-way" });
  assert.equal(res.status, 200);
  const changed = (await res.json()).task;
  assert.equal(changed.specs.find((item) => item.id === "beta").door, "two-way");
  assert.equal(changed.decisions.at(-1).by, "user");
});

test("complete is the user's same-origin action and only accepts a finished task in review", async () => {
  const root = project("complete");
  const draft = awaiting(root);
  let { task } = await (await patch(confirmBody(root, draft))).json();
  const body = () => ({ cwd: root, action: "complete", id: task.id, version: task.version });
  assert.equal((await patch(body())).status, 400, "not in review");
  for (const spec of task.specs) {
    task = core.updateSpec(root, task.id, task.version, spec.id, {
      status: "completed", steps: spec.steps.map((item) => ({ ...item, status: "completed" })), checklist: spec.checklist.map((item) => ({ ...item, done: true })),
    }, "agent");
  }
  assert.equal(task.status, "review");
  assert.equal((await patch(body(), { origin: "https://other.example" })).status, 403);
  assert.equal(core.show(root, task.id).status, "review");
  assert.equal((await patch({ ...body(), version: "0".repeat(64) })).status, 409);
  const done = await patch(body());
  assert.equal(done.status, 200);
  const completed = (await done.json()).task;
  assert.deepEqual([completed.status, completed.stage], ["completed", "done"]);
  assert.deepEqual([completed.decisions.at(-1).kind, completed.decisions.at(-1).by], ["confirm", "user"]);
});

test("config round-trips with version conflicts", async () => {
  const root = project("config");
  const first = await (await get(root, "config=1")).json();
  assert.equal(first.version, "missing");
  const roles = { author: null, reviewer: null, implementer: { provider: "p", model: "m", thinkingLevel: "high" }, codeReviewer: null };
  const saved = await patch({ cwd: root, action: "config", roles, version: first.version });
  assert.equal(saved.status, 200);
  const { config } = await saved.json();
  assert.equal(config.roles.implementer.model, "m");
  assert.equal((await patch({ cwd: root, action: "config", roles, version: first.version })).status, 409);
  assert.equal((await (await get(root, "config=1")).json()).version, config.version);
});

test("worktree cwd whose main repository is not allowed returns 403", async () => {
  const path = join(dir, "main-repo"); mkdirSync(path, { recursive: true });
  const repo = realpathSync(path);
  const run = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "ignore" });
  run("init", "-q"); run("commit", "-q", "--allow-empty", "-m", "init");
  const wt = join(dir, "main-repo-wt"); run("worktree", "add", "-q", wt, "-b", "wt");
  const real = realpathSync(wt); allowFileRoot(real);
  const res = await get(real, "x=1");
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, `Open the main repository first ${repo}`);
  allowFileRoot(repo);
  assert.equal((await get(real, "x=1")).status, 200);
});

test("unauthorized worktree request does not migrate the main repository's dev-notes", async () => {
  const path = join(dir, "migrate-repo"); mkdirSync(path, { recursive: true });
  const repo = realpathSync(path);
  const run = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "ignore" });
  run("init", "-q"); run("commit", "-q", "--allow-empty", "-m", "init");
  mkdirSync(join(repo, "dev-notes"));
  const wt = join(dir, "migrate-repo-wt"); run("worktree", "add", "-q", wt, "-b", "wt2");
  const real = realpathSync(wt); allowFileRoot(real);
  assert.equal((await get(real, "x=1")).status, 403);
  assert.equal((await patch({ cwd: real, action: "setup" })).status, 403);
  assert.equal(existsSync(join(repo, "dev-notes")), true);
  assert.equal(existsSync(join(repo, "dev-tasks")), false);
});

// ---- Phase 2: spec decisions, checks, artifacts and interruption on read ----
const SHA = "a".repeat(40);
const at = (minute) => new Date(Date.UTC(2026, 11, 3, 10, minute)).toISOString();
/** Rewrites a confirmed task's task.json directly (fixture shortcut for pipeline states). */
function rewrite(root, task, change) {
  const file = join(root, "dev-tasks", task.id, "task.json");
  const data = JSON.parse(readFileSync(file, "utf8"));
  change(data);
  writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
  return core.show(root, task.id);
}
const passedSpec = (spec) => ({
  ...spec, status: "awaiting_approval", worktree: { path: "/tmp/wt-beta", branch: "dev-tasks/x/beta", baseSha: SHA },
  jobs: [{ role: "codeReviewer", phase: "code_review", jobId: "review-1", status: "completed", startedAt: at(1), endedAt: at(2) }],
  testGate: { redSha: SHA, redExit: 1, redLog: "specs/beta/checks/001-test.log", redAt: at(0), reviewPassed: true },
  reviews: [{ round: 1, jobId: "review-1", specAxis: "pass", standardsAxis: "pass", issues: [], at: at(3) }],
});
async function pipelineTask(name) {
  const { root } = gitProject(name);
  const { task } = await (await patch(confirmBody(root, awaiting(root)))).json();
  return { root, task };
}

test("spec-approve is same-origin only and records a user decision", async () => {
  const { root, task: confirmed } = await pipelineTask("approve");
  const task = rewrite(root, confirmed, (data) => { data.specs[1] = passedSpec(data.specs[1]); });
  const body = (extra = {}) => ({ cwd: root, action: "spec-approve", id: task.id, version: task.version, specId: "beta", ...extra });
  assert.equal((await patch(body(), { origin: "https://other.example" })).status, 403);
  assert.equal(core.show(root, task.id).specs[1].status, "awaiting_approval");
  assert.equal((await patch(body({ specId: "alpha" }))).status, 400, "only an awaiting_approval spec can be approved");
  assert.equal((await patch(body({ version: "0".repeat(64) }))).status, 409);
  const res = await patch(body());
  assert.equal(res.status, 200);
  const approved = (await res.json()).task;
  assert.equal(approved.specs[1].status, "ready_to_merge");
  assert.deepEqual([approved.decisions.at(-1).kind, approved.decisions.at(-1).by, approved.decisions.at(-1).specId], ["approve", "user", "beta"]);
});

test("spec-reject needs a reason of at most 500 characters and records it", async () => {
  const { root, task: confirmed } = await pipelineTask("reject");
  const task = rewrite(root, confirmed, (data) => { data.specs[1] = passedSpec(data.specs[1]); });
  const body = (reason) => ({ cwd: root, action: "spec-reject", id: task.id, version: task.version, specId: "beta", reason });
  assert.equal((await patch(body("no"), { origin: "https://other.example" })).status, 403);
  assert.equal((await patch(body(""))).status, 400);
  assert.equal((await patch(body("   "))).status, 400);
  assert.equal((await patch(body("x".repeat(501)))).status, 400);
  assert.equal(core.show(root, task.id).specs[1].status, "awaiting_approval");
  const res = await patch(body("接口命名需要调整"));
  assert.equal(res.status, 200);
  const rejected = (await res.json()).task;
  assert.equal(rejected.specs[1].status, "rejected");
  assert.deepEqual([rejected.decisions.at(-1).kind, rejected.decisions.at(-1).by, rejected.decisions.at(-1).detail], ["reject", "user", "接口命名需要调整"]);
});

test("checks can be filled in by the user through same-origin PATCH", async () => {
  const { root, task: confirmed } = await pipelineTask("checks");
  const task = rewrite(root, confirmed, (data) => { delete data.checks; });
  assert.equal(task.checks, undefined);
  const checks = { baseline: ["npm run lint"], test: "node --test {files}", postMerge: [], timeoutSeconds: 600 };
  const body = (extra = {}) => ({ cwd: root, action: "checks", id: task.id, version: task.version, checks, ...extra });
  assert.equal((await patch(body(), { origin: "https://other.example" })).status, 403);
  assert.equal((await patch(body({ checks: { test: "" } }))).status, 400);
  const res = await patch(body());
  assert.equal(res.status, 200);
  const saved = (await res.json()).task;
  assert.deepEqual(saved.checks, checks);
  assert.equal((await patch(body())).status, 409, "the old version is stale");
  // Editing existing checks works the same way.
  const edited = await patch({ cwd: root, action: "checks", id: task.id, version: saved.version, checks: { ...checks, install: "npm ci" } });
  assert.equal(edited.status, 200);
  assert.equal((await edited.json()).task.checks.install, "npm ci");
});

test("log reads cannot escape the spec checks folder", async () => {
  const { root, task } = await pipelineTask("logs");
  const folder = join(root, "dev-tasks", task.id, "specs", "alpha");
  mkdirSync(join(folder, "checks"), { recursive: true });
  writeFileSync(join(folder, "checks", "001-test.log"), "red run output\n");
  writeFileSync(join(folder, "checks", "002-baseline.log"), "x".repeat(70 * 1024) + "TAIL");
  writeFileSync(join(folder, "review-1.diff"), "diff --git a/x b/x\n");
  writeFileSync(join(folder, "report.md"), "not a log");
  writeFileSync(join(dir, "secret.log"), "secret");
  symlinkSync(join(dir, "secret.log"), join(folder, "checks", "003-link.log"));
  const read = (query) => get(root, `id=${task.id}&specId=alpha&${query}`);

  const log = await read("log=001-test.log");
  assert.equal(log.status, 200);
  assert.equal(log.headers.get("cache-control"), "no-store");
  assert.deepEqual(await log.json(), { content: "red run output\n", truncated: false });
  const tail = await (await read("log=002-baseline.log")).json();
  assert.equal(tail.truncated, true);
  assert.equal(Buffer.byteLength(tail.content), 64 * 1024);
  assert.ok(tail.content.endsWith("TAIL"));
  const diff = await read("diff=1");
  assert.equal(diff.status, 200);
  assert.equal((await diff.json()).content, "diff --git a/x b/x\n");

  for (const query of ["log=../report.md", "log=..%2Freport.md", "log=%2Fetc%2Fpasswd", "log=..", "log=", "diff=..%2F1", "diff=-1", "diff=1.5", "diff=abc"]) {
    assert.equal((await read(query)).status, 400, query);
  }
  const link = await read("log=003-link.log");
  assert.ok([400, 404].includes(link.status), "a symlink is refused");
  assert.doesNotMatch(await link.text(), /secret/);
  assert.equal((await read("log=009-missing.log")).status, 404);
  assert.equal((await read("diff=7")).status, 404);
  assert.equal((await get(root, `id=${task.id}&specId=..&log=001-test.log`)).status, 404);
  assert.equal((await get(root, `id=${task.id}&specId=nope&log=001-test.log`)).status, 404);
  // A spec whose checks folder itself is a symlink is refused too.
  const outside = join(dir, "outside-checks"); mkdirSync(outside); writeFileSync(join(outside, "001-test.log"), "outside");
  mkdirSync(join(root, "dev-tasks", task.id, "specs", "beta"), { recursive: true });
  symlinkSync(outside, join(root, "dev-tasks", task.id, "specs", "beta", "checks"));
  const linked = await get(root, `id=${task.id}&specId=beta&log=001-test.log`);
  assert.ok([400, 404].includes(linked.status));
  assert.doesNotMatch(await linked.text(), /outside/);

  const listed = await (await read("artifacts=1")).json();
  assert.deepEqual(listed, { logs: ["001-test.log", "002-baseline.log"], diffs: [1] });
});

test("list reads mark lost pipeline jobs interrupted without starting a runtime", async () => {
  const { getRpcSession } = await jiti.import("./rpc-manager.ts");
  const { root, task: confirmed } = await pipelineTask("interrupt");
  const ended = "11111111-1111-4111-8111-111111111111", lost = "22222222-2222-4222-8222-222222222222";
  const running = (spec, jobId) => ({
    ...spec, status: "implementing", worktree: { path: `/tmp/wt-${spec.id}`, branch: `dev-tasks/x/${spec.id}`, baseSha: SHA },
    testGate: { redSha: SHA, redExit: 1, redLog: "specs/x/checks/001-test.log", redAt: at(0), reviewPassed: true },
    jobs: [{ role: "implementer", phase: "implement", jobId, status: "running", startedAt: at(1) }],
  });
  const task = rewrite(root, confirmed, (data) => { data.specs[0] = running(data.specs[0], lost); data.specs[1] = running(data.specs[1], ended); });
  // The sub-agent store remembers `ended` as finished (it waits for the main chat to settle it); `lost` was still running.
  const store = join(process.env.PI_WEB_SUBAGENTS_DIR, createHash("sha256").update(session.id).digest("hex") + ".json");
  mkdirSync(process.env.PI_WEB_SUBAGENTS_DIR, { recursive: true });
  writeFileSync(store, JSON.stringify([
    { id: ended, name: "implementer", status: "completed", startedAt: 1, updatedAt: 2, completedAt: 2 },
    { id: lost, name: "implementer", status: "running", startedAt: 1, updatedAt: 2 },
  ]));
  const listed = await (await get(root, "x=1")).json();
  const shown = listed.tasks.find((item) => item.id === task.id);
  assert.deepEqual([shown.specs[0].status, shown.specs[0].interruptedFrom, shown.specs[0].jobs[0].status], ["interrupted", "implementing", "interrupted"]);
  assert.deepEqual([shown.specs[1].status, shown.specs[1].jobs[0].status], ["implementing", "running"]);
  assert.equal(core.show(root, task.id).specs[0].status, "interrupted", "the interruption is saved");
  assert.equal(getRpcSession(session.id), undefined, "no runtime was started");
});

test("list reads keep a spec running while the main chat's live runtime still runs its job", async () => {
  const { getRpcSession } = await jiti.import("./rpc-manager.ts");
  const { root, task: confirmed } = await pipelineTask("live-runtime");
  const alive = "33333333-3333-4333-8333-333333333333", gone = "44444444-4444-4444-8444-444444444444";
  const running = (spec, jobId) => ({
    ...spec, status: "reviewing", worktree: { path: `/tmp/wt-${spec.id}`, branch: `dev-tasks/x/${spec.id}`, baseSha: SHA },
    testGate: { redSha: SHA, redExit: 1, redLog: "specs/x/checks/001-test.log", redAt: at(0), reviewPassed: true },
    jobs: [{ role: "codeReviewer", phase: "code_review", jobId, status: "running", startedAt: at(1) }],
  });
  const task = rewrite(root, confirmed, (data) => { data.specs[0] = running(data.specs[0], alive); data.specs[1] = running(data.specs[1], gone); });
  // A fake live wrapper: its sub-agent runtime reports `alive` as running and knows nothing of `gone`.
  // The private store is not consulted while the runtime is alive.
  getRpcSession(session.id);
  globalThis.__piSessions.set(session.id, { isAlive: () => true, subagents: { list: () => [{ id: alive, name: "reviewer", status: "running", startedAt: 1, updatedAt: 2 }] } });
  try {
    const listed = await (await get(root, "x=1")).json();
    const shown = listed.tasks.find((item) => item.id === task.id);
    assert.deepEqual([shown.specs[0].status, shown.specs[0].jobs[0].status], ["reviewing", "running"]);
    assert.deepEqual([shown.specs[1].status, shown.specs[1].interruptedFrom, shown.specs[1].jobs[0].status], ["interrupted", "reviewing", "interrupted"]);
    assert.deepEqual(core.show(root, task.id).specs.map((item) => item.status), ["reviewing", "interrupted"]);
  } finally { globalThis.__piSessions.delete(session.id); }
});

// ---- Final review wave ----
test("I9: only 'not a repository' and an unborn HEAD confirm without a target", async () => {
  const { classifyTargetFailure, targetFailureMessage } = await jiti.import("./dev-tasks-target.ts");
  assert.equal(classifyTargetFailure({ code: 128, stderr: "fatal: not a git repository (or any of the parent directories): .git\n" }), "none");
  assert.equal(classifyTargetFailure({ code: 128, stderr: "fatal: ambiguous argument 'HEAD': unknown revision or path not in the working tree.\n" }), "none");
  for (const failure of [
    { code: "ENOENT", message: "spawn git ENOENT" },
    { killed: true, signal: "SIGTERM", stderr: "" },
    { code: 128, stderr: "fatal: Unable to create '/repo/.git/index.lock': File exists.\n" },
    { code: 128, stderr: "fatal: bad object HEAD\n" },
    new Error("unexpected"),
  ]) assert.equal(classifyTargetFailure(failure), "error", JSON.stringify(failure));
  assert.match(targetFailureMessage({ code: "ENOENT" }), /Git executable not found/);
  assert.match(targetFailureMessage({ code: 128, stderr: "fatal: index.lock exists" }), /index\.lock/);
  // A real failure: git missing from PATH is a 503 with the reason, and nothing is confirmed.
  const { root } = gitProject("git-missing");
  const draft = awaiting(root);
  const path = process.env.PATH;
  process.env.PATH = join(dir, "no-such-bin");
  let res;
  try { res = await patch(confirmBody(root, draft)); } finally { process.env.PATH = path; }
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /Git executable not found/);
  assert.equal(core.loadDraft(root, draft.id).state, "awaiting_confirmation");
});

test("I11: confirm records the cwd's folder inside its repository", async () => {
  const { root } = gitProject("subfolder");
  const app = join(root, "packages", "app"); mkdirSync(app, { recursive: true });
  const draft = awaiting(root);
  const { task } = await (await patch(confirmBody(app, draft))).json();
  assert.deepEqual([task.targetBranch, task.targetPath, task.targetRelative], ["main", app, "packages/app"]);
  const top = (await (await patch(confirmBody(root, awaiting(root)))).json()).task;
  assert.equal(top.targetRelative, "");
});

test("completing a pipeline task deletes its hidden refs", async () => {
  const { root, run } = gitProject("hidden-refs");
  let { task } = await (await patch(confirmBody(root, awaiting(root)))).json();
  const head = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  run("update-ref", `refs/dev-tasks/${task.id}/alpha`, head);
  run("update-ref", `refs/dev-tasks/${task.id}/beta`, head);
  run("update-ref", "refs/dev-tasks/other-task/alpha", head);
  task = rewrite(root, task, (data) => {
    data.specs = data.specs.map((spec) => ({ ...spec, status: "merged", steps: spec.steps.map((item) => ({ ...item, status: "completed" })),
      checklist: spec.checklist.map((item) => ({ ...item, done: true })), merge: { commitSha: head, hiddenRef: `refs/dev-tasks/${data.id}/${spec.id}`, mergedAt: at(5) } }));
    data.status = "review"; data.stage = "review";
  });
  // The completion gate: a passing final review on the target branch's current HEAD.
  let res = await patch({ cwd: root, action: "complete", id: task.id, version: task.version });
  assert.equal(res.status, 409);
  assert.match((await res.json()).error, /整体审查/);
  const passed = (reviewedHead) => (data) => { data.finalReview = { cycleStart: 1, job: null, rounds: [{ round: 1, verdict: "can_complete", reviewedHead, jobId: "final-1", counts: { critical: 0, important: 0, minor: 0 }, issuesFile: "final-review/round-1.json", at: at(6) }] }; };
  task = rewrite(root, task, passed(head));
  writeFileSync(join(root, "later.txt"), "later\n");
  run("add", "later.txt"); run("commit", "-qm", "later");
  res = await patch({ cwd: root, action: "complete", id: task.id, version: task.version });
  assert.equal(res.status, 409);
  assert.match((await res.json()).error, /新提交/);
  task = rewrite(root, task, passed(execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()));
  res = await patch({ cwd: root, action: "complete", id: task.id, version: task.version });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.task.status, "completed");
  assert.deepEqual(body.deletedRefs.sort(), [`refs/dev-tasks/${task.id}/alpha`, `refs/dev-tasks/${task.id}/beta`]);
  const refs = execFileSync("git", ["-C", root, "for-each-ref", "--format=%(refname)", "refs/dev-tasks/"], { encoding: "utf8" }).trim();
  assert.equal(refs, "refs/dev-tasks/other-task/alpha", "other tasks' refs stay");
});

test("accept-final-review: the user's same-origin escape from a blocked final review, bound to the current target HEAD", async () => {
  const { root, run } = gitProject("accept-final");
  let { task } = await (await patch(confirmBody(root, awaiting(root)))).json();
  const headOf = () => execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const head = headOf();
  task = rewrite(root, task, (data) => {
    data.specs = data.specs.map((spec) => ({ ...spec, status: "merged", steps: spec.steps.map((item) => ({ ...item, status: "completed" })),
      checklist: spec.checklist.map((item) => ({ ...item, done: true })), merge: { commitSha: head, hiddenRef: `refs/dev-tasks/${data.id}/${spec.id}`, mergedAt: at(5) } }));
    data.status = "blocked"; data.stage = "review";
    data.finalReview = { cycleStart: 1, job: null, blockedReason: "整体审查结论：不可完成（第 1 轮）",
      rounds: [{ round: 1, verdict: "cannot_complete", reviewedHead: head, jobId: "final-1", counts: { critical: 1, important: 0, minor: 0 }, issuesFile: "final-review/round-1.json", at: at(6) }] };
  });
  const body = (extra = {}) => ({ cwd: root, action: "accept-final-review", id: task.id, version: task.version, reason: "已知限制，接受", confirm: true, ...extra });
  assert.equal((await patch(body(), { origin: "https://other.example" })).status, 403);
  assert.equal((await patch(body({ confirm: undefined }))).status, 400, "needs confirm: true");
  for (const reason of ["", "x".repeat(501), undefined]) assert.equal((await patch(body({ reason }))).status, 400, String(reason));
  assert.equal(core.show(root, task.id).version, task.version, "nothing changed");
  let res = await patch(body());
  assert.equal(res.status, 200, await res.clone().text());
  task = (await res.json()).task;
  assert.equal(task.status, "review");
  assert.equal(task.finalReview.acceptedHead, head);
  assert.equal(task.decisions.at(-1).kind, "accept");
  // A commit after the acceptance needs a new one.
  writeFileSync(join(root, "after.txt"), "x\n");
  run("add", "after.txt"); run("commit", "-qm", "after");
  res = await patch({ cwd: root, action: "complete", id: task.id, version: task.version });
  assert.equal(res.status, 409);
  assert.match((await res.json()).error, /重新接受/);
  res = await patch(body({ version: task.version, reason: "再次接受" }));
  task = (await res.json()).task;
  assert.equal(task.finalReview.acceptedHead, headOf());
  res = await patch({ cwd: root, action: "complete", id: task.id, version: task.version });
  assert.equal(res.status, 200);
});

test("final review issues are read on request through ?finalReview=<round>", async () => {
  const { root, task } = await pipelineTask("final-review-files");
  const folder = join(root, "dev-tasks", task.id, "final-review");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "round-1.json"), JSON.stringify({ issues: [{ id: "a", severity: "important", text: "glue", specId: "alpha" }] }));
  writeFileSync(join(dir, "secret-final.json"), JSON.stringify({ issues: [{ id: "s", severity: "minor", text: "secret" }] }));
  symlinkSync(join(dir, "secret-final.json"), join(folder, "round-2.json"));
  const read = (query) => get(root, `id=${task.id}&${query}`);
  assert.deepEqual(await (await read("finalReview=1")).json(), { issues: [{ id: "a", severity: "important", text: "glue", specId: "alpha" }] });
  for (const query of ["finalReview=0", "finalReview=..%2Fx", "finalReview="]) assert.equal((await read(query)).status, 400, query);
  const link = await read("finalReview=2");
  assert.equal(link.status, 400);
  assert.doesNotMatch(await link.text(), /secret/);
  assert.equal((await read("finalReview=9")).status, 404);
});

test("I5: review issues are read on request through ?review=<n> and ?review=tests", async () => {
  const { root, task } = await pipelineTask("review-files");
  const reviews = join(root, "dev-tasks", task.id, "specs", "alpha", "reviews");
  mkdirSync(reviews, { recursive: true });
  writeFileSync(join(reviews, "round-2.json"), JSON.stringify({ issues: [{ id: "a", severity: "minor", text: "naming" }], issuesTruncated: 3 }));
  writeFileSync(join(reviews, "test-review.json"), JSON.stringify({ issues: [] }));
  writeFileSync(join(dir, "secret-review.json"), JSON.stringify({ issues: [{ id: "s", severity: "minor", text: "secret" }] }));
  symlinkSync(join(dir, "secret-review.json"), join(reviews, "round-3.json"));
  const read = (query) => get(root, `id=${task.id}&specId=alpha&${query}`);
  assert.deepEqual(await (await read("review=2")).json(), { issues: [{ id: "a", severity: "minor", text: "naming" }], issuesTruncated: 3 });
  assert.deepEqual(await (await read("review=tests")).json(), { issues: [] });
  for (const query of ["review=0", "review=..%2Fround-2", "review=2.json", "review=test", "review="]) assert.equal((await read(query)).status, 400, query);
  const link = await read("review=3");
  assert.equal(link.status, 400);
  assert.doesNotMatch(await link.text(), /secret/);
  assert.equal((await read("review=9")).status, 404);
});
