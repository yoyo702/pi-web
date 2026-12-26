import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { createJiti } from "jiti";

const types = await createJiti(import.meta.url).import("./dev-tasks-types.ts");
const { GUIDES, GUIDE_TOPICS } = await createJiti(import.meta.url).import("./dev-tasks-guides.ts");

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
  assert.deepEqual(types.DEV_TASK_STAGES.map((stage) => types.DEV_TASK_STAGE_LABELS[stage]), ["Alignment", "Plan review", "Confirmation", "Implementation", "Review", "Merge", "Docs", "Done"]);
});

test("prompts point at on-disk state and the Skill", () => {
  const prompt = types.devTaskContinuePrompt({ id: "t-1", title: "Demo" });
  assert.ok(prompt.includes("dev-tasks/t-1/task.json"));
  assert.match(prompt, /dev_task_status/);
  assert.match(prompt, /dev_task_spec_update/);
  // Pipeline tasks (locked to a branch) move through the pipeline tools, never a status update.
  const pipeline = types.devTaskContinuePrompt({ id: "t-2", title: "Demo", targetBranch: "main" });
  assert.match(pipeline, /dev_task_guide \{topic: "pipeline"\}/);
  for (const tool of ["dev_task_spec_prepare", "dev_task_spec_dispatch", "dev_task_spec_red_check", "dev_task_spec_green_check", "dev_task_spec_review", "dev_task_spec_merge"]) assert.ok(pipeline.includes(tool), tool);
  assert.match(pipeline, /不要用 dev_task_spec_update 修改状态/);
  assert.match(pipeline, /main/);
  // The closing flow is named too; merged specs are ticked by the server.
  for (const tool of ["dev_task_final_review", "dev_task_final_review_record", "dev_task_add_fix_spec", "dev_task_ruling", "summary.md"]) assert.ok(pipeline.includes(tool), tool);
  assert.match(pipeline, /合并后服务器会自动勾选该子 Spec 的步骤和验收项；不要手动勾选/);
  assert.match(types.devTaskPlanningPrompt(), /dev-tasks\/SKILL\.md/);
  assert.match(types.devTaskPlanningPrompt(), /dev_task_draft_start/);
});

