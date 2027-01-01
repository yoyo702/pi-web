/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const { isHere, noteHere } = require("../sessions-here.cjs");

const before = "2020-01-01T00:00:00Z", later = () => new Date(Date.now() + 60_000).toISOString();

test("a session of another program is not from here until the user goes on with it here", () => {
  const cli = { id: "11111111-1111-4111-8111-111111111111", cwd: "/repo", createdAt: later(), entrypoint: "sdk-cli" };
  assert.equal(isHere("claude", cli), false);
  noteHere(cli.id);
  assert.equal(isHere("claude", cli), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(process.env.PI_WEB_SESSIONS_HERE_FILE, "utf8")).ids, [cli.id]);
  for (const id of ["", null, {}, "x".repeat(200)]) noteHere(id);
  assert.equal(JSON.parse(fs.readFileSync(process.env.PI_WEB_SESSIONS_HERE_FILE, "utf8")).ids.length, 1);
});

test("those from before the list are told by what they say themselves", () => {
  assert.equal(isHere("pi", { id: "a", created: before }), true);
  assert.equal(isHere("pi", { id: "b", created: later() }), false);
  assert.equal(isHere("claude", { id: "c", createdAt: before, entrypoint: "sdk-cli" }), true);
  assert.equal(isHere("claude", { id: "d", createdAt: before, entrypoint: "cli" }), false);
  assert.equal(isHere("codex", { id: "e", createdAt: later(), originator: "pi-web" }), true);
  assert.equal(isHere("codex", { id: "f", createdAt: before, originator: "Codex Desktop" }), false);
  assert.equal(isHere("codex", { id: "g", cwd: "/repo", createdAt: before, originator: "codex-tui" }), false);
});

test("a damaged list is kept aside, and an unwritable one is tried again only after a while", (t) => {
  const file = process.env.PI_WEB_SESSIONS_HERE_FILE, dir = require("node:path").dirname(file);
  noteHere("kept");
  fs.writeFileSync(file, "{");
  noteHere("after");
  assert.ok(fs.readdirSync(dir).some((name) => name.startsWith("sessions-here.json.damaged-")), "the damaged file is left as it was");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).ids.slice(-2), ["kept", "after"], "what was known in memory is written again");

  const warnings = t.mock.method(console, "warn", () => {});
  process.env.PI_WEB_SESSIONS_HERE_FILE = "/dev/null/no/list.json";
  t.after(() => { process.env.PI_WEB_SESSIONS_HERE_FILE = file; });
  for (let index = 0; index < 50; index++) { noteHere(`s${index}`); isHere("pi", { id: `s${index}`, created: later() }); }
  assert.ok(warnings.mock.callCount() <= 2, `warned ${warnings.mock.callCount()} times`);
  assert.equal(isHere("pi", { id: "s49", created: later() }), true, "it is still known in memory");
});
