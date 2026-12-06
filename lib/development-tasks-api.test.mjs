import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, existsSync, rmSync, readFileSync, writeFileSync, realpathSync } from "node:fs";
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
const req = (method, body, headers = {}) => new Request("http://localhost/api/development-tasks", { method, headers: { host: "localhost", "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

test("read-only browsing, project authorization and same-origin JSON mutation requirements", async () => {
  const listed = await GET(new Request(`http://localhost/api/development-tasks?cwd=${encodeURIComponent(cwd)}`));
  assert.equal(listed.status, 200); assert.equal(listed.headers.get("cache-control"), "no-store");
  assert.equal(existsSync(join(cwd, "dev-tasks")), false);
  assert.equal((await GET(new Request("http://localhost/api/development-tasks?cwd=relative"))).status, 400);
  const outside = join(dir, "outside"); mkdirSync(outside);
  assert.equal((await GET(new Request(`http://localhost/api/development-tasks?cwd=${encodeURIComponent(outside)}`))).status, 403);
  assert.equal((await PATCH(req("PATCH", input, { origin: "https://other.example" }))).status, 403);
  assert.equal((await PATCH(req("PATCH", input, { "content-type": "text/plain" }))).status, 415);
  assert.equal((await PATCH(new Request("http://localhost/api/development-tasks", { method: "PATCH", headers: { host: "localhost", "content-type": "application/json" }, body: "invalid" }))).status, 400);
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
  assert.equal((await res.json()).error, `请先打开主仓库 ${repo}`);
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
