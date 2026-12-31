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

test("a project whose chats are older than those of a busy one still has its latest", async () => {
  const row = (id, day, more) => ({ id, cwd: "/busy", modified: new Date(Date.UTC(2026, 0, day)).toISOString(), name: id, ...more });
  const { sessions } = await recentSessions({ async json(method, path) {
    if (path !== "/api/sessions") return { status: 200, body: { sessions: [] } };
    return { status: 200, body: { sessions: [
      ...Array.from({ length: 60 }, (_, index) => row("busy-" + index, 100 + index)),
      ...Array.from({ length: 5 }, (_, index) => row("quiet-" + index, 1 + index, { cwd: "/quiet/tree", projectRoot: "/quiet" })),
      row("work", 1, { cwd: "/idle", bot: { id: "b", name: "B" } }), row("bot", 200, { bot: { id: "b", name: "B" } }),
    ] } };
  } });
  assert.equal(sessions.filter(item => item.projectRoot === "/busy").length, 40);
  assert.deepEqual(sessions.filter(item => item.projectRoot === "/quiet").map(item => item.id), ["quiet-4"]);
  assert.equal(sessions[0].bot, true);
  assert.ok(!sessions.some(item => item.id === "work"));
});

test("every Bot has its latest chats, which do not count as the user's in projects", async () => {
  const lead = "/data/bots/lead-0a1b2c/workspace";
  const row = (id, day, cwd) => ({ id, cwd, modified: new Date(Date.UTC(2026, 0, day)).toISOString(), name: id, here: true });
  const { sessions } = await recentSessions({ async json(method, path) {
    return { status: 200, body: { sessions: path === "/api/sessions" ? [...Array.from({ length: 50 }, (_, index) => row("mine-" + index, 100 + index, "/repo")), ...Array.from({ length: 8 }, (_, index) => row("lead-" + index, 1 + index, lead))] : [] } };
  } });
  assert.deepEqual(sessions.filter((item) => item.projectRoot === lead).map((item) => item.id), ["lead-7", "lead-6", "lead-5", "lead-4", "lead-3"]);
});

test("one project's chats are read from it alone, without those a Bot started", async () => {
  const asked = [];
  const { sessions } = await recentSessions({ async json(method, path) {
    asked.push(path);
    if (path.includes("claude")) return { status: 200, body: { sessions: [] } };
    if (path !== "/api/sessions") return { status: 200, body: { sessions: [{ id: "c", cwd: "/repo", updatedAt: "2026-01-03", name: "Codex" }] } };
    return { status: 200, body: { sessions: [{ id: "a", cwd: "/repo", modified: "2026-01-02", name: "Mine" }, { id: "b", cwd: "/repo", modified: "2026-01-04", name: "Work", bot: { id: "x", name: "X" } }, { id: "o", cwd: "/other", modified: "2026-01-05", name: "Other" }] } };
  } }, "/repo");
  assert.deepEqual(sessions.map((row) => row.id), ["c", "a"]);
  assert.ok(asked.includes("/api/codex/sessions?limit=10&cwd=%2Frepo"));
});

test("many sessions from outside TianForge do not crowd out those of the user here", async () => {
  const row = (id, day, here) => ({ id, cwd: "/repo", modified: new Date(Date.UTC(2026, 0, day)).toISOString(), name: id, here });
  const { sessions } = await recentSessions({ async json(method, path) {
    return { status: 200, body: { sessions: path === "/api/sessions" ? [...Array.from({ length: 60 }, (_, index) => row("cli-" + index, 100 + index, false)), row("mine", 1, true)] : [] } };
  } });
  assert.equal(sessions.length, 41);
  assert.equal(sessions[0].outside, true);
  assert.equal(sessions.at(-1).id, "mine");
  assert.ok(!("outside" in sessions.at(-1)));
});
