/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

test("work a Bot handed out is told by its first message or its folder, also when the list does not know it", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-index-"));
  process.env.TIANFORGE_BOTS_DIR = dir;
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { withBot, noteBotSessions, visibility } = require("../bot-session-index.cjs");
  noteBotSessions({ id: "l7-000001", name: "L7" }, ["known"]);
  assert.deepEqual(withBot({ id: "known", cwd: "/repo" }).bot, { id: "l7-000001", name: "L7" });
  assert.deepEqual(withBot({ id: "a", cwd: "/repo", firstMessage: "【Bot 派活】Orchard QA：Review the protocol\\n\\nDetails" }).bot, { id: "", name: "Orchard QA" });
  assert.deepEqual(withBot({ id: "b", cwd: "/repo-worktrees/bot-w-4a147461", title: "Something" }).bot, { id: "", name: "Bot" });
  assert.equal(withBot({ id: "c", cwd: "/repo", firstMessage: "Fix the 【Bot 派活】 parser" }).bot, undefined);
  assert.equal(withBot({ id: "d", cwd: "/repo-worktrees/feature" }).bot, undefined);
  // One the user took over is theirs.
  visibility("a", "user");
  assert.equal(withBot({ id: "a", cwd: "/repo", firstMessage: "【Bot 派活】Orchard QA：x" }).bot, undefined);
});
