import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { taskDecisionText, taskStatusMessage } = await createJiti(import.meta.url).import("./task-status-message.ts");

test("system messages from older nodes keep the round, exit code and log path", () => {
  assert.equal(taskStatusMessage("整体审查结论：不可完成（第 2 轮）"), "Cannot complete after round 2");
  assert.equal(taskStatusMessage("准备失败：baseline 检查退出码 3；日志：项目/log.txt"),
    "Preparation failed. baseline exited with code 3. Log at 项目/log.txt");
  assert.equal(taskStatusMessage("文档已被其他会话修改，请刷新后合并；当前草稿仍保留。"),
    "Document changed elsewhere. Refresh and merge the changes. Your draft is safe.");
});

test("decisions translate the system text only and leave free-form input intact", () => {
  assert.equal(taskDecisionText({ kind: "pause", detail: "用户暂停任务" }), "Paused the task");
  assert.equal(taskDecisionText({ kind: "ruling", detail: "用户暂停任务" }), "用户暂停任务");
  assert.equal(taskDecisionText({ kind: "accept", detail: "用户接受整体审查结果（重新接受，目标提交 abc123）：等下一轮再改" }),
    "Accepted again at abc123 — 等下一轮再改");
  assert.equal(taskStatusMessage("Unexpected output · 没有更多数据"), "Unexpected output · 没有更多数据");
});
