import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { notificationAge, notificationOpenWorkspace, notificationTarget, notificationWorkspace, unreadNotificationsForTab } = await jiti.import("./activity-notifications.ts");
const { piRunOutcome, piSessionTitle, piReplyRequest } = await jiti.import("./pi-notification.ts");

test("explicit final questions get a reply hint, separate from failures and ordinary completion", () => {
  for (const text of ["要我现在把第 1、3 两项改好吗？改完我会补上单元测试。", "你确认这个方案后，我再开始实施。", "你选哪种？", "Would you like me to deploy this change?"]) {
    const messages = [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] }];
    assert.equal(piReplyRequest(messages), text);
    assert.deepEqual(piRunOutcome(messages), { event: "completed", detail: text, replyPending: true });
    assert.equal(piReplyRequest([...messages, { role: "user", content: "ok" }]), null);
  }
  for (const text of ["部署和验证已经完成。", "服务是否正常？检查结果：正常。", "无需确认，已经完成。", "这次不需要我再操作了，已经完成。", '```text\nShould I deploy this?\n```', "> 你选哪种？\n\n以上是旧问题。"])
    assert.equal(piReplyRequest([{ role: "assistant", stopReason: "stop", content: text }]), null);
  assert.equal(piReplyRequest([{ role: "assistant", stopReason: "toolUse", content: "要我继续吗？" }]), null);
  const choices = "1. **要不要 push**？\n\n2. **要不要重建**？";
  assert.equal(piReplyRequest([{ role: "assistant", stopReason: "stop", content: choices }]), choices);
});

test("a progress report about a future decision is ordinary completion, even if the last paragraph is missing", () => {
  const plan = [
    "接下来：",
    "1. 两个做完后，我分别核对，再请你确认合并。",
    "2. 然后做项目的三处改动。",
    "3. 部署到测试环境，再完整测一遍。",
  ].join("\n");
  for (const content of [
    plan, plan + "\n\n现在不需要你操作，可以继续试玩。",
    "两个做完后，请你确认合并。", "我检查后再请你确认合并。", "都通过后再请你确认合并，不会直接上线。",
    "我会安排独立审查，届时请你确认。", "测试结束后，我会请你确认。",
    "下一步会请你选择版本。", "我稍后会等你确认。", "合并前我会再请你确认。",
    "不需要等你确认，我会继续测试。", "现在不用你确认，之后我会发报告。",
    "请确认合并。\n\n更新：现在不需要你操作，可以继续试玩。",
    "已收到你的回复。无需再次确认。", "无需确认。为什么？流程已经结束。",
    "通知里会显示「请你确认」。", "按钮文案是 `请确认`。",
    "I'll ask you to confirm after the checks. No action required.",
    "Please confirm.\n\nUpdate: no reply needed.",
  ]) {
    const messages = [{ role: "assistant", stopReason: "stop", content }];
    assert.equal(piReplyRequest(messages), null, content);
    assert.deepEqual(piRunOutcome(messages), { event: "completed" });
  }
});

test("a current decision still gets a reminder alongside unrelated progress", () => {
  for (const request of [
    "请你确认合并。", "请确认合并。不需要你操作服务器。", "等你确认后我再合并。", "现在需要你确认是否发布。",
    "验证已通过，现在请确认。", "请告诉我目标分支。",
    "要不要合并？", "Should I merge now?", "Please choose the target branch.",
  ]) {
    const messages = [{ role: "assistant", stopReason: "stop", content: [
      { type: "text", text: "我核对后再请你确认另一个任务。现在不需要你操作。" },
      { type: "text", text: request },
    ] }];
    assert.equal(piReplyRequest(messages), request);
    assert.deepEqual(piRunOutcome(messages), { event: "completed", detail: request, replyPending: true });
  }
});

const workspaces = [
  { id: "/repo/a", projectRoot: "/repo/a", cwd: "/repo/a", label: "a", sessionId: null, lastActive: 1 },
  { id: "/repo/a/wt", projectRoot: "/repo/a", cwd: "/repo/a/wt", label: "a/wt", sessionId: null, lastActive: 0 },
];
const notification = (extra = {}) => ({ id: "n", kind: "codex", event: "completed", targetId: "t", cwd: "/repo/a", title: "Chat", createdAt: 0, read: false, ...extra });

test("a notification belongs to its cwd's workspace, else its project root's", () => {
  assert.equal(notificationWorkspace(notification({ cwd: "/repo/a/wt" }), workspaces).id, "/repo/a/wt");
  assert.equal(notificationWorkspace(notification({ cwd: "/repo/a/other", projectRoot: "/repo/a" }), workspaces).id, "/repo/a");
  assert.equal(notificationWorkspace(notification({ cwd: "/elsewhere" }), workspaces), null);
});