test("the Skill entry stays one page and the guides keep every workflow rule", () => {
  const entry = readFileSync(new URL("../public/skills/development-tasks/SKILL.md", import.meta.url), "utf8");
  assert.match(entry, /^---\nname: development-tasks\ndescription: .+\n---\n/);
  // The Skill is sent whole whenever it is used: keep it small; details live in dev_task_guide topics.
  assert.ok(entry.length < 5000, `SKILL.md is ${entry.length} bytes`);
  assert.ok(entry.split("\n").length <= 60);
  for (const topic of GUIDE_TOPICS) { assert.ok(GUIDES[topic].trim().length > 100, topic); assert.ok(entry.includes(topic), `the Skill names topic ${topic}`); }
  // The per-turn note replaces the "read the status every turn" rule (a status call carries whole task records).
  assert.ok(!/every turn/i.test(entry) && entry.includes("when you need a `version`"));
  const skill = `${entry}\n${GUIDE_TOPICS.map((topic) => GUIDES[topic]).join("\n\n")}`;
  for (const needle of ["dev_task_draft_start", "dev_task_status", "dev_task_draft_state", "dev_task_run_role", "dev_task_plan_review_record", "dev_task_plan_ready", "dev_task_spec_update", "dev_task_spec_door", "waitSeconds", "plan.json", "draft.md", "node dev-tasks/task.cjs"]) assert.ok(skill.includes(needle), needle);
  assert.match(skill, /tianforge_subagent_result \{id[^}]*waitSeconds: 30\}/);
  // The implementation pipeline section: tool order, parallelism, waiting and when to stop.
  for (const needle of ["dev_task_spec_prepare", "dev_task_spec_dispatch", "dev_task_spec_job_ended", "dev_task_spec_red_check", "dev_task_spec_review ", "dev_task_spec_review_record", "dev_task_spec_merge", "merge_target", "awaiting_approval", "review_failed", "conflict", "blocked", "interrupted", "at most 2 sub-agents", "dev_task_spec_green_check"]) assert.ok(skill.includes(needle), needle);
  // The green check sits between implementation/fix work and every code review.
  assert.ok(skill.indexOf("dev_task_spec_green_check") < skill.indexOf("dev_task_spec_review {kind: \"code\"}"), "green before code review");
  // checks are part of the plan contract and the author's brief.
  for (const needle of ["\"checks\"", "\"install\"", "\"baseline\"", "\"test\"", "{files}", "\"postMerge\"", "\"timeoutSeconds\"", "\"linkDependencies\"", "package.json", "npm test"]) assert.ok(skill.includes(needle), needle);
  assert.match(skill, /author[^\n]*checks/i);
  assert.ok(!skill.includes("tianforge_subagent_result {waitSeconds"));
  assert.match(skill, /16000/);
  // Phase 3: automatic wakes, stops on pause/budget/cancel/revert, user-only controls, the revision flow.
  for (const needle of ["【自动推进】", "autoAdvance", "paused.reason", "budget", "cancelled", "reverted", "revision: {draft, plan}", "door", "size", "A merged spec cannot be changed", "only the user can abandon it"]) assert.ok(skill.includes(needle), needle);
  assert.match(skill, /`【自动推进】`[^\n]*call `dev_task_status \{taskId\}` first/);
  assert.match(skill, /Never do them yourself/);
  // Agents stop at review; only the user completes a task, and acceptance items are not theirs to edit.
  assert.match(skill, /确认完成/);
  assert.match(skill, /status `review`/);
  assert.match(skill, /only toggle `done`/);
  assert.ok(!/--state [^\n]*aligning/.test(skill), "aligning is not a target state");
  // Phase 4: docs spec, final review with one fix round, blocked hand-over, rulings and the summary.
  for (const needle of ["kind: \"docs\"", "dev_task_final_review {taskId}", "dev_task_final_review_record", "can_complete", "fix_then_complete", "cannot_complete", "dev_task_add_fix_spec", "ONE fix spec", "blockedReason", "按现状接受", "dev_task_ruling {taskId, decision, reason, cost}", "summary.md", "## 裁定清单", "## 验证证据", "## 遗留限制"]) assert.ok(skill.includes(needle), needle);
  assert.match(skill, /Never state, pass or guess a verdict/);
  assert.ok(skill.indexOf("dev_task_final_review {taskId}") < skill.indexOf("## 最终行为"), "summary after the final review");
  // Sections in order (7 before 8); merged specs are ticked by the server; no verdict shopping.
  assert.ok(skill.includes("合并后服务器会自动勾选该子 Spec 的步骤和验收项；不要手动勾选"));
  assert.match(skill, /refused \(409\) while a finished (final )?review is unrecorded/);
  assert.match(skill, /marked unusable/);
  assert.match(skill, /after the user accepted a blocked final review \(按现状接受\)[^\n]*write `summary\.md`/);
  assert.match(skill, /fix spec may update that documentation/);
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
    piDraft("aligning", "aligning", "s1", "2026-10-01"),
    piDraft("confirmed", "confirmed", "s1", "2026-12-02"),
    piDraft("abandoned", "abandoned", "s1", "2026-12-02"),
    piDraft("other-chat", "reviewing", "s2", "2026-12-02"),
    piDraft("older", "planning", "s1", "2026-11-01"),
    piDraft("newer", "awaiting_confirmation", "s1", "2026-11-05"),
  ]);
  const picked = types.devTasksForPiChat(list, "s1");
  assert.equal(picked.task, null);
  assert.equal(picked.draft.id, "newer");
  assert.equal(types.devTasksForPiChat(listOf([], [piDraft("aligning", "aligning", "s1", "2026-12-02")]), "s1").draft.id, "aligning");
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
    preparing: "Preparing", writing_tests: "Awaiting tests", test_review: "Test review", implementing: "Implementing", reviewing: "Reviewing", fixing: "Fixing",
    awaiting_approval: "Awaiting review", merging: "Merging", merged: "Merged", conflict: "Conflict", blocked: "Blocked", interrupted: "Interrupted",
    review_failed: "Review failed", rejected: "Rejected", ready_to_merge: "Ready to merge",
  };
  for (const [status, label] of Object.entries(expected)) assert.equal(types.DEV_TASK_SPEC_STATUS_LABELS[status], label, status);
  // Fixing carries its round.
  assert.equal(types.devTaskSpecStatusLabel({ status: "fixing", fixRounds: 2 }), "Fixing (round 2)");
  assert.equal(types.devTaskSpecStatusLabel({ status: "merged", fixRounds: 0 }), "Merged");
});

