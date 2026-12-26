import assert from "node:assert/strict";
import test from "node:test";
import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { createJiti } from "jiti";

// Dev-task notifications go through the real notification log (temporary file from server/test-env.cjs);
// no push subscription exists, so nothing is ever sent.
const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const { notifyTaskChange, notifyDraftChange, _resetNotifyForTests } = await jiti.import("./dev-tasks-notify.ts");
const require = createRequire(import.meta.url);
const log = require("../server/notifications.cjs");

const CHAT = "chat-1";
const spec = (id, status, extra = {}) => ({ id, title: `Spec ${id}`, status, ...extra });
const task = (specs, extra = {}) => ({ id: "t1", title: "我的任务", status: "in_progress", mainSession: { engine: "pi", id: CHAT }, paused: null, specs, ...extra });
const opts = { cwd: "/tmp/p" };
const mine = () => log.list().filter((entry) => entry.targetId === CHAT);
function fresh() { rmSync(process.env.PI_WEB_NOTIFICATIONS_FILE, { force: true }); log._resetForTests(); _resetNotifyForTests(); }

test("awaiting_approval notifies approval; blocked/conflict/review_failed/interrupted notify failed", () => {
  fresh();
  const before = task([spec("a", "reviewing"), spec("b", "implementing"), spec("c", "implementing"), spec("d", "implementing"), spec("e", "implementing")]);
  const after = task([spec("a", "awaiting_approval"), spec("b", "blocked", { blockedReason: "检查命令缺失" }), spec("c", "conflict"), spec("d", "review_failed"), spec("e", "interrupted")]);
  notifyTaskChange(before, after, opts);
  const entries = mine();
  assert.equal(entries.length, 5);
  const byEvent = (event) => entries.filter((entry) => entry.event === event).length;
  assert.equal(byEvent("approval"), 1);
  assert.equal(byEvent("failed"), 4);
  assert.ok(entries.every((entry) => entry.kind === "pi" && entry.title === "我的任务" && entry.cwd === "/tmp/p" && !entry.replyPending));
  assert.ok(entries.some((entry) => entry.detail.includes("Spec a")));
  assert.ok(entries.some((entry) => entry.detail.includes("检查命令缺失")));
});

test("a merged spec dropped by a revision asks the user about reverting; unmerged or reverted ones do not", () => {
  fresh();
  const merge = { commitSha: "a".repeat(40) };
  const before = task([spec("a", "merged", { merge }), spec("b", "implementing"), spec("c", "merged", { merge })]);
  const after = task([spec("a", "dropped", { merge }), spec("b", "dropped"), spec("c", "dropped", { merge })], { revert: { commits: [{ specId: "c", sha: merge.commitSha, revertSha: "b".repeat(40) }] } });
  notifyTaskChange(before, after, opts);
  const entries = mine();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].event, "approval");
  assert.match(entries[0].detail, /Spec a.*revert/);
});

test("states that were not entered do not notify, and repeats are deduped", () => {
  fresh();
  const blocked = task([spec("a", "blocked")]);
  notifyTaskChange(blocked, blocked, opts);
  assert.equal(mine().length, 0);
  notifyTaskChange(null, blocked, opts);
  notifyTaskChange(null, blocked, opts);
  notifyTaskChange(task([spec("a", "implementing")]), blocked, opts);
  assert.equal(mine().length, 1);
});

test("leaving and re-entering a state notifies again", () => {
  fresh();
  const running = task([spec("a", "implementing")]), blocked = task([spec("a", "blocked")]);
  notifyTaskChange(running, blocked, opts);
  notifyTaskChange(blocked, running, opts);
  notifyTaskChange(running, blocked, opts);
  assert.equal(mine().length, 2);
});

test("task level: budget pause is approval, entering review is completed", () => {
  fresh();
  notifyTaskChange(task([]), task([], { paused: { reason: "budget", at: "x" } }), opts);
  notifyTaskChange(task([]), task([], { paused: { reason: "user", at: "x" } }), opts);
  notifyTaskChange(task([]), task([], { status: "review" }), opts);
  const entries = mine();
  assert.deepEqual(entries.map((entry) => entry.event).sort(), ["approval", "completed"]);
  assert.ok(entries.find((entry) => entry.event === "approval").detail.includes("Budget"));
});

test("a draft entering awaiting_confirmation notifies approval once", () => {
  fresh();
  const draft = (state) => ({ id: "d1", title: "草稿", state, mainSession: { engine: "pi", id: CHAT } });
  notifyDraftChange(draft("reviewing"), draft("awaiting_confirmation"), opts);
  notifyDraftChange(draft("reviewing"), draft("awaiting_confirmation"), opts);
  notifyDraftChange(draft("awaiting_confirmation"), draft("awaiting_confirmation"), opts);
  assert.equal(mine().length, 1);
  assert.equal(mine()[0].event, "approval");
  assert.equal(mine()[0].title, "草稿");
});

test("a notification failure never throws", () => {
  fresh();
  assert.doesNotThrow(() => notifyTaskChange(null, { id: "x" }, opts));
  assert.doesNotThrow(() => notifyDraftChange(null, null, opts));
});

test("the dedupe map stays bounded", () => {
  fresh();
  for (let index = 0; index < 2100; index++) notifyTaskChange(null, { ...task([spec("a", "blocked")]), id: `t${index}` }, opts);
  assert.ok(globalThis.__devTasksNotified.size <= 2000);
});

