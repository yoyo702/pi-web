import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, existsSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const core = require("../server/dev-tasks/index.cjs");

const temp = (t) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-dev-tasks-drafts-"))); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const model = (thinkingLevel = "high") => ({ provider: "anthropic", model: "opus", thinkingLevel });
const status = (fn) => { try { fn(); } catch (error) { return error.status; } return null; };
const session = { engine: "pi", id: "abc-123" };

test("config defaults to the main chat model", (t) => {
  const cwd = temp(t);
  const config = core.readConfig(cwd);
  assert.equal(config.version, "missing");
  assert.deepEqual(Object.keys(config.roles), core.ROLES);
  for (const role of core.ROLES) assert.equal(config.roles[role], null);
});

test("config rejects stale versions", (t) => {
  const cwd = temp(t);
  const first = core.readConfig(cwd);
  const written = core.writeConfig(cwd, { author: model() }, first.version);
  assert.deepEqual(written.roles.author, model());
  assert.equal(status(() => core.writeConfig(cwd, { author: model("low") }, first.version)), 409);
  assert.equal(status(() => core.writeConfig(cwd, { author: { provider: "x", model: "y", thinkingLevel: "bogus" } }, written.version)), 400);
});

test("same model warning only when author and reviewer match", () => {
  const main = model();
  assert.match(core.sameModelWarning({ author: null, reviewer: null }, main), /share a model/);
  assert.equal(core.sameModelWarning({ author: null, reviewer: model("low") }, main), null);
});

test("drafts start in aligning with copied roles and the main session", (t) => {
  const cwd = temp(t);
  const config = core.readConfig(cwd);
  core.writeConfig(cwd, { reviewer: model("low") }, config.version);
  const draft = core.startDraft(cwd, { title: "Add Search!", mainSession: session });
  assert.equal(draft.state, "aligning");
  assert.deepEqual(draft.mainSession, session);
  assert.deepEqual(draft.roles.reviewer, model("low"));
  assert.equal(draft.roles.author, null);
  assert.match(draft.id, /^\d{4}-\d{2}-\d{2}-add-search-[0-9a-f]{8}$/);
  const md = readFileSync(join(cwd, "dev-tasks", "drafts", draft.id, "draft.md"), "utf8");
  for (const heading of ["决策", "待定问题", "术语", "非目标"]) assert.ok(md.includes(heading));
  assert.equal(core.loadDraft(cwd, draft.id).version, draft.version);
  assert.deepEqual(core.listDrafts(cwd).map((d) => d.id), [draft.id]);
});

test("draft state transitions follow the allowed graph", (t) => {
  const cwd = temp(t);
  let draft = core.startDraft(cwd, { title: "Flow", mainSession: session });
  assert.equal(status(() => core.setDraftState(cwd, draft.id, draft.version, "reviewing")), 400);
  draft = core.setDraftState(cwd, draft.id, draft.version, "planning");
  draft = core.setDraftState(cwd, draft.id, draft.version, "reviewing");
  draft = core.setDraftState(cwd, draft.id, draft.version, "planning");
  draft = core.setDraftState(cwd, draft.id, draft.version, "reviewing");
  assert.equal(status(() => core.setDraftState(cwd, draft.id, "stale", "planning")), 409);
});

test("draft roles can be updated with a version check", (t) => {
  const cwd = temp(t);
  const draft = core.startDraft(cwd, { title: "Roles", mainSession: session });
  const next = core.setDraftRoles(cwd, draft.id, draft.version, { implementer: model("max") });
  assert.deepEqual(next.roles.implementer, model("max"));
  assert.equal(status(() => core.setDraftRoles(cwd, draft.id, draft.version, {})), 409);
});