test("review axes and spec continuation prompts", () => {
  assert.equal(types.devTaskReviewAxes({ reviews: [] }), null);
  assert.equal(types.devTaskReviewAxes({}), null);
  const review = (specAxis, standardsAxis) => ({ round: 1, jobId: "j", specAxis, standardsAxis, issues: [], at: "2026-12-03" });
  assert.equal(types.devTaskReviewAxes({ reviews: [review("fail", "fail"), review("pass", "fail")] }), "Spec✓ Standards✗");
  assert.equal(types.devTaskReviewAxes({ reviews: [review("unknown", "pass")] }), "Spec? Standards✓");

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
  assert.equal(types.DEV_TASK_STATUS_LABELS.cancelled, "Cancelled");
  assert.equal(types.DEV_TASK_STATUS_LABELS.reverted, "Reverted");
  assert.equal(types.devTaskStatusProductStatus("cancelled"), "ended");
  assert.equal(types.devTaskStatusProductStatus("reverted"), "ended");
  assert.equal(types.devTaskStatusProductStatus("completed"), "completed");
  assert.equal(types.devTaskStatusProductStatus("blocked"), "failed");
  assert.equal(types.devTaskStatusProductStatus("review"), "approval");
  assert.equal(types.devTaskStatusProductStatus("in_progress"), "running");
  assert.equal(types.devTaskStatusProductStatus("planned"), "idle");
});

test("budget text, cost formatting and exceeded limits", () => {
  assert.equal(types.devTaskBudgetText(ctlTask()), "Used 12 calls / limit 300");
  assert.equal(types.devTaskBudgetText(ctlTask({ budget: { maxCalls: null, maxCost: null } })), "Used 12 calls / limit Unlimited");
  assert.equal(types.devTaskBudgetText(ctlTask({ usage: usage(12, 1.5) })), "Used 12 calls / limit 300 · Cost $1.50");
  assert.equal(types.devTaskBudgetText(ctlTask({ usage: usage(3, 0.0034) })), "Used 3 calls / limit 300 · Cost $0.0034");
  assert.equal(types.devTaskBudgetText(ctlTask({ budget: { maxCalls: 300, maxCost: 5 } })), "Used 12 calls / limit 300 · Cost $0 / Limit $5.00");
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
  assert.equal(types.devTaskPauseMarker(ctlTask({ paused: { reason: "user", at: "x" } })), "Paused");
  assert.equal(types.devTaskPauseMarker(ctlTask({ paused: { reason: "budget", at: "x" } })), "Budget exhausted");
  assert.equal(types.devTaskPauseMarker(ctlTask({ paused: { reason: "revision", draftId: "d", at: "x" } })), "Revising");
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
  assert.match(text("held"), /^Auto-advance paused because you stopped the run — Act on the card or send a message to resume$/);
  assert.match(text("waiting_reply"), /^Auto-advance is waiting for your reply/);
  assert.match(text("parked"), /^Auto-advance paused after too many retries — Act on the card or send a message to resume$/);
  assert.match(text("failed_cap"), /^Auto-advance paused after repeated subagent failures/);
});

