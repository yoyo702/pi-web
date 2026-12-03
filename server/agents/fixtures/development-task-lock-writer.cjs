/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const [modulePath, givenCwd, id, version, name] = process.argv.slice(2);
const cwd = fs.realpathSync(givenCwd);
const notes = path.join(cwd, "dev-notes");
const signal = (suffix) => fs.writeFileSync(path.join(cwd, `${name}-${suffix}`), "ready");
const wait = (suffix) => {
  const until = Date.now() + 8000;
  while (!fs.existsSync(path.join(cwd, `${name}-${suffix}`))) {
    if (Date.now() > until) throw new Error(`Timed out waiting for ${name}-${suffix}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
};
// Widen recovery/write windows deterministically, without changing task data.
const unlink = fs.unlinkSync;
let recovering = true;
fs.unlinkSync = (file) => {
  if (recovering && file === path.join(notes, ".write.lock")) { recovering = false; signal("recovering"); wait("recover"); }
  return unlink(file);
};
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (name === "A" && to === path.join(notes, id, "task.json")) { signal("writing"); wait("commit"); }
  return rename(from, to);
};
try {
  require(modulePath).update(cwd, id, version, { nextAction: name });
  fs.writeFileSync(path.join(cwd, `${name}-result`), "saved");
} catch (error) {
  fs.writeFileSync(path.join(cwd, `${name}-result`), `${error.status || "error"}: ${error.message}`);
  process.exitCode = 1;
}
