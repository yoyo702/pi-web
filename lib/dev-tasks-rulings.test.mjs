import assert from "node:assert/strict";
import { readFileSync, writeFileSync, realpathSync, mkdtempSync, mkdirSync, readdirSync, rmSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { createJiti } from "jiti";

// Phase 4 Task 4: the main agent's rulings list (rulings.json, outside the task version) and the
// summary.md "written" marker.
const require = createRequire(import.meta.url);
const core = require("../server/dev-tasks/index.cjs");
const log = require("../server/notifications.cjs");
const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const { createDevTasksExtension } = await jiti.import("./dev-tasks-extension.ts");
const { notifyTaskChange, _resetNotifyForTests } = await jiti.import("./dev-tasks-notify.ts");

const temp = (t) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-dev-tasks-rulings-"))); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const caught = (fn) => { try { fn(); } catch (error) { return error; } return null; };
const SESSION = "rulings-main";
const session = { engine: "pi", id: SESSION };

function spec(id) {
  return {
    id, title: `Spec ${id}`, position: "part", goal: `goal ${id}`, scope: "scope", acceptance: ["works"], steps: ["do"],
    files: [{ path: `lib/${id}.ts`, action: "create" }, { path: `lib/${id}.test.mjs`, action: "test" }],
    interfaces: { consumes: [], produces: [`${id}()`] }, constraints: [], reviewFocus: [], door: "two-way", doorReason: "why", dependsOn: [],
    testCases: [{ id: "t1", acceptance: 0, given: "a", when: "b", then: "c", kind: "unit", file: `lib/${id}.test.mjs` }],
  };
}
function confirmed(cwd) {
  let draft = core.startDraft(cwd, { title: "Rulings", mainSession: session });
  draft = core.setDraftState(cwd, draft.id, draft.version, "planning");
  draft = core.setDraftState(cwd, draft.id, draft.version, "reviewing");
  writeFileSync(join(cwd, "dev-tasks", "drafts", draft.id, "plan.json"), JSON.stringify({ schemaVersion: 1, size: "small", specs: [spec("alpha")], conflicts: [], docs: [], checks: { baseline: ["true"], test: "node {files}", postMerge: ["true"] } }));
  draft = core.recordReview(cwd, draft.id, draft.version, { round: 1, verdicts: [], issues: [] });
  const ready = core.planReady(cwd, draft.id, draft.version);
  assert.deepEqual(ready.errors, []);
  return core.confirmDraft(cwd, ready.draft.id, ready.draft.version, { doors: {}, approvedTestCases: {}, rulings: {} });
}
const RULING = { decision: "沿用现有缓存层", reason: "改动面最小", cost: "冷启动多一次读盘" };
const rulingsFile = (cwd, id) => join(cwd, "dev-tasks", id, "rulings.json");
const damagedFiles = (cwd, id) => readdirSync(join(cwd, "dev-tasks", id)).filter((name) => name.startsWith("rulings.damaged"));
// Read-only views that task.json must never store.
const storedViews = (cwd, id) => Object.keys(JSON.parse(readFileSync(join(cwd, "dev-tasks", id, "task.json"), "utf8")))
  .filter((key) => ["rulings", "rulingsWarning", "summaryWritten"].includes(key));

test("addRuling appends a ruling outside the task version and load() attaches it read-only", (t) => {
  const cwd = temp(t);
  const task = confirmed(cwd);
  assert.deepEqual(task.rulings, []);
  const result = core.addRuling(cwd, task.id, { ...RULING, specId: "alpha" });
  assert.equal(result.duplicate, false);
  assert.equal(result.ruling.decision, RULING.decision);
  assert.equal(result.ruling.specId, "alpha");
  assert.ok(result.ruling.id && Number.isFinite(Date.parse(result.ruling.at)));
  const shown = core.show(cwd, task.id);
  // The task version (task.json hash) is unchanged: the user's open version stays valid.
  assert.equal(shown.version, task.version);
  assert.equal(shown.rulings.length, 1);
  assert.deepEqual(shown.rulings[0], result.ruling);
  assert.deepEqual(storedViews(cwd, task.id), []);
  assert.equal(JSON.parse(readFileSync(rulingsFile(cwd, task.id), "utf8")).rulings.length, 1);
  // A later task.json save never stores the attached view.
  const paused = core.pauseTask(cwd, task.id, shown.version);
  assert.equal(paused.rulings.length, 1);
  assert.deepEqual(storedViews(cwd, task.id), []);
  // The list carries rulings and summaryWritten too.
  const listed = core.list(cwd).tasks.find((item) => item.id === task.id);
  assert.equal(listed.rulings.length, 1);
  assert.equal(listed.summaryWritten, false);
});

test("an identical ruling is not recorded twice; different wording or spec is", (t) => {
  const cwd = temp(t);
  const task = confirmed(cwd);
  const first = core.addRuling(cwd, task.id, RULING);
  const again = core.addRuling(cwd, task.id, { ...RULING, decision: `  ${RULING.decision} ` });
  assert.equal(again.duplicate, true);
  assert.deepEqual(again.ruling, first.ruling);
  core.addRuling(cwd, task.id, { ...RULING, specId: "alpha" });
  core.addRuling(cwd, task.id, { ...RULING, cost: "另一种代价" });
  assert.equal(core.show(cwd, task.id).rulings.length, 3);
});

test("rulings are validated: lengths, spec id, v2 open tasks only", (t) => {
  const cwd = temp(t);
  const task = confirmed(cwd);
  assert.equal(caught(() => core.addRuling(cwd, task.id, { ...RULING, decision: "x".repeat(301) }))?.status, 400);
  assert.equal(caught(() => core.addRuling(cwd, task.id, { ...RULING, reason: "x".repeat(501) }))?.status, 400);
  assert.equal(caught(() => core.addRuling(cwd, task.id, { ...RULING, cost: "x".repeat(301) }))?.status, 400);
  assert.equal(caught(() => core.addRuling(cwd, task.id, { ...RULING, cost: "  " }))?.status, 400);
  assert.equal(caught(() => core.addRuling(cwd, task.id, { ...RULING, specId: "missing" }))?.status, 400);
  assert.equal(caught(() => core.addRuling(cwd, task.id, { ...RULING, extra: 1 }))?.status, 400);
  assert.ok(core.addRuling(cwd, task.id, { decision: "x".repeat(300), reason: "y".repeat(500), cost: "z".repeat(300) }).ruling);
  const cancelled = core.cancelTask(cwd, task.id, core.show(cwd, task.id).version, "stop");
  assert.equal(cancelled.status, "cancelled");
  assert.equal(caught(() => core.addRuling(cwd, task.id, RULING))?.status, 409);
});

test("the 101st ruling is refused with a merge hint", (t) => {
  const cwd = temp(t);
  const task = confirmed(cwd);
  for (let i = 0; i < 100; i += 1) core.addRuling(cwd, task.id, { ...RULING, decision: `决定 ${i}` });
  const error = caught(() => core.addRuling(cwd, task.id, { ...RULING, decision: "决定 100" }));
  assert.equal(error?.status, 409);
  assert.match(error.message, /裁定记录已满：请合并措辞/);
  // A duplicate of an existing one still answers without growing the list.
  assert.equal(core.addRuling(cwd, task.id, { ...RULING, decision: "决定 5" }).duplicate, true);
  assert.equal(core.show(cwd, task.id).rulings.length, 100);
});

test("rulings.json never grows past the 128 KiB record limit: the list refuses first and stays readable", (t) => {
  const cwd = temp(t);
  const task = confirmed(cwd);
  let error = null, recorded = 0;
  for (let i = 0; i < 100 && !error; i += 1) {
    error = caught(() => core.addRuling(cwd, task.id, { decision: `${i}${"定".repeat(290)}`, reason: "因".repeat(500), cost: "价".repeat(300) }));
    if (!error) recorded += 1;
  }
  assert.equal(error?.status, 409);
  assert.match(error.message, /裁定记录已满：请合并措辞/);
  const shown = core.show(cwd, task.id);
  assert.equal(shown.rulingsWarning, undefined);
  assert.equal(shown.rulings.length, recorded);
  assert.ok(readFileSync(rulingsFile(cwd, task.id)).length <= 128 * 1024);
});

test("an unreadable rulings.json reads as empty with a warning and is rewritten by the next ruling", (t) => {
  const cwd = temp(t);
  const task = confirmed(cwd);
  writeFileSync(rulingsFile(cwd, task.id), "{not json");
  const shown = core.show(cwd, task.id);
  assert.deepEqual(shown.rulings, []);
  assert.match(shown.rulingsWarning, /rulings\.json/);
  core.addRuling(cwd, task.id, RULING);
  const after = core.show(cwd, task.id);
  assert.equal(after.rulings.length, 1);
  assert.equal(after.rulingsWarning, undefined);
  // The damaged records are kept aside, not overwritten.
  assert.deepEqual(damagedFiles(cwd, task.id).map((name) => readFileSync(join(cwd, "dev-tasks", task.id, name), "utf8")), ["{not json"]);
});

test("successive corruptions are each preserved under a unique name, at most five kept", (t) => {
  const cwd = temp(t);
  const task = confirmed(cwd);
  for (let i = 0; i < 7; i += 1) {
    writeFileSync(rulingsFile(cwd, task.id), `{damaged ${i}`);
    core.addRuling(cwd, task.id, { ...RULING, decision: `决定 ${i}` });
  }
  const kept = damagedFiles(cwd, task.id).map((name) => readFileSync(join(cwd, "dev-tasks", task.id, name), "utf8")).sort();
  // The oldest two made room; the five newest survive, none overwritten.
  assert.deepEqual(kept, [2, 3, 4, 5, 6].map((i) => `{damaged ${i}`));
});

test("a rulings.json that cannot be read (not damaged) is never moved aside or overwritten", (t) => {
  const cwd = temp(t);
  const task = confirmed(cwd);
  // A directory in place of the file: reading fails without the content being invalid.
  mkdirSync(rulingsFile(cwd, task.id));
  const shown = core.show(cwd, task.id);
  assert.deepEqual(shown.rulings, []);
  assert.ok(shown.rulingsWarning);
  const error = caught(() => core.addRuling(cwd, task.id, RULING));
  assert.equal(error?.status, 409);
  assert.match(error.message, /rulings\.json/);
  assert.ok(statSync(rulingsFile(cwd, task.id)).isDirectory());
  assert.deepEqual(damagedFiles(cwd, task.id), []);
});

test("completed and reverted tasks refuse rulings", (t) => {
  const cwd = temp(t);
  for (const status of ["completed", "reverted"]) {
    const task = confirmed(cwd);
    const file = join(cwd, "dev-tasks", task.id, "task.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), status, stage: "done" }));
    assert.equal(core.show(cwd, task.id).status, status);
    assert.equal(caught(() => core.addRuling(cwd, task.id, RULING))?.status, 409, status);
    assert.equal(existsSync(rulingsFile(cwd, task.id)), false);
  }
});

test("summary.md is created with a 裁定清单 section and summaryWritten tracks edits", (t) => {
  const cwd = temp(t);
  const task = confirmed(cwd);
  const summary = core.readDocument(cwd, task.id, "summary");
  assert.match(summary.content, /## 裁定清单/);
  assert.equal(task.summaryWritten, false);
  core.writeDocument(cwd, task.id, "summary", `${summary.content}\n- 沿用现有缓存层：改动面最小；代价：冷启动多一次读盘\n`, summary.version);
  assert.equal(core.show(cwd, task.id).summaryWritten, true);
  // Whitespace-only edits and the older "# 总结" template still count as not written.
  const file = join(cwd, "dev-tasks", task.id, "summary.md");
  writeFileSync(file, `${summary.content.replace(/\n/g, "\r\n")}\n\n`);
  assert.equal(core.show(cwd, task.id).summaryWritten, false);
  writeFileSync(file, "# 总结\n");
  assert.equal(core.show(cwd, task.id).summaryWritten, false);
  rmSync(file);
  assert.equal(core.show(cwd, task.id).summaryWritten, false);
  // Over the 128 KiB record limit: clearly not the template, and loading never fails.
  writeFileSync(file, "x".repeat(200 * 1024));
  assert.equal(core.show(cwd, task.id).summaryWritten, true);
  assert.ok(existsSync(file));
});

test("dev_task_ruling records through the core without a version", async (t) => {
  const cwd = temp(t);
  const task = confirmed(cwd);
  const tools = new Map();
  createDevTasksExtension({}, () => SESSION).factory({ on: () => {}, registerTool: (tool) => tools.set(tool.name, tool) });
  const tool = tools.get("dev_task_ruling");
  assert.ok(tool, "dev_task_ruling is registered");
  assert.deepEqual(tool.parameters.required, ["taskId", "decision", "reason", "cost"]);
  const ctx = { cwd };
  const first = (await tool.execute("c1", { taskId: task.id, ...RULING }, undefined, () => {}, ctx)).details;
  assert.equal(first.duplicate, false);
  assert.equal(first.count, 1);
  const again = (await tool.execute("c2", { taskId: task.id, ...RULING }, undefined, () => {}, ctx)).details;
  assert.equal(again.duplicate, true);
  await assert.rejects(tool.execute("c3", { taskId: task.id, ...RULING, specId: "nope" }, undefined, () => {}, ctx), /spec/i);
});

test("a final review accepted by the user notifies as accepted, not passed", () => {
  rmSync(process.env.PI_WEB_NOTIFICATIONS_FILE, { force: true }); log._resetForTests(); _resetNotifyForTests();
  const base = { id: "t-accept", title: "T", mainSession: { engine: "pi", id: SESSION }, specs: [] };
  notifyTaskChange({ ...base, status: "blocked", finalReview: { cycleStart: 1, rounds: [{ round: 1, verdict: "cannot_complete" }], blockedReason: "x" } },
    { ...base, status: "review", finalReview: { cycleStart: 1, rounds: [{ round: 1, verdict: "cannot_complete" }], acceptedHead: "a".repeat(40) } }, { cwd: "/tmp" });
  const entries = log.list().filter((item) => item.targetId === SESSION && item.event === "completed");
  assert.equal(entries.length, 1);
  assert.match(entries[0].detail, /Final review accepted/);
  assert.doesNotMatch(entries[0].detail, /passed/);
});