test("wait items: checks, specs, budget, revision, dropped merges and partial reverts", () => {
  const kinds = (task, drafts) => types.devTaskWaitItems(task, drafts).map((item) => item.kind);
  assert.deepEqual(kinds(ctlTask({ checks: undefined, specs: [ctlSpec("a", "awaiting_approval"), ctlSpec("b", "blocked", { blockedReason: "x" })] })), ["checks", "approve", "spec"]);
  const budget = types.devTaskWaitItems(ctlTask({ checks: {}, paused: { reason: "budget", at: "x" }, usage: usage(300) }));
  assert.equal(budget[0].kind, "budget");
  assert.match(budget[0].text, /Budget exhausted/);
  const revising = ctlTask({ checks: {}, paused: { reason: "revision", draftId: "d1", at: "x" } });
  const [revision] = types.devTaskWaitItems(revising, [{ id: "d1", state: "aligning" }]);
  assert.equal(revision.kind, "revision"); assert.equal(revision.draftId, "d1");
  assert.match(types.devTaskWaitItems(revising, [{ id: "d1", state: "awaiting_confirmation" }])[0].text, /Confirm or discard/);
  const dropped = types.devTaskWaitItems(ctlTask({ checks: {}, specs: [ctlSpec("c", "dropped", { merge: { commitSha: "ccc", hiddenRef: "r", mergedAt: "1" } }), ctlSpec("d", "dropped")] }));
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].kind, "dropped-merged");
  assert.match(dropped[0].text, /Merged specs removed. Revert them\?/);
  assert.match(dropped[0].text, /c/);
  const partial = types.devTaskWaitItems(ctlTask({ checks: {}, specs: [merged("a", "aaa1234567890", "1"), ctlSpec("c", "dropped", { merge: { commitSha: "ccc", hiddenRef: "r", mergedAt: "2" } })], revert: { commits: [{ specId: "a", sha: "aaa1234567890" }], at: "x", partial: true } }));
  // A partial revert lists every remaining commit, so the dropped-merge hint is folded into it.
  assert.deepEqual(partial.map((item) => item.kind), ["partial-revert"]);
  assert.match(partial[0].text, /Remaining commits/);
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
  // The docs sub-spec is maintained by the server from plan.docs: never listed as removed.
  const docs = types.devTaskRevisionDiff([planSpec("same")], [taskSpec("same", "pending"), taskSpec("docs", "pending", { kind: "docs" })]);
  assert.deepEqual(docs.removed, []);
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
  assert.equal(types.devTaskCancelText(undefined), "Task cancelled.");
  assert.equal(types.devTaskCancelText({ cancelled: ["j1", "j2"], left: [] }), "Task cancelled. Stopped 2 subagents.");
  assert.match(types.devTaskCancelText({ cancelled: [], left: ["j3"] }), /1 subagent could not stop.*j3/);
});

test("revision prompt names the draft and never sends", () => {
  const prompt = types.devTaskRevisionPrompt({ id: "t-1", title: "Demo" }, "d-9");
  assert.match(prompt, /d-9/);
  assert.match(prompt, /dev_task_status/);
  assert.match(prompt, /t-1/);
});

// ---- Phase 4: docs spec, final review, rulings, summary ----
const HEAD = "a".repeat(40);
const counts = (critical = 0, important = 0, minor = 0) => ({ critical, important, minor });
const round = (n, verdict, extra = {}) => ({ round: n, verdict, reviewedHead: HEAD, jobId: `job-${n}`, counts: counts(), issuesFile: `final-review/round-${n}.json`, at: `2026-12-05T00:0${n}:00.000Z`, ...extra });
const doneSpec = (id, extra = {}) => ctlSpec(id, "merged", { steps: [{ id: "s", text: "s", status: "completed" }], checklist: [{ id: "c", text: "c", done: true }], ...extra });
const runningJob = { role: "finalReviewer", phase: "final_review", jobId: "j", status: "running", startedAt: "x", headSha: HEAD };
const finalTask = (finalReview, overrides = {}) => ctlTask({
  status: "review", stage: "review", checks: {}, specs: [doneSpec("a"), doneSpec("docs", { kind: "docs", dependsOn: ["a"] })],
  finalReview: { cycleStart: 1, rounds: [], job: null, ...finalReview }, rulings: [], summaryWritten: false, ...overrides,
});

