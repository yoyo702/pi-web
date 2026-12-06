"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

// Command line helper, copied to <project>/dev-tasks/tool/ and started by ../task.cjs.
const path = require("node:path");
const { fail, read } = require("./fsutil.cjs");
const store = require("./index.cjs");

function run(argv) {
  const [command, ...args] = argv;
  const id = args[0];
  const option = (name) => { const i = args.indexOf(`--${name}`); return i < 0 ? undefined : args[i + 1]; };
  const cwd = option("cwd") ?? path.dirname(path.dirname(__dirname));
  if (command === "show") return store.show(cwd, id);
  if (command === "read") return store.readDocument(cwd, id, args[1]);
  if (command === "write") return store.writeDocument(cwd, id, args[1], read(option("file")), option("version"));
  if (command === "update") {
    const patch = option("file") ? JSON.parse(read(option("file"))) : {};
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) fail(400, "Expected a task patch object");
    if (option("status") !== undefined) patch.status = option("status");
    if (option("next") !== undefined) patch.nextAction = option("next");
    return store.update(cwd, id, option("version"), patch);
  }
  if (command === "check") {
    const task = store.show(cwd, id);
    if (!Array.isArray(task.checklist)) fail(400, "check only supports v1 tasks; use spec-update for a v2 task's specs");
    if (!["true", "false"].includes(option("done")) || !task.checklist.some((item) => item.id === args[1])) fail(400, "Choose an existing acceptance item and --done true|false");
    return store.update(cwd, id, option("version"), { checklist: task.checklist.map((item) => item.id === args[1] ? { ...item, done: option("done") === "true" } : item) });
  }
  if (command === "draft-start") return store.startDraft(cwd, { title: option("title"), mainSession: { engine: "pi", id: option("session") } });
  if (command === "draft-show") return store.loadDraft(cwd, id);
  if (command === "draft-state") return store.setDraftState(cwd, id, option("version"), option("state"));
  if (command === "review") return store.recordReview(cwd, id, option("version"), JSON.parse(read(option("file"))));
  if (command === "plan-ready") {
    return store.planReady(cwd, id, option("version"));
  }
  if (command === "spec-update") {
    const patch = JSON.parse(read(option("file")));
    return store.updateSpec(cwd, id, option("version"), args[1], patch, "agent");
  }
  if (command === "spec-door") return store.setSpecDoor(cwd, id, option("version"), args[1], option("door"), "agent");
  return fail(400, `Unknown command: ${command ?? ""}`);
}

// Runs when started directly or through the ../task.cjs shim.
if (require.main === module || (require.main && path.basename(require.main.filename) === "task.cjs")) {
  try { process.stdout.write(JSON.stringify(run(process.argv.slice(2)), null, 2) + "\n"); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { run };
