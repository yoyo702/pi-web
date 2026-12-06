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
  // Phase 3: automatic wakes, stops on pause/budget/cancel/revert, user-only controls, the revision flow.
  for (const needle of ["【自动推进】", "autoAdvance", "paused.reason", "budget", "cancelled", "reverted", "revision: {draft, plan}", "door", "size", "A merged spec cannot be changed", "only the user can abandon it"]) assert.ok(skill.includes(needle), needle);
  assert.match(skill, /`【自动推进】`[^\n]*call `dev_task_status \{taskId\}` first/);
  assert.match(skill, /Never do them yourself/);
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

// ---- Phase 3 task controls (card and side tab helpers) ----
const usage = (calls, cost = 0) => ({ calls, cost, byRole: {} });
const ctlTask = (overrides = {}) => ({
  ...piTask("t", "in_progress", "implementation", "s1", "2026-12-04"), targetBranch: "main", autoAdvance: true, paused: null,
  budget: { maxCalls: 300, maxCost: null }, usage: usage(12), revert: null, ...overrides,
});
const ctlSpec = (id, status, extra = {}) => ({ id, title: id.toUpperCase(), status, door: "two-way", dependsOn: [], steps: [], checklist: [], testCases: [], jobs: [], ...extra });
const merged = (id, sha, at, extra = {}) => ctlSpec(id, "merged", { merge: { commitSha: sha, hiddenRef: `refs/dev-tasks/t/${id}`, mergedAt: at }, ...extra });

test("devTasksForPiChat skips cancelled and reverted tasks", () => {
  const list = listOf([
    piTask("cancelled", "cancelled", "implementation", "s1", "2026-12-03"),
    piTask("reverted", "reverted", "merge", "s1", "2026-12-03"),
  ], [piDraft("open", "reviewing", "s1", "2026-11-01")]);
  const picked = types.devTasksForPiChat(list, "s1");
  assert.equal(picked.task, null);
  assert.equal(picked.draft.id, "open");
});

test("task status labels and product statuses", () => {
  const server = createRequire(import.meta.url)("../server/dev-tasks/tasks.cjs");
  for (const status of server.TASK_STATUSES) assert.ok(types.DEV_TASK_STATUS_LABELS[status], status);
  assert.equal(types.DEV_TASK_STATUS_LABELS.cancelled, "已取消");
  assert.equal(types.DEV_TASK_STATUS_LABELS.reverted, "已撤回");
  assert.equal(types.devTaskStatusProductStatus("cancelled"), "ended");
  assert.equal(types.devTaskStatusProductStatus("reverted"), "ended");
  assert.equal(types.devTaskStatusProductStatus("completed"), "completed");
  assert.equal(types.devTaskStatusProductStatus("blocked"), "failed");
  assert.equal(types.devTaskStatusProductStatus("review"), "approval");
  assert.equal(types.devTaskStatusProductStatus("in_progress"), "running");
  assert.equal(types.devTaskStatusProductStatus("planned"), "idle");
});

test("budget text, cost formatting and exceeded limits", () => {
  assert.equal(types.devTaskBudgetText(ctlTask()), "已用 12 次 / 上限 300");
  assert.equal(types.devTaskBudgetText(ctlTask({ budget: { maxCalls: null, maxCost: null } })), "已用 12 次 / 上限 不限");
  assert.equal(types.devTaskBudgetText(ctlTask({ usage: usage(12, 1.5) })), "已用 12 次 / 上限 300 · 花费 $1.50");
  assert.equal(types.devTaskBudgetText(ctlTask({ usage: usage(3, 0.0034) })), "已用 3 次 / 上限 300 · 花费 $0.0034");
  assert.equal(types.devTaskBudgetText(ctlTask({ budget: { maxCalls: 300, maxCost: 5 } })), "已用 12 次 / 上限 300 · 花费 $0 / 上限 $5.00");
  assert.deepEqual(types.devTaskBudgetExceeded(ctlTask()), { calls: false, cost: false });
  assert.deepEqual(types.devTaskBudgetExceeded(ctlTask({ usage: usage(300) })), { calls: true, cost: false });
  assert.deepEqual(types.devTaskBudgetExceeded(ctlTask({ budget: { maxCalls: null, maxCost: 2 }, usage: usage(9, 2) })), { calls: false, cost: true });
});

