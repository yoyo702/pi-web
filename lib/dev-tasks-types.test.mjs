import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { createJiti } from "jiti";

const types = await createJiti(import.meta.url).import("./dev-tasks-types.ts");

test("stageOf maps drafts and tasks onto the eight stages", () => {
  const draft = (state) => ({ schemaVersion: 1, state });
  assert.equal(types.stageOf(draft("aligning")), "aligning");
  assert.equal(types.stageOf(draft("planning")), "reviewing");
  assert.equal(types.stageOf(draft("reviewing")), "reviewing");
  assert.equal(types.stageOf(draft("awaiting_confirmation")), "confirming");
  assert.equal(types.stageOf(draft("confirmed")), null);
  assert.equal(types.stageOf(draft("abandoned")), null);
  for (const stage of ["implementation", "review", "merge", "docs", "done"]) assert.equal(types.stageOf({ schemaVersion: 2, stage }), stage);
});

test("stage constants and labels", () => {
  assert.deepEqual(types.DEV_TASK_STAGES, ["aligning", "reviewing", "confirming", "implementation", "review", "merge", "docs", "done"]);
  assert.deepEqual(types.DEV_TASK_STAGES.map((stage) => types.DEV_TASK_STAGE_LABELS[stage]), ["对齐", "方案评审", "确认", "实施", "审查", "合并", "文档", "完成"]);
});

test("prompts point at on-disk state and the Skill", () => {
  const prompt = types.devTaskContinuePrompt({ id: "t-1", title: "Demo" });
  assert.ok(prompt.includes("dev-tasks/t-1/task.json"));
  assert.match(prompt, /dev_task_status/);
  assert.match(types.devTaskPlanningPrompt(), /dev-tasks\/SKILL\.md/);
  assert.match(types.devTaskPlanningPrompt(), /dev_task_draft_start/);
});

test("the Skill covers the required workflow rules", () => {
  const skill = readFileSync(new URL("../public/skills/development-tasks/SKILL.md", import.meta.url), "utf8");
  assert.match(skill, /^---\nname: development-tasks\ndescription: .+\n---\n/);
  for (const needle of ["dev_task_draft_start", "dev_task_status", "dev_task_draft_state", "dev_task_run_role", "dev_task_plan_review_record", "dev_task_plan_ready", "dev_task_spec_update", "dev_task_spec_door", "waitSeconds", "plan.json", "draft.md", "node dev-tasks/task.cjs"]) assert.ok(skill.includes(needle), needle);
  assert.match(skill, /tianforge_subagent_result \{id[^}]*waitSeconds: 30\}/);
  assert.ok(!skill.includes("tianforge_subagent_result {waitSeconds"));
  assert.match(skill, /16000/);
  assert.ok(skill.split("\n").length <= 220);
  // Agents stop at review; only the user completes a task, and acceptance items are not theirs to edit.
  assert.match(skill, /确认完成/);
  assert.match(skill, /status `review`/);
  assert.match(skill, /only toggle `done`/);
  assert.ok(!/--state [^\n]*aligning/.test(skill), "aligning is not a target state");
});

const piDraft = (id, state, sessionId, updatedAt, engine = "pi") => ({ schemaVersion: 1, id, title: id, state, mainSession: { engine, id: sessionId }, roles: {}, createdAt: updatedAt, updatedAt, version: "v" });
const piTask = (id, status, stage, sessionId, updatedAt) => ({ schemaVersion: 2, id, title: id, status, stage, mainSession: { engine: "pi", id: sessionId }, size: "small", roles: {}, specs: [], decisions: [], createdAt: updatedAt, updatedAt, version: "v" });
const listOf = (tasks, drafts) => ({ cwd: "/p", directory: "/p/dev-tasks", initialized: true, tasks, drafts, warnings: [] });