test("completion state: old tasks keep today's rule, final reviews gate it with a reason", () => {
  // No final review record: completable exactly when status review and every spec finished.
  const old = ctlTask({ status: "review", stage: "review", specs: [doneSpec("a")] });
  assert.deepEqual(types.devTaskCompleteState(old), { show: true, enabled: true, reason: null });
  assert.deepEqual(types.devTaskCompleteState({ ...old, status: "in_progress" }), { show: false, enabled: false, reason: null });
  assert.equal(types.devTaskCompletable(old), true);

  const pending = types.devTaskCompleteState(finalTask({}));
  assert.equal(pending.show, true); assert.equal(pending.enabled, false); assert.match(pending.reason, /must complete final review first/);
  const running = types.devTaskCompleteState(finalTask({ job: runningJob }));
  assert.equal(running.enabled, false); assert.match(running.reason, /Wait for final review/);
  assert.deepEqual(types.devTaskCompleteState(finalTask({ rounds: [round(1, "can_complete")] })), { show: true, enabled: true, reason: null });
  assert.equal(types.devTaskCompletable(finalTask({ rounds: [round(1, "can_complete")] })), true);
  assert.equal(types.devTaskCompletable(finalTask({})), false);
  const failed = types.devTaskCompleteState(finalTask({ rounds: [round(1, "fix_then_complete", { counts: counts(0, 2, 1) })] }));
  assert.equal(failed.enabled, false); assert.match(failed.reason, /Final review failed/); assert.match(failed.reason, /round 1/);
  // A blocked final review blocks the task (status blocked), whatever the latest round says.
  const blocked = types.devTaskCompleteState(finalTask({ rounds: [round(1, "cannot_complete")], blockedReason: "整体审查结论：不可完成（第 1 轮）" }, { status: "blocked" }));
  assert.equal(blocked.show, true); assert.equal(blocked.enabled, false); assert.match(blocked.reason, /^Task blocked/); assert.match(blocked.reason, /Accept as is/);
  // The user's acceptance passes the gate (the server still checks the target HEAD).
  assert.equal(types.devTaskCompleteState(finalTask({ rounds: [round(1, "cannot_complete")], acceptedBy: "user", acceptedHead: HEAD })).enabled, true);
  // Rounds of an earlier cycle do not count.
  assert.match(types.devTaskCompleteState(finalTask({ cycleStart: 2, rounds: [round(1, "can_complete")] })).reason, /must complete final review first/);
  // Unfinished specs and ended tasks: no button.
  assert.equal(types.devTaskCompleteState(finalTask({}, { status: "in_progress", specs: [ctlSpec("a", "implementing")] })).show, false);
  assert.equal(types.devTaskCompleteState(finalTask({ rounds: [round(1, "can_complete")] }, { status: "completed" })).show, false);
});

test("a completion refused because the target moved gets the re-review hint", () => {
  assert.match(types.devTaskCompleteErrorHint("不能确认完成：整体审查之后目标分支有新提交，需要重新整体审查"), /review the current target branch again/);
  assert.doesNotMatch(types.devTaskCompleteErrorHint("不能确认完成：整体审查之后目标分支有新提交，需要重新整体审查"), /Accept again/);
  // After the user's acceptance the server refuses a new review: only a new acceptance helps.
  const reaccept = types.devTaskCompleteErrorHint("不能确认完成：你接受整体审查结果之后目标分支有新提交，需要重新接受（或重新整体审查）");
  assert.equal(reaccept, "Accept again. The target branch changed after acceptance.");
  assert.equal(types.devTaskCompleteErrorHint("只有待验收的任务可以确认完成"), null);
});

test("accept mode: 按现状接受 while blocked, 重新接受 after an acceptance, nothing otherwise", () => {
  assert.equal(types.devTaskAcceptMode(ctlTask({})), null);
  assert.equal(types.devTaskAcceptMode(finalTask({ rounds: [round(1, "can_complete")] })), null);
  assert.equal(types.devTaskAcceptMode(finalTask({ rounds: [round(1, "cannot_complete")], blockedReason: "x" }, { status: "blocked" })), "accept");
  assert.equal(types.devTaskAcceptMode(finalTask({ rounds: [round(1, "cannot_complete")], acceptedBy: "user", acceptedHead: HEAD })), "reaccept");
  // A running final review job or an ended task: the server refuses.
  assert.equal(types.devTaskAcceptMode(finalTask({ blockedReason: "x", job: runningJob }, { status: "blocked" })), null);
  assert.equal(types.devTaskAcceptMode(finalTask({ acceptedBy: "user", acceptedHead: HEAD }, { status: "completed" })), null);
});

test("completion state mirrors the partial revert refusal", () => {
  const partial = { commits: [{ specId: "a", sha: "aaa" }], at: "x", partial: true };
  const state = types.devTaskCompleteState(finalTask({ rounds: [round(1, "can_complete")] }, { revert: partial }));
  assert.equal(state.show, true); assert.equal(state.enabled, false); assert.match(state.reason, /Partial revert/);
  assert.match(types.devTaskCompleteState(ctlTask({ status: "review", stage: "review", specs: [doneSpec("a")], revert: partial })).reason, /Partial revert/);
});

