import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { chatActivity, botInbox, unreadFailure } = await jiti.import("./bot-activity.ts");
const { botStatus } = await jiti.import("./bot-types.ts");

const bot = {
  id: "owner",
  paused: false,
  grants: [],
  works: [
    { id: "ask", chatId: "old", status: "waiting_user", ask: { text: "Permission" } },
    { id: "run", chatId: "old", status: "running" },
    { id: "deliver", chatId: "old", status: "done", worktree: {}, change: { files: 1 } },
    { id: "failed", chatId: "old", status: "failed", endedAt: 10 },
  ],
  questions: [{ id: "q", engine: "codex", chatId: "new", delivery: { workId: "deliver" } }],
};

test("only the owning engine and conversation need input, while running rows stay visible", () => {
  for (const id of [null, "other", "new"]) {
    const scoped = chatActivity(bot, id, "pi");
    assert.deepEqual(
      scoped.works.map((w) => w.id),
      ["run"],
    );
    assert.equal(botStatus(scoped).state, "working");
  }
  assert.equal(botStatus(chatActivity(bot, "new", "codex")).waiting, 1);
  assert.equal(botStatus(chatActivity(bot, "old", "pi")).text, "1 needs you · 1 running");
  assert.equal(botStatus(bot).waiting, 2);
});

test("an approval replaces the review row and a new failure stays visible after acknowledging the old one", () => {
  const inbox = botInbox([bot]);
  assert.deepEqual(
    inbox.map((i) => i.id),
    ["q", "ask", "run", "failed"],
  );
  assert.equal(inbox[0].chatId, "new");
  assert.equal(inbox[0].engine, "codex");
  const failure = bot.works.at(-1);
  assert.ok(unreadFailure(failure));
  assert.equal(unreadFailure({ ...failure, archivedRun: 10 }), false);
  assert.equal(unreadFailure({ ...failure, seenFailureAt: 10 }), false);
  assert.ok(unreadFailure({ ...failure, seenFailureAt: 10, endedAt: 11 }));
});

test("only an active matching report defers the failure and never hides explicit approvals", async () => {
  const { trackBotReports, visibleWork } = await jiti.import("./bot-triage.ts");
  const work = { ...bot.works.at(-1), reportPending: true, worktree: {}, change: { files: 1 } };
  const entries = [{ sessionId: "old", taskId: work.id, reasons: ["failed 10"] }];
  let updates = 0;
  const finish = trackBotReports(entries, () => updates++);
  const works = visibleWork([work], false);
  assert.equal(works[0].triaging, true);
  assert.deepEqual(botInbox([{ ...bot, works, questions: [] }]), []);
  const questions = [{ ...bot.questions[0], delivery: { workId: work.id } }];
  assert.equal(botInbox([{ ...bot, works, questions }])[0].group, "waiting");
  assert.equal(visibleWork([work], true)[0].triaging, undefined);
  assert.equal(visibleWork([{ ...work, endedAt: 11 }], false)[0].triaging, undefined);
  assert.equal(visibleWork([{ ...work, chatId: "new" }], false)[0].triaging, undefined);
  finish();
  assert.equal(updates, 2);
  assert.equal(visibleWork([work], false)[0].triaging, undefined);
  assert.equal(work.triaging, undefined);
});

test("a goal waits for all recipients, keeps failed outcomes and isolates similar names in other chats", async () => {
  const { goalGroups } = await jiti.import("./bot-goals.ts");
  const work = [{ goal: "release", id: "one", title: "api", status: "done", result: "api ok", chatId: "chat" }];
  const job = {
    goal: "release",
    id: "two",
    status: "running",
    from: { sessionId: "chat", engine: "pi" },
    result: "pending",
  };
  const other = { ...job, from: { sessionId: "different", engine: "pi" }, status: "done", result: "private" };
  const tasks = [
    { name: "tester", job },
    { name: "other", job: other },
  ];
  const current = () => goalGroups(work, tasks)[0];
  assert.equal(current().summary, undefined);
  assert.equal(current().done, 1);
  job.status = "failed";
  job.error = "offline";
  assert.equal(current().failed, 1);
  assert.match(current().summary, /api ok[\s\S]*offline/);
  assert.doesNotMatch(current().summary, /private|pending/);
});