test("raising the call budget keeps the cost limit", () => {
  const task = ctlTask({ budget: { maxCalls: 300, maxCost: 7 }, usage: usage(300) });
  assert.deepEqual(types.devTaskBudgetRaise(task, "50"), { maxCalls: 350, maxCost: 7 });
  assert.deepEqual(types.devTaskBudgetRaise(task, " 1 "), { maxCalls: 301, maxCost: 7 });
  for (const bad of ["", "0", "-3", "1.5", "abc", "1e9"]) assert.equal(types.devTaskBudgetRaise(task, bad), null, bad);
});

test("budget form input: empty is unlimited, invalid values explain why", () => {
  assert.deepEqual(types.devTaskParseBudget("400", ""), { budget: { maxCalls: 400, maxCost: null } });
  assert.deepEqual(types.devTaskParseBudget(" ", "2.5"), { budget: { maxCalls: null, maxCost: 2.5 } });
  assert.ok(types.devTaskParseBudget("0", "").error);
  assert.ok(types.devTaskParseBudget("2.5", "").error);
  assert.ok(types.devTaskParseBudget("10", "-1").error);
  assert.ok(types.devTaskParseBudget("10", "x").error);
});

test("pause markers for the collapsed summary", () => {
  assert.equal(types.devTaskPauseMarker(ctlTask()), null);
  assert.equal(types.devTaskPauseMarker(ctlTask({ paused: { reason: "user", at: "x" } })), "已暂停");
  assert.equal(types.devTaskPauseMarker(ctlTask({ paused: { reason: "budget", at: "x" } })), "预算用完");
  assert.equal(types.devTaskPauseMarker(ctlTask({ paused: { reason: "revision", draftId: "d", at: "x" } })), "修订中");
});

test("unreverted merges, newest first, skipping reverted and empty ones", () => {
  const task = ctlTask({
    specs: [merged("a", "aaa", "2026-12-01"), merged("b", "bbb", "2026-12-03"), ctlSpec("c", "dropped", { merge: { commitSha: "ccc", hiddenRef: "r", mergedAt: "2026-12-02" } }), ctlSpec("d", "pending")],
    revert: { commits: [{ specId: "b", sha: "bbb", revertSha: "rb" }, { specId: "a", sha: "aaa" }], at: "x", partial: true },
  });
  assert.deepEqual(types.devTaskUnreverted(task).map((spec) => spec.id), ["c", "a"]);
  assert.deepEqual(types.devTaskUnreverted(ctlTask({ specs: [merged("a", "aaa", "1")], revert: { commits: [{ specId: "a", sha: "aaa", empty: true }], at: "x", partial: false } })), []);
});

test("controls: what each task state allows", () => {
  const open = types.devTaskControls(ctlTask({ specs: [merged("a", "aaa", "1")] }));
  assert.deepEqual(open, { open: true, canPause: true, canResume: false, canCancel: true, canRevise: true, canToggleAdvance: true, canRevert: true });
  const paused = types.devTaskControls(ctlTask({ paused: { reason: "user", at: "x" } }));
  assert.equal(paused.canPause, false); assert.equal(paused.canResume, true); assert.equal(paused.canRevert, false);
  // Budget pauses end by adding budget; revision pauses by confirming or abandoning the draft.
  assert.equal(types.devTaskControls(ctlTask({ paused: { reason: "budget", at: "x" } })).canResume, false);
  const revising = types.devTaskControls(ctlTask({ paused: { reason: "revision", draftId: "d", at: "x" } }));
  assert.equal(revising.canResume, false); assert.equal(revising.canRevise, false);
  for (const status of ["cancelled", "completed", "reverted"]) {
    const closed = types.devTaskControls(ctlTask({ status, specs: [merged("a", "aaa", "1")] }));
    assert.deepEqual([closed.open, closed.canPause, closed.canResume, closed.canCancel, closed.canRevise, closed.canToggleAdvance], [false, false, false, false, false, false], status);
    // The server still reverts merged work of a cancelled or completed task; a reverted one is done.
    assert.equal(closed.canRevert, status !== "reverted", status);
  }
  assert.equal(types.devTaskControls(ctlTask({ specs: [merged("a", "aaa", "1"), ctlSpec("b", "merging")] })).canRevert, false);
  // Mirrors the server: no cancel while a spec prepares or merges.
  for (const status of ["merging", "preparing"]) assert.equal(types.devTaskControls(ctlTask({ specs: [ctlSpec("b", status)] })).canCancel, false, status);
  // Mirrors revertable(): a locked target is required. Running sub-agents (also of small tasks) are
  // stopped by the revert itself, so they no longer disable it.
  assert.equal(types.devTaskControls(ctlTask({ targetBranch: undefined, specs: [merged("a", "aaa", "1")] })).canRevert, false);
  const running = [merged("a", "aaa", "1"), ctlSpec("b", "implementing", { jobs: [{ jobId: "j", status: "running" }] })];
  assert.equal(types.devTaskControls(ctlTask({ size: "small", specs: running })).canRevert, true);
  assert.equal(types.devTaskControls(ctlTask({ size: "full", specs: running })).canRevert, true);
});