test("final review status for the card row", () => {
  assert.equal(types.devTaskFinalReviewStatus(ctlTask({})), null);
  // Not shown before every spec merged.
  assert.equal(types.devTaskFinalReviewStatus(finalTask({}, { specs: [ctlSpec("a", "implementing")] })), null);
  const waiting = types.devTaskFinalReviewStatus(finalTask({}));
  assert.equal(waiting.label, "Pending review"); assert.equal(waiting.status, "idle"); assert.equal(waiting.round, null);
  const running = types.devTaskFinalReviewStatus(finalTask({ rounds: [round(1, "fix_then_complete")], job: runningJob }));
  assert.equal(running.label, "Reviewing"); assert.equal(running.status, "running");
  const passed = types.devTaskFinalReviewStatus(finalTask({ rounds: [round(1, "fix_then_complete"), round(2, "can_complete")] }));
  assert.equal(passed.label, "Passed"); assert.equal(passed.status, "completed"); assert.match(passed.round, /Round 2/); assert.match(passed.round, /cycle attempt 2/);
  const failed = types.devTaskFinalReviewStatus(finalTask({ rounds: [round(1, "fix_then_complete", { counts: counts(1, 2, 0) })] }));
  assert.equal(failed.label, "Failed (3 issues)"); assert.equal(failed.status, "failed"); assert.equal(failed.issues, 3);
  const accepted = types.devTaskFinalReviewStatus(finalTask({ rounds: [round(1, "cannot_complete")], acceptedBy: "user", acceptedHead: HEAD }));
  assert.equal(accepted.label, "Accepted by you"); assert.equal(accepted.status, "completed");
  // A new cycle (after a revision) starts over at 待审 even with older rounds.
  assert.equal(types.devTaskFinalReviewStatus(finalTask({ cycleStart: 2, rounds: [round(1, "can_complete")] })).label, "Pending review");
  assert.equal(types.devTaskFinalVerdictLabel("fix_then_complete"), "Fix before completion");
  assert.equal(types.devTaskFinalVerdictLabel("can_complete"), "Ready to complete");
});

test("wait items: a blocked final review asks the user", () => {
  const blocked = finalTask({ rounds: [round(1, "cannot_complete")], blockedReason: "整体审查结论：不可完成（第 1 轮）" }, { status: "blocked" });
  const items = types.devTaskWaitItems(blocked);
  assert.deepEqual(items.map((item) => item.kind), ["final-review"]);
  assert.match(items[0].text, /Final review failed/);
  assert.match(items[0].text, /Cannot complete/);
  assert.deepEqual(types.devTaskWaitItems(finalTask({ rounds: [round(1, "can_complete")] })), []);
  // An ended task drops it.
  assert.deepEqual(types.devTaskWaitItems({ ...blocked, status: "cancelled" }), []);
});

test("spec kind badges and the docs spec's dependency", () => {
  assert.equal(types.devTaskSpecKindBadge({ kind: "docs" }), "Docs");
  assert.equal(types.devTaskSpecKindBadge({ kind: "fix" }), "Fix");
  assert.equal(types.devTaskSpecKindBadge({ kind: "code" }), null);
  assert.equal(types.devTaskSpecKindBadge({}), null);
  assert.equal(types.devTaskSpecDependencyText({ kind: "docs", dependsOn: ["a", "b"] }), "Depends on all code specs (a, b)");
  assert.equal(types.devTaskSpecDependencyText({ kind: "fix", dependsOn: ["a"] }), "Dependencies a");
  assert.equal(types.devTaskSpecDependencyText({ dependsOn: [] }), null);
});

test("roles: five lines, the final reviewer suggests the strongest model", () => {
  const lines = types.devTaskRoleLines({ author: { provider: "p", model: "m", thinkingLevel: "high" } });
  assert.equal(lines.length, 5);
  assert.equal(lines[0], "Plan author · p/m · high");
  assert.equal(lines[4], "Final review · Main chat model (Strongest model recommended)");
  assert.equal(types.devTaskRoleHint("finalReviewer"), "Strongest model recommended");
  assert.equal(types.devTaskRoleHint("author"), null);
  // The same-model warning compares only author and reviewer.
  const same = { provider: "p", model: "m", thinkingLevel: "high" };
  assert.equal(types.devTaskSameModelWarning({ author: null, reviewer: { provider: "q", model: "n", thinkingLevel: "low" }, finalReviewer: same }, same), null);
});

