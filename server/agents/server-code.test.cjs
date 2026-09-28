/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createServerCodeWatch } = require("../server-code.cjs");

test("names server files changed or deleted after they were loaded", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-server-code-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = (name) => { const target = path.join(root, name); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, "module.exports = 1;\n"); return target; };
  const api = file("server/api.cjs");
  const gone = file("server/gone.cjs");
  const dependency = file("node_modules/dep/index.cjs");
  const build = file(".next-e2e/server/page.js");
  const late = file("server/late.cjs");
  const early = file("server/early.cjs");
  const cache = { [api]: {}, [gone]: {}, [dependency]: {}, [build]: {}, [early]: {}, [path.join(os.tmpdir(), "elsewhere.cjs")]: {} };
  let clock = Date.now() + 60_000;
  const started = new Date(clock - 10_000);
  for (const target of [api, gone, dependency, build, late]) fs.utimesSync(target, started, started);
  // Changed after the process started, before the first scan.
  fs.utimesSync(early, new Date(clock - 5_000), new Date(clock - 5_000));
  const watch = createServerCodeWatch({ root, cache, now: () => clock, startedAt: started.getTime() });
  assert.deepEqual(watch.scan(), ["server/early.cjs"]);
  cache[early] = {};

  const later = new Date(clock + 1_000);
  for (const target of [api, dependency, build]) fs.utimesSync(target, later, later);
  fs.rmSync(gone);
  assert.deepEqual(watch.scan(), ["server/api.cjs", "server/gone.cjs"]);

  // Loaded (or re-required) after the change: it runs the new code.
  clock += 2_000;
  cache[late] = {};
  fs.utimesSync(late, later, later);
  cache[api] = {};
  assert.deepEqual(watch.scan(), ["server/gone.cjs"]);
});