test("devTaskCompletable mirrors the server's completeTask preconditions", () => {
  const spec = (overrides = {}) => ({ id: "a", status: "completed", steps: [{ id: "s", text: "s", status: "completed" }], checklist: [{ id: "c", text: "c", done: true }], ...overrides });
  const task = (status, specs) => ({ ...piTask("t", status, "implementation", "s1", "2026-12-03"), specs });
  assert.equal(types.devTaskCompletable(task("review", [spec()])), true);
  assert.equal(types.devTaskCompletable(task("in_progress", [spec()])), false);
  assert.equal(types.devTaskCompletable(task("completed", [spec()])), false);
  assert.equal(types.devTaskCompletable(task("review", [spec({ status: "in_progress" })])), false);
  assert.equal(types.devTaskCompletable(task("review", [spec({ checklist: [{ id: "c", text: "c", done: false }] })])), false);
  assert.equal(types.devTaskCompletable(task("review", [spec({ steps: [{ id: "s", text: "s", status: "pending" }] })])), false);
});

test("devTasksForPiChat ignores other chats and finished tasks", () => {
  const v1 = { schemaVersion: 1, id: "old", title: "old", status: "in_progress", nextAction: "", checklist: [], sessions: [{ engine: "pi", id: "s1" }], createdAt: "2026-01-01", updatedAt: "2026-12-01", version: "v" };
  const list = listOf([
    v1,
    piTask("done", "completed", "done", "s1", "2026-12-02"),
    piTask("other", "in_progress", "implementation", "s2", "2026-12-02"),
  ], [
    piDraft("aligning", "aligning", "s1", "2026-12-02"),
    piDraft("confirmed", "confirmed", "s1", "2026-12-02"),
    piDraft("abandoned", "abandoned", "s1", "2026-12-02"),
    piDraft("other-chat", "reviewing", "s2", "2026-12-02"),
    piDraft("older", "planning", "s1", "2026-11-01"),
    piDraft("newer", "awaiting_confirmation", "s1", "2026-11-05"),
  ]);
  const picked = types.devTasksForPiChat(list, "s1");
  assert.equal(picked.task, null);
  assert.equal(picked.draft.id, "newer");
  assert.deepEqual(types.devTasksForPiChat(list, "s3"), { draft: null, task: null });
  assert.deepEqual(types.devTasksForPiChat(null, "s1"), { draft: null, task: null });
  assert.deepEqual(types.devTasksForPiChat(list, ""), { draft: null, task: null });
});

test("prefers the active task over a confirmed draft", () => {
  const list = listOf([
    piTask("older", "in_progress", "implementation", "s1", "2026-11-01"),
    piTask("active", "blocked", "implementation", "s1", "2026-12-01"),
  ], [
    piDraft("confirmed", "confirmed", "s1", "2026-12-03"),
    piDraft("reviewing", "reviewing", "s1", "2026-12-03"),
  ]);
  const picked = types.devTasksForPiChat(list, "s1");
  assert.equal(picked.task.id, "active");
  // Only one record is shown: the task wins over any open draft of the same chat.
  assert.equal(picked.draft, null);
});

test("devTaskSameModelWarning mirrors the server rule", () => {
  const server = createRequire(import.meta.url)("../server/dev-tasks/config.cjs");
  const m = (model, thinkingLevel = "high") => ({ provider: "p", model, thinkingLevel });
  const cases = [
    [{ author: m("a"), reviewer: m("a") }, null],
    [{ author: m("a"), reviewer: m("b") }, null],
    [{ author: m("a"), reviewer: m("a", "low") }, null],
    [{ author: null, reviewer: m("a") }, m("a")],
    [{ author: null, reviewer: m("a") }, null],
    [{ author: null, reviewer: null }, m("x")],
  ];
  for (const [roles, main] of cases) assert.equal(types.devTaskSameModelWarning(roles, main), server.sameModelWarning(roles, main));
  assert.ok(types.devTaskSameModelWarning({ author: m("a"), reviewer: m("a") }, null));
});
