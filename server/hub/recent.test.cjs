/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict");
const test = require("node:test");
const { recentSessions } = require("./recent.cjs");

test("recent sessions only return display and routing data, with partial failures explicit", async () => {
  const { sessions, unavailable } = await recentSessions({ async json(method, path) {
    assert.equal(method, "GET");
    if (path.includes("claude")) throw new Error("offline");
    const row = { id: "s", cwd: "/repo", path: "/private", firstMessage: "Title\nBody" };
    return { status: 200, body: { sessions: path.includes("codex")
      ? [{ ...row, updatedAt: "2026-02-01", name: "Thread" }]
      : [null, { ...row, archived: true }, { ...row, modified: "2026-01-01" }] } };
  } });
  assert.deepEqual(unavailable, ["claude"]);
  assert.deepEqual(sessions.map(row => row.kind), ["codex", "pi"]);
  assert.deepEqual(sessions[1], { kind: "pi", title: "Title", cwd: "/repo", projectRoot: "/repo", id: "s", updatedAt: Date.parse("2026-01-01") });
});
