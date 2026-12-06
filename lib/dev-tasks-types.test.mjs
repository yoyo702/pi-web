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
  assert.match(prompt, /dev_task_spec_update/);
  // Pipeline tasks (locked to a branch) move through the pipeline tools, never a status update.
  const pipeline = types.devTaskContinuePrompt({ id: "t-2", title: "Demo", targetBranch: "main" });
  assert.match(pipeline, /实施流水线/);
  for (const tool of ["dev_task_spec_prepare", "dev_task_spec_dispatch", "dev_task_spec_red_check", "dev_task_spec_green_check", "dev_task_spec_review", "dev_task_spec_merge"]) assert.ok(pipeline.includes(tool), tool);
  assert.match(pipeline, /不要用 dev_task_spec_update 修改状态/);
  assert.match(pipeline, /main/);
  assert.match(types.devTaskPlanningPrompt(), /dev-tasks\/SKILL\.md/);
  assert.match(types.devTaskPlanningPrompt(), /dev_task_draft_start/);
});

test("the Skill covers the required workflow rules", () => {
  const skill = readFileSync(new URL("../public/skills/development-tasks/SKILL.md", import.meta.url), "utf8");
  assert.match(skill, /^---\nname: development-tasks\ndescription: .+\n---\n/);
  for (const needle of ["dev_task_draft_start", "dev_task_status", "dev_task_draft_state", "dev_task_run_role", "dev_task_plan_review_record", "dev_task_plan_ready", "dev_task_spec_update", "dev_task_spec_door", "waitSeconds", "plan.json", "draft.md", "node dev-tasks/task.cjs"]) assert.ok(skill.includes(needle), needle);
  assert.match(skill, /tianforge_subagent_result \{id[^}]*waitSeconds: 30\}/);
  // The implementation pipeline section: tool order, parallelism, waiting and when to stop.
  assert.match(skill, /## 6\. 实施流水线/);
  for (const needle of ["dev_task_spec_prepare", "dev_task_spec_dispatch", "dev_task_spec_job_ended", "dev_task_spec_red_check", "dev_task_spec_review ", "dev_task_spec_review_record", "dev_task_spec_merge", "merge_target", "awaiting_approval", "review_failed", "conflict", "blocked", "interrupted", "at most 2 sub-agents", "dev_task_spec_green_check"]) assert.ok(skill.includes(needle), needle);
  // The green check sits between implementation/fix work and every code review.
  assert.ok(skill.indexOf("dev_task_spec_green_check") < skill.indexOf("dev_task_spec_review {kind: \"code\"}"), "green before code review");
  // checks are part of the plan contract and the author's brief.
  for (const needle of ["\"checks\"", "\"install\"", "\"baseline\"", "\"test\"", "{files}", "\"postMerge\"", "\"timeoutSeconds\"", "\"linkDependencies\"", "package.json", "npm test"]) assert.ok(skill.includes(needle), needle);
  assert.match(skill, /author[^\n]*checks/i);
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

test("status labels cover every SPEC_STATUS", () => {
  const server = createRequire(import.meta.url)("../server/dev-tasks/tasks.cjs");
  assert.deepEqual([...types.DEV_TASK_SPEC_STATUSES], server.SPEC_STATUSES);
  for (const status of server.SPEC_STATUSES) assert.ok(types.DEV_TASK_SPEC_STATUS_LABELS[status], status);
  const expected = {
    preparing: "准备中", writing_tests: "待写测试", test_review: "测试审查", implementing: "实施中", reviewing: "审查中", fixing: "修复中",
    awaiting_approval: "等你审", merging: "合并中", merged: "已合并", conflict: "冲突", blocked: "受阻", interrupted: "已中断",
    review_failed: "审查未通过", rejected: "已驳回", ready_to_merge: "待合并",
  };
  for (const [status, label] of Object.entries(expected)) assert.equal(types.DEV_TASK_SPEC_STATUS_LABELS[status], label, status);
  // Fixing carries its round.
  assert.equal(types.devTaskSpecStatusLabel({ status: "fixing", fixRounds: 2 }), "修复中（第 2 轮）");
  assert.equal(types.devTaskSpecStatusLabel({ status: "merged", fixRounds: 0 }), "已合并");
});

test("review axes and spec continuation prompts", () => {
  assert.equal(types.devTaskReviewAxes({ reviews: [] }), null);
  assert.equal(types.devTaskReviewAxes({}), null);
  const review = (specAxis, standardsAxis) => ({ round: 1, jobId: "j", specAxis, standardsAxis, issues: [], at: "2026-12-03" });
  assert.equal(types.devTaskReviewAxes({ reviews: [review("fail", "fail"), review("pass", "fail")] }), "Spec✓ 规范✗");
  assert.equal(types.devTaskReviewAxes({ reviews: [review("unknown", "pass")] }), "Spec? 规范✓");

  const task = { id: "t-1", title: "Demo", targetBranch: "main" };
  const spec = (status, extra = {}) => ({ id: "alpha", title: "Alpha", status, door: "two-way", dependsOn: [], jobs: [], reviews: [], fixRounds: 0, ...extra });
  const cases = [
    [spec("pending"), "dev_task_spec_prepare"],
    [spec("ready"), "dev_task_spec_dispatch phase=tests"],
    [spec("implementing"), "dev_task_spec_dispatch phase=implement"],
    [spec("fixing", { fixRounds: 2 }), "dev_task_spec_dispatch phase=fix"],
    [spec("ready_to_merge"), "dev_task_spec_merge"],
    [spec("conflict", { blockedReason: "x.ts 冲突" }), "phase=merge_target"],
    [spec("blocked", { blockedReason: "缺少检查命令" }), "dev_task_spec_prepare"],
    [spec("blocked", { testGate: { redSha: "a", reviewPassed: true } }), "phase=fix"],
    [spec("rejected"), "phase=fix"],
    [spec("interrupted", { interruptedFrom: "reviewing" }), "dev_task_spec_review kind=code"],
    [spec("interrupted", { interruptedFrom: "merge_target" }), "phase=merge_target"],
    [spec("interrupted", { interruptedFrom: "merging" }), "dev_task_spec_merge"],
    [spec("review_failed"), "review_failed"],
  ];
  for (const [item, tool] of cases) {
    const prompt = types.devTaskSpecPrompt(task, item);
    assert.ok(prompt.includes(tool), `${item.status}: ${tool}`);
    assert.ok(prompt.includes("alpha") && prompt.includes("t-1") && prompt.includes("dev_task_status"), item.status);
  }
  assert.match(types.devTaskSpecPrompt(task, spec("conflict", { blockedReason: "x.ts 冲突" })), /x\.ts 冲突/);
  assert.match(types.devTaskSpecPrompt(task, spec("rejected")), /驳回/);
});