test("rulings warning, summary text, decision labels and acceptance reasons", () => {
  assert.equal(types.devTaskRulingsWarningText(finalTask({})), null);
  const warning = types.devTaskRulingsWarningText(finalTask({}, { rulingsWarning: "rulings.json is not valid JSON" }));
  assert.match(warning, /rulings\.json is not valid JSON/);
  assert.match(warning, /dev-tasks\/t\/rulings\.json/);
  assert.match(warning, /restore access and record new decisions/);
  assert.equal(types.devTaskSummaryText({ summaryWritten: true }), "Summary written");
  assert.equal(types.devTaskSummaryText({ summaryWritten: false }), "Summary missing");
  assert.equal(types.devTaskDecisionLabel({ kind: "ruling", by: "user" }), "Your decision");
  assert.equal(types.devTaskDecisionLabel({ kind: "accept", by: "user" }), "You accepted the final review");
  assert.equal(types.devTaskDecisionLabel({ kind: "fix-spec", by: "agent" }), "Agent added a fix spec");
  assert.equal(types.devTaskDecisionLabel({ kind: "pause", by: "user" }), "You");
  assert.equal(types.devTaskDecisionLabel({ kind: "door", by: "agent" }), "Agent");
  assert.match(types.devTaskAcceptReasonError(""), /Enter a reason/);
  assert.match(types.devTaskAcceptReasonError("   "), /Enter a reason/);
  assert.match(types.devTaskAcceptReasonError("x".repeat(501)), /500/);
  assert.equal(types.devTaskAcceptReasonError("评审意见是风格问题"), null);
});

test("collapsed summary markers include the final review state and the summary", () => {
  assert.deepEqual(types.devTaskSummaryMarkers(ctlTask({ paused: { reason: "user", at: "x" } })), ["Paused"]);
  assert.deepEqual(types.devTaskSummaryMarkers(finalTask({ rounds: [round(1, "fix_then_complete", { counts: counts(0, 1, 0) })] })), ["Final review · Failed (1 issue)", "Summary missing"]);
  assert.deepEqual(types.devTaskSummaryMarkers(finalTask({ rounds: [round(1, "can_complete")] }, { summaryWritten: true })), ["Final review · Passed", "Summary written"]);
});

test("devTaskDockState enables 新任务 only for a chat without an open task, draft or setup in flight", () => {
  assert.deepEqual(types.devTaskDockState({ task: null, draft: null, writing: false }), { newEnabled: true, newReason: null, badge: 0 });
  assert.deepEqual(types.devTaskDockState({ task: null, draft: null, writing: true }), { newEnabled: false, newReason: "Preparing task tools…", badge: 0 });
  const task = ctlTask({ title: "登录重构", checks: {}, specs: [ctlSpec("a", "implementing")] });
  assert.deepEqual(types.devTaskDockState({ task, draft: null, drafts: [], writing: false }),
    { newEnabled: false, newReason: "This chat already has an active task “登录重构”", header: { title: "登录重构", stage: "Implementation" }, badge: 0 });
  for (const [state, stage, badge] of [["planning", "Plan review", 0], ["reviewing", "Plan review", 0], ["awaiting_confirmation", "Confirmation", 1]]) {
    const result = types.devTaskDockState({ task: null, draft: { schemaVersion: 1, state, title: "草稿 A" }, writing: true });
    assert.equal(result.newEnabled, false);
    assert.equal(result.newReason, "This chat already has an active task “草稿 A”");
    assert.deepEqual(result.header, { title: "草稿 A", stage });
    assert.equal(result.badge, badge, state);
  }
  // The task wins over a draft (devTasksForPiChat never returns both, but the dock stays deterministic).
  assert.equal(types.devTaskDockState({ task, draft: { schemaVersion: 1, state: "planning", title: "B" }, writing: false }).header.title, "登录重构");
});

test("devTaskDockState's badge counts the task's 等你处理 items, like the card", () => {
  const waiting = ctlTask({ title: "等你", checks: null, paused: { reason: "budget", at: "x" }, usage: usage(300),
    specs: [ctlSpec("a", "awaiting_approval"), ctlSpec("b", "blocked", { blockedReason: "基线失败" }), ctlSpec("c", "implementing")] });
  const state = types.devTaskDockState({ task: waiting, draft: null, drafts: [], writing: false });
  assert.equal(state.badge, types.devTaskWaitItems(waiting, []).length);
  assert.ok(state.badge >= 3, `badge ${state.badge}`);
});