test("only Pi main chats notify", () => {
  fresh();
  const codex = (extra) => ({ ...task([spec("a", "blocked")]), mainSession: { engine: "codex", id: CHAT }, ...extra });
  notifyTaskChange(null, codex(), opts);
  notifyDraftChange(null, { id: "d9", title: "d", state: "awaiting_confirmation", mainSession: { engine: "codex", id: CHAT } }, opts);
  assert.equal(mine().length, 0);
});

test("a failing notification log does not break the caller", () => {
  fresh();
  const original = log.add;
  let attempts = 0;
  log.add = () => { attempts++; throw new Error("disk full"); };
  try {
    assert.doesNotThrow(() => notifyTaskChange(task([spec("a", "implementing")]), task([spec("a", "blocked")]), opts));
    assert.doesNotThrow(() => notifyDraftChange(null, { id: "d8", title: "d", state: "awaiting_confirmation", mainSession: { engine: "pi", id: CHAT } }, opts));
  } finally { log.add = original; }
  assert.equal(attempts, 2);
});

test("dev-task notices keep time order, are marked, and do not clear a reply hint", () => {
  fresh();
  log.add({ kind: "pi", event: "completed", targetId: CHAT, cwd: "/tmp/p", title: "chat", detail: "要继续吗？", replyPending: true });
  notifyTaskChange(task([spec("a", "implementing")]), task([spec("a", "blocked")]), opts);
  const entries = mine(); // newest first
  assert.equal(entries[0].source, "dev-task");
  assert.equal(entries[1].replyPending, true);
  assert.equal(entries[1].source, undefined);
  // An ordinary run notification still clears the hint.
  log.add({ kind: "pi", event: "completed", targetId: CHAT, cwd: "/tmp/p", title: "chat" });
  assert.equal(mine().find((entry) => entry.detail === "要继续吗？").replyPending, false);
});

test("the wake hold looks past dev-task notices to the chat's own latest entry", async () => {
  fresh();
  const { replyPendingIn } = await jiti.import("./dev-tasks-wake.ts");
  log.add({ kind: "pi", event: "completed", targetId: CHAT, cwd: "/tmp/p", title: "chat", detail: "要继续吗？", replyPending: true });
  notifyTaskChange(task([spec("a", "implementing")]), task([spec("a", "blocked")]), opts);
  assert.equal(replyPendingIn(log.list(), CHAT), true);
  log.add({ kind: "pi", event: "completed", targetId: CHAT, cwd: "/tmp/p", title: "chat" });
  assert.equal(replyPendingIn(log.list(), CHAT), false);
});

test("budget crossing during a usage flush notifies once", async () => {
  fresh();
  const { recordTaskUsage, flushDevTaskUsage } = await jiti.import("./dev-tasks-usage.ts");
  const before = task([], { id: "tb" });
  const after = task([], { id: "tb", paused: { reason: "budget", at: "x" } });
  const core = { list: () => ({ tasks: [] }), show: () => before, addUsage: () => after };
  recordTaskUsage(core, { cwd: "/tmp/p", taskId: "tb", role: "implementer" }, { cost: { total: 1 } });
  flushDevTaskUsage();
  recordTaskUsage({ ...core, show: () => after }, { cwd: "/tmp/p", taskId: "tb", role: "implementer" }, { cost: { total: 1 } });
  flushDevTaskUsage();
  const entries = mine();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].event, "approval");
  assert.ok(entries[0].detail.includes("Budget"));
});

test("a dev-task notice leaves older entries of the chat unread and unchanged", () => {
  fresh();
  log.add({ kind: "pi", event: "completed", targetId: CHAT, cwd: "/tmp/p", title: "chat" });
  notifyTaskChange(task([spec("a", "implementing")]), task([spec("a", "blocked")]), opts);
  const [, own] = mine();
  assert.equal(own.read, false);
});

test("latestPiNotice skips dev-task notices", async () => {
  const { latestPiNotice } = await jiti.import("./pi-notification.ts");
  const list = [
    { kind: "pi", targetId: CHAT, source: "dev-task", id: "3" },
    { kind: "pi", targetId: "other", id: "2" },
    { kind: "pi", targetId: CHAT, replyPending: true, id: "1" },
  ];
  assert.equal(latestPiNotice(list, CHAT).id, "1");
  assert.equal(latestPiNotice([list[0]], CHAT), undefined);
  assert.equal(latestPiNotice(null, CHAT), undefined);
});

test("the real core exposes show for the usage module", () => {
  assert.equal(typeof require("../server/dev-tasks/index.cjs").show, "function");
});

test("a hands-off task does not ask for approval or completion; failures still notify", () => {
  fresh();
  const before = task([spec("a", "reviewing"), spec("b", "implementing")], { autonomy: "hands-off" });
  notifyTaskChange(before, task([spec("a", "awaiting_approval"), spec("b", "blocked", { blockedReason: "x" })], { autonomy: "hands-off" }), opts);
  assert.deepEqual(mine().map((entry) => entry.event), ["failed"]);
  fresh();
  notifyTaskChange(task([spec("a", "merged")], { autonomy: "hands-off", status: "in_progress" }), task([spec("a", "merged")], { autonomy: "hands-off", status: "review" }), opts);
  assert.equal(mine().length, 0);
});