test("wake status text: one line per silent hold, none without a status", () => {
  assert.equal(types.devTaskWakeStatusText(ctlTask({})), null);
  const text = (state) => types.devTaskWakeStatusText(ctlTask({ wakeStatus: { state, since: "2026-12-05T00:00:00.000Z" } }));
  assert.match(text("held"), /^自动推进已暂停：你停止了运行 — 点任意卡片操作或发送消息后继续$/);
  assert.match(text("waiting_reply"), /^自动推进已暂停：等你回复/);
  assert.match(text("parked"), /^自动推进已暂停：重试已达上限 — 点任意卡片操作或发送消息后继续$/);
  assert.match(text("failed_cap"), /^自动推进已暂停：子 Agent 连续失败已达上限/);
});

test("wait items: checks, specs, budget, revision, dropped merges and partial reverts", () => {
  const kinds = (task, drafts) => types.devTaskWaitItems(task, drafts).map((item) => item.kind);
  assert.deepEqual(kinds(ctlTask({ checks: undefined, specs: [ctlSpec("a", "awaiting_approval"), ctlSpec("b", "blocked", { blockedReason: "x" })] })), ["checks", "approve", "spec"]);
  const budget = types.devTaskWaitItems(ctlTask({ checks: {}, paused: { reason: "budget", at: "x" }, usage: usage(300) }));
  assert.equal(budget[0].kind, "budget");
  assert.match(budget[0].text, /预算已用完/);
  const revising = ctlTask({ checks: {}, paused: { reason: "revision", draftId: "d1", at: "x" } });
  const [revision] = types.devTaskWaitItems(revising, [{ id: "d1", state: "aligning" }]);
  assert.equal(revision.kind, "revision"); assert.equal(revision.draftId, "d1");
  assert.match(types.devTaskWaitItems(revising, [{ id: "d1", state: "awaiting_confirmation" }])[0].text, /待你确认/);
  const dropped = types.devTaskWaitItems(ctlTask({ checks: {}, specs: [ctlSpec("c", "dropped", { merge: { commitSha: "ccc", hiddenRef: "r", mergedAt: "1" } }), ctlSpec("d", "dropped")] }));
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].kind, "dropped-merged");
  assert.match(dropped[0].text, /已合并的子 Spec 已被删除：需要撤回吗？/);
  assert.match(dropped[0].text, /c/);
  const partial = types.devTaskWaitItems(ctlTask({ checks: {}, specs: [merged("a", "aaa1234567890", "1"), ctlSpec("c", "dropped", { merge: { commitSha: "ccc", hiddenRef: "r", mergedAt: "2" } })], revert: { commits: [{ specId: "a", sha: "aaa1234567890" }], at: "x", partial: true } }));
  // A partial revert lists every remaining commit, so the dropped-merge hint is folded into it.
  assert.deepEqual(partial.map((item) => item.kind), ["partial-revert"]);
  assert.match(partial[0].text, /剩余未撤回的提交/);
  assert.match(partial[0].text, /aaa1234567/);
  // A cancelled task keeps only revert items.
  assert.deepEqual(kinds(ctlTask({ status: "cancelled", checks: undefined, specs: [ctlSpec("b", "cancelled"), ctlSpec("c", "dropped", { merge: { commitSha: "c", hiddenRef: "r", mergedAt: "1" } })] })), ["dropped-merged"]);
  assert.deepEqual(kinds(ctlTask({ status: "reverted", specs: [] })), []);
});

