import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const run = require("../server/dev-tasks/run.cjs");

const temp = (t) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-dev-tasks-run-"))); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const base = (dir, command, extra = {}) => ({ cwd: dir, command, kind: "test", taskId: "t1", specId: "s1", logDir: join(dir, "logs"), timeoutSeconds: 20, ...extra });

test("captures exit code and tail", async (t) => {
  const dir = temp(t);
  const result = await run.runCheck(base(dir, "echo hello; echo $DEV_TASKS_PORT >&2; exit 3"));
  assert.equal(result.exit, 3);
  assert.equal(result.timedOut, false);
  assert.match(result.tail, /hello/);
  assert.match(result.tail, new RegExp(String(result.env.DEV_TASKS_PORT)));
  assert.ok(existsSync(result.env.DEV_TASKS_TMP));
});

test("times out and kills the process group", async (t) => {
  const dir = temp(t);
  const started = Date.now();
  const result = await run.runCheck(base(dir, "sleep 30 & sleep 30", { timeoutSeconds: 0.3 }));
  assert.equal(result.timedOut, true);
  assert.ok(Date.now() - started < 10_000);
});

test("two keys get different ports and share the fixed dist dir", (t) => {
  const a = run.allocatePort("k-a");
  const b = run.allocatePort("k-b");
  t.after(() => { run.releasePort("k-a"); run.releasePort("k-b"); });
  assert.notEqual(a.port, b.port);
  assert.deepEqual([a.dist, b.dist], [".next-dev-tasks", ".next-dev-tasks"]);
  assert.ok(a.port >= 30200);
});

test("checks never inherit the server's Next/runtime settings", async (t) => {
  const dir = temp(t);
  const keys = ["NODE_ENV", "__NEXT_PRIVATE_X", "NEXT_RUNTIME", "PI_WEB_RUNTIME_PORT", "PI_WEB_INTERNAL_TOKEN", "PI_WEB_E2E_KEEP", "DEV_TASKS_KEEP"];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  t.after(() => { for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; } });
  for (const key of keys) process.env[key] = "set";
  const result = await run.runCheck(base(dir, `node -e "console.log(JSON.stringify(process.env))"`));
  const env = JSON.parse(readFileSync(result.logFile, "utf8"));
  for (const key of ["NODE_ENV", "__NEXT_PRIVATE_X", "NEXT_RUNTIME", "PI_WEB_RUNTIME_PORT", "PI_WEB_INTERNAL_TOKEN"]) assert.equal(env[key], undefined, key);
  assert.deepEqual([env.PI_WEB_E2E_KEEP, env.DEV_TASKS_KEEP], ["set", "set"]);
  assert.deepEqual([env.DEV_TASKS_DIST, env.PI_WEB_E2E_DIST], [".next-dev-tasks", ".next-dev-tasks"]);
  assert.equal(env.PI_WEB_E2E_PORT, env.DEV_TASKS_PORT);
});

test("playwright commands run one at a time", async (t) => {
  const dir = temp(t);
  const stamp = `node -e "require('fs').appendFileSync('times.txt', Date.now() + '\\n')"`;
  const cmd = `${stamp}; sleep 0.3; echo playwright; ${stamp}`;
  const started = Date.now();
  const [x, y] = await Promise.all([
    run.runCheck(base(dir, cmd, { specId: "s1" })),
    run.runCheck(base(dir, cmd, { specId: "s2" })),
  ]);
  assert.ok(Date.now() - started >= 600);
  const lines = readFileSync(join(dir, "times.txt"), "utf8").trim().split("\n").map(Number);
  assert.equal(lines.length, 4);
  assert.ok(lines[2] >= lines[1], "second starts after first ends");
  assert.equal(x.exit, 0);
  assert.equal(y.exit, 0);
});

test("log file written under logDir", async (t) => {
  const dir = temp(t);
  const result = await run.runCheck(base(dir, "echo logged"));
  assert.ok(result.logFile.startsWith(join(dir, "logs")));
  assert.match(readFileSync(result.logFile, "utf8"), /logged/);
});
