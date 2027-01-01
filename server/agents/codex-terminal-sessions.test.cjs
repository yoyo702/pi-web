/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-codex-terminal-"));
process.env.CODEX_HOME = home;
test.after(() => fs.rmSync(home, { recursive: true, force: true }));
const { threadsStartedIn } = require("./codex-sessions.cjs");

test("the sessions a Codex terminal began in its folder while it ran are found by their first line", () => {
  const dir = path.join(home, "sessions", "2026");
  fs.mkdirSync(dir, { recursive: true });
  const write = (name, payload) => fs.writeFileSync(path.join(dir, `${name}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id: name, cwd: "/repo", timestamp: "2026-05-01T10:05:00Z", originator: "codex-tui", ...payload } }) + "\n");
  write("11111111-1111-4111-8111-111111111111", {});
  write("22222222-2222-4222-8222-222222222222", { cwd: "/elsewhere" });
  write("33333333-3333-4333-8333-333333333333", { originator: "Codex Desktop" });
  write("44444444-4444-4444-8444-444444444444", { timestamp: "2026-05-01T12:00:00Z" });
  write("55555555-5555-4555-8555-555555555555", { source: { subagent: "review" } });
  assert.deepEqual(threadsStartedIn("/repo", Date.parse("2026-05-01T10:00:00Z"), Date.parse("2026-05-01T11:00:00Z")), ["11111111-1111-4111-8111-111111111111"]);
});