test("running a plan role moves the draft's stage with it", (t) => {
  const cwd = temp(t);
  const draft = core.startDraft(cwd, { title: "Stage", mainSession: session });
  assert.equal(core.enterRoleStage(cwd, draft.id, "reviewer").state, "reviewing");
  assert.equal(core.enterRoleStage(cwd, draft.id, "reviewer").state, "reviewing");
  assert.equal(core.enterRoleStage(cwd, draft.id, "author").state, "planning");
  const second = core.startDraft(cwd, { title: "Author first", mainSession: session });
  assert.equal(core.enterRoleStage(cwd, second.id, "author").state, "planning");
});

test("a draft can be renamed, and its alignment record is readable", (t) => {
  const cwd = temp(t);
  const draft = core.startDraft(cwd, { title: "需求对齐（待明确目标）", mainSession: session });
  writeFileSync(join(cwd, "dev-tasks", "drafts", draft.id, "draft.md"), "# 决策\n\n- 【用户定】x\n");
  assert.match(core.readAlignment(cwd, draft.id), /用户定/);
  const renamed = core.setDraftTitle(cwd, draft.id, draft.version, "SSH 临时凭据网关");
  assert.equal(renamed.title, "SSH 临时凭据网关");
  assert.equal(status(() => core.setDraftTitle(cwd, draft.id, draft.version, "stale")), 409);
  assert.equal(status(() => core.setDraftTitle(cwd, draft.id, renamed.version, "  ")), 400);
});

test("a draft cannot leave alignment under a placeholder name", (t) => {
  const cwd = temp(t);
  const draft = core.startDraft(cwd, { title: "需求对齐（待明确目标）", mainSession: session });
  assert.equal(status(() => core.setDraftState(cwd, draft.id, draft.version, "planning")), 409);
  assert.equal(status(() => core.enterRoleStage(cwd, draft.id, "author")), 409);
  assert.equal(status(() => core.setDraftTitle(cwd, draft.id, draft.version, "需求对齐")), 400);
  const named = core.setDraftTitle(cwd, draft.id, draft.version, "SSH 临时凭据网关");
  assert.equal(core.setDraftState(cwd, named.id, named.version, "planning").state, "planning");
  const other = core.startDraft(cwd, { title: "待明确", mainSession: session });
  assert.equal(core.setDraftState(cwd, other.id, other.version, "abandoned").state, "abandoned");
});

test("drafts cannot be confirmed through setDraftState", (t) => {
  const cwd = temp(t);
  const draft = core.startDraft(cwd, { title: "Nope", mainSession: session });
  assert.equal(status(() => core.setDraftState(cwd, draft.id, draft.version, "confirmed")), 400);
});

test("abandon removes the draft folder", (t) => {
  const cwd = temp(t);
  const draft = core.startDraft(cwd, { title: "Gone", mainSession: session });
  const result = core.abandonDraft(cwd, draft.id, draft.version);
  assert.equal(result.state, "abandoned");
  assert.equal(existsSync(join(cwd, "dev-tasks", "drafts", draft.id)), false);
  assert.deepEqual(core.listDrafts(cwd), []);
});

test("task list ignores drafts and config.json", (t) => {
  const cwd = temp(t);
  core.startDraft(cwd, { title: "Hidden", mainSession: session });
  core.writeConfig(cwd, { author: model() }, "missing");
  mkdirSync(join(cwd, "dev-tasks", "2026-01-01-a-12345678"));
  const listed = core.list(cwd);
  assert.ok(!listed.warnings.some((w) => w.startsWith("drafts") || w.startsWith("config.json")), listed.warnings.join("\n"));
  assert.equal(listed.warnings.length, 1);
});

test("setDraftState cannot enter awaiting_confirmation", (t) => {
  const cwd = temp(t);
  let draft = core.startDraft(cwd, { title: "Gate", mainSession: session });
  draft = core.setDraftState(cwd, draft.id, draft.version, "planning");
  draft = core.setDraftState(cwd, draft.id, draft.version, "reviewing");
  assert.equal(status(() => core.setDraftState(cwd, draft.id, draft.version, "awaiting_confirmation")), 400);
  assert.equal(core.loadDraft(cwd, draft.id).state, "reviewing");
});