test("a notification opens its open workspace, or reopens its closed project", () => {
  assert.deepEqual(notificationOpenWorkspace(notification({ cwd: "/repo/a/wt" }), workspaces), { workspace: workspaces[1], closed: false });
  const closed = notificationOpenWorkspace(notification({ cwd: "/repo/b/wt", projectRoot: "/repo/b" }), workspaces);
  assert.equal(closed.closed, true);
  assert.deepEqual({ ...closed.workspace, lastActive: 0 }, { id: "/repo/b", projectRoot: "/repo/b", cwd: "/repo/b/wt", label: "b", sessionId: null, lastActive: 0 });
  // Without a project root the cwd is the project.
  const bare = notificationOpenWorkspace(notification({ cwd: "/elsewhere/x" }), workspaces).workspace;
  assert.deepEqual([bare.id, bare.projectRoot, bare.cwd, bare.label], ["/elsewhere/x", "/elsewhere/x", "/elsewhere/x", "x"]);
});

test("notification targets open the session, terminal or chat", () => {
  assert.deepEqual(notificationTarget(notification({ kind: "terminal" })), { kind: "terminal", id: "t", cwd: "/repo/a" });
  const pi = notificationTarget(notification({ kind: "pi", path: "/s/t.jsonl", projectRoot: "/repo" }));
  assert.equal(pi.kind, "pi");
  assert.deepEqual([pi.session.path, pi.session.id, pi.session.cwd, pi.session.projectRoot, pi.session.firstMessage], ["/s/t.jsonl", "t", "/repo/a", "/repo", "Chat"]);
});

test("notification ages are short relative times", () => {
  const now = 10 * 24 * 60 * 60 * 1000;
  assert.equal(notificationAge(now - 30_000, now), "just now");
  assert.equal(notificationAge(now - 5 * 60_000, now), "5m ago");
  assert.equal(notificationAge(now - 3 * 60 * 60_000, now), "3h ago");
  assert.equal(notificationAge(now - 2 * 24 * 60 * 60_000, now), "2d ago");
  assert.equal(notificationAge(now + 60_000, now), "just now");
});

test("a Pi run is completed, failed with its error, or skipped when aborted", () => {
  assert.deepEqual(piRunOutcome([{ role: "user" }, { role: "assistant", stopReason: "stop" }]), { event: "completed" });
  assert.deepEqual(piRunOutcome([{ role: "assistant", stopReason: "error", errorMessage: "429 rate limited" }]), { event: "failed", detail: "429 rate limited" });
  assert.deepEqual(piRunOutcome([{ role: "assistant", stopReason: "error" }]), { event: "failed", detail: "The model request failed" });
  assert.equal(piRunOutcome([{ role: "assistant", stopReason: "aborted" }, { role: "user" }]), null);
  assert.deepEqual(piRunOutcome(undefined), { event: "completed" });
});

test("a Pi session title is its name, else its first user message", () => {
  const entries = [
    { type: "session" },
    { type: "message", message: { role: "assistant", content: "hi" } },
    { type: "message", message: { role: "user", content: [{ type: "image" }, { type: "text", text: " Fix\n the build " }] } },
  ];
  assert.equal(piSessionTitle(" Release ", entries), "Release");
  assert.equal(piSessionTitle(undefined, entries), "Fix the build");
  assert.equal(piSessionTitle("", []), "Pi session");
});

test("a tab's unread notifications are those about the chat, terminal or Pi session it shows", () => {
  const log = [
    notification({ id: "codex", targetId: "thread" }),
    notification({ id: "codex-read", targetId: "thread", read: true }),
    notification({ id: "claude", kind: "claude", targetId: "session" }),
    notification({ id: "terminal", kind: "terminal", targetId: "term" }),
    notification({ id: "pi", kind: "pi", targetId: "pi-session" }),
  ];
  assert.deepEqual(unreadNotificationsForTab(log, { id: "c", label: "", kind: "codex-chat", sourceSessionId: "thread" }, null), ["codex"]);
  assert.deepEqual(unreadNotificationsForTab(log, { id: "c", label: "", kind: "codex-chat", terminalId: "term" }, null), ["terminal"]);
  assert.deepEqual(unreadNotificationsForTab(log, { id: "c", label: "", kind: "claude-chat", sourceSessionId: "session" }, null), ["claude"]);
  assert.deepEqual(unreadNotificationsForTab(log, { id: "c", label: "", kind: "claude-chat", sourceSessionId: "thread" }, null), []);
  assert.deepEqual(unreadNotificationsForTab(log, { id: "t", label: "", kind: "terminal", terminalId: "term" }, null), ["terminal"]);
  assert.deepEqual(unreadNotificationsForTab(log, { id: "pi", label: "", kind: "pi" }, "pi-session"), ["pi"]);
  assert.deepEqual(unreadNotificationsForTab(log, { id: "pi", label: "", kind: "pi" }, "other"), []);
});

test("only a general withdrawal cancels a request for a different task", () => {
  const hint = content => piReplyRequest([{role:"assistant", stopReason:"stop", content}]);
  assert.equal(hint("Please confirm the rollout. No further action is needed."), null);
  assert.equal(hint("请确认是否发布。现在不需要你操作。"), null);
  for (const [request, other] of [
    ["A 项请你确认是否可以合并。", "B 项不需要你操作。"],
    ["Please confirm A.", "For B, no input is required."],
    ["Please confirm A.", "No action needed for B."],
  ]) {
    assert.equal(hint(request + "\n\n" + other), request);
    assert.ok(hint(request + " " + other));
  }
});