test("revision diff compares the plan's specs with the task's", () => {
  const planSpec = (id, extra = {}) => ({ id, title: id.toUpperCase(), door: "two-way", dependsOn: [], steps: ["s1"], acceptance: ["ok"], testCases: [], ...extra });
  const taskSpec = (id, status, extra = {}) => ctlSpec(id, status, { steps: [{ id: "step-1", text: "s1", status: "pending" }], checklist: [{ id: "acceptance-1", text: "ok", done: false }], ...extra });
  const diff = types.devTaskRevisionDiff(
    [planSpec("same"), planSpec("edited", { steps: ["s1", "s2"] }), planSpec("fresh"), planSpec("revived"), planSpec("m", { title: "renamed" })],
    [taskSpec("same", "implementing"), taskSpec("edited", "pending"), taskSpec("gone", "pending"), taskSpec("gone-merged", "merged", { merge: { commitSha: "x" } }), taskSpec("old", "dropped"), taskSpec("revived", "dropped"), taskSpec("m", "merged")],
  );
  assert.deepEqual(diff, { kept: ["same"], changed: ["edited", "revived", "m"], added: ["fresh"], removed: ["gone", "gone-merged"], removedMerged: ["gone-merged"], mergedChanged: ["m"] });
});

test("a pending two-step confirmation only applies to the task it was opened for", () => {
  const pending = types.devTaskPendingConfirm("cancel", "a");
  assert.deepEqual(pending, { kind: "cancel", taskId: "a" });
  assert.equal(types.devTaskConfirmFor(pending, "a"), "cancel");
  // Another task became the chat's current task: the confirmation no longer applies.
  assert.equal(types.devTaskConfirmFor(pending, "b"), null);
  assert.equal(types.devTaskConfirmFor(pending, null), null);
  assert.equal(types.devTaskConfirmFor(null, "a"), null);
});

test("mutation responses upsert their task and draft into the list", () => {
  const list = listOf([piTask("t", "in_progress", "implementation", "s1", "1"), piTask("u", "in_progress", "implementation", "s1", "1")], [piDraft("d0", "reviewing", "s1", "1")]);
  assert.equal(types.devTaskListApply(null, { task: list.tasks[0] }), null);
  const nextTask = { ...list.tasks[0], version: "v2", paused: { reason: "revision", draftId: "d1", at: "x" } };
  const draft = piDraft("d1", "aligning", "s1", "2");
  const applied = types.devTaskListApply(list, { task: nextTask, draft });
  assert.equal(applied.tasks[0].version, "v2");
  assert.equal(applied.tasks[1], list.tasks[1]);
  assert.deepEqual(applied.drafts.map((item) => item.id), ["d1", "d0"]);
  // The revision draft is now known: no "draft no longer exists" item.
  assert.equal(types.devTaskWaitItems({ ...nextTask, checks: {}, targetBranch: "main" }, applied.drafts)[0].kind, "revision");
  const replaced = types.devTaskListApply(applied, { draft: { ...draft, version: "v3" } });
  assert.equal(replaced.drafts.length, 2);
  assert.equal(replaced.drafts.find((item) => item.id === "d1").version, "v3");
  assert.equal(list.drafts.length, 1, "the original list is not mutated");
  assert.equal(types.devTaskListApply(list, {}), list);
});

test("cancel result text names stopped and still-running jobs", () => {
  assert.equal(types.devTaskCancelText(undefined), "任务已取消。");
  assert.equal(types.devTaskCancelText({ cancelled: ["j1", "j2"], left: [] }), "任务已取消。已停止 2 个子 Agent。");
  assert.match(types.devTaskCancelText({ cancelled: [], left: ["j3"] }), /1 个子 Agent 未能停止.*j3/);
});

test("revision prompt names the draft and never sends", () => {
  const prompt = types.devTaskRevisionPrompt({ id: "t-1", title: "Demo" }, "d-9");
  assert.match(prompt, /d-9/);
  assert.match(prompt, /dev_task_status/);
  assert.match(prompt, /t-1/);
});