test("devTaskDockState follows devTasksForPiChat: only this Pi chat's open records disable 新任务", () => {
  const main = (id, engine = "pi") => ({ engine, id });
  const list = {
    tasks: [
      { ...ctlTask({ title: "Done", checks: {}, specs: [] }), id: "t-done", status: "completed", stage: "done", mainSession: main("s1") },
      { ...ctlTask({ title: "Other", checks: {}, specs: [] }), id: "t-other", mainSession: main("s2") },
    ],
    drafts: [
      { schemaVersion: 1, id: "d-confirmed", title: "Confirmed", state: "confirmed", mainSession: main("s1"), updatedAt: "2026-01-01" },
      { schemaVersion: 1, id: "d-codex", title: "Codex", state: "planning", mainSession: main("s1", "codex"), updatedAt: "2026-01-01" },
    ],
  };
  const dock = (session) => types.devTaskDockState({ ...types.devTasksForPiChat(list, session), drafts: list.drafts, writing: false });
  assert.equal(dock("s1").newEnabled, true);
  assert.equal(dock("s2").newReason, "This chat already has an active task “Other”");
  assert.equal(dock(null).newEnabled, true);
});

test("devTaskFlowNodes shows where a draft and a task are in the flow", () => {
  const states = (record) => Object.fromEntries(types.devTaskFlowNodes(record).map((node) => [node.id, node.state]));
  assert.deepEqual(Object.values(states({ schemaVersion: 1, state: "aligning" })), ["now", ...Array(9).fill("todo")]);
  const reviewing = states({ schemaVersion: 1, state: "reviewing" });
  assert.equal(reviewing.plan, "done");
  assert.equal(reviewing["plan-review"], "now");
  assert.equal(reviewing.implement, "todo");
  const task = states({ schemaVersion: 2, stage: "implementation", specs: [{ status: "implementing" }, { status: "reviewing" }, { status: "merged" }] });
  assert.equal(task.confirm, "done");
  assert.equal(task.implement, "now");
  assert.equal(task["code-review"], "now");
  assert.equal(task.merge, "todo");
  assert.equal(states({ schemaVersion: 2, stage: "review", specs: [{ status: "merged" }] })["final-review"], "now");
  assert.ok(Object.values(states({ schemaVersion: 2, stage: "done", specs: [] })).every((state) => state === "done"));
  const roleNodes = types.devTaskFlowNodes({ schemaVersion: 1, state: "aligning" }).filter((node) => node.role).map((node) => node.role);
  assert.deepEqual(roleNodes, ["author", "reviewer", "implementer", "codeReviewer", "finalReviewer"]);
});

test("devTaskRoleChipText names the model or the main chat", () => {
  const nameOf = (value) => value.model;
  assert.equal(types.devTaskRoleChipText({ provider: "p", model: "m", thinkingLevel: "high" }, null, nameOf), "m · high");
  assert.equal(types.devTaskRoleChipText(null, "GPT", nameOf), "Main chat (GPT)");
  assert.equal(types.devTaskRoleChipText(undefined, null, nameOf), "Use main chat");
});

test("after a confirmation the main chat is woken by the server when auto-advance is on and the task is not paused", () => {
  assert.equal(types.devTaskAfterConfirm({ autoAdvance: true, paused: null }), "woken");
  assert.equal(types.devTaskAfterConfirm({ autoAdvance: true, paused: { reason: "revision" } }), "prompt", "a paused task is not woken: the prompt is prepared instead");
  assert.equal(types.devTaskAfterConfirm({ autoAdvance: false, paused: null }), "prompt");
  assert.equal(types.devTaskAfterConfirm({}), "prompt");
});

test("wait item keys stay unique even when a spec is named like a built-in item", () => {
  const task = ctlTask({ checks: undefined, paused: { reason: "budget", at: "x" }, usage: { calls: 300, cost: 0, byRole: {} }, specs: [ctlSpec("checks", "blocked"), ctlSpec("budget", "awaiting_approval")] });
  const keys = types.devTaskWaitItems(task).map((item) => item.key);
  assert.equal(new Set(keys).size, keys.length, keys.join(","));
});
