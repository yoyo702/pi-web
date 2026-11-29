/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), Module = require("node:module");

test("scheduled launches exit after one prompt and preserve provider models, permissions and argument boundaries", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-task-mode-"));
  const prior = { path: process.env.PATH, state: global.__piWebTerminalState, load: Module._load };
  for (const name of ["codex", "claude"]) fs.writeFileSync(path.join(dir, name), "#!/bin/sh\necho '--ask-for-approval untrusted on-request never --dangerously-bypass-approvals-and-sandbox --dangerously-skip-permissions'\n", { mode: 0o755 });
  process.env.PATH = `${dir}:${prior.path}`;
  global.__piWebTerminalState = { sessions: new Map() };
  const calls = [];
  Module._load = function (request, parent, isMain) {
    if (request === "node-pty") return { spawn(executable, args, options) { calls.push({ executable, args, options }); return { pid: 42, onData() {}, onExit() {}, write() {}, resize() {}, kill() {} }; } };
    return prior.load.call(this, request, parent, isMain);
  };
  const target = require.resolve("./terminal-manager.cjs"); delete require.cache[target];
  t.after(() => { Module._load = prior.load; process.env.PATH = prior.path; global.__piWebTerminalState = prior.state; delete require.cache[target]; fs.rmSync(dir, { recursive: true, force: true }); });
  const manager = require("./terminal-manager.cjs");
  const codex = manager.createTerminal({ provider: "codex", cwd: dir, taskMode: true, permissionMode: "never", model: "test-model", webSearch: true, initialPrompt: "-literal prompt", noAltScreen: true });
  assert.equal(codex.taskMode, true);
  assert.ok(calls[0].args.includes("exec"));
  assert.ok(calls[0].args.includes("--search"));
  assert.equal(calls[0].args[calls[0].args.indexOf("--ask-for-approval") + 1], "never");
  assert.equal(calls[0].args[calls[0].args.indexOf("--sandbox") + 1], "workspace-write");
  assert.deepEqual(calls[0].args.slice(-2), ["--", "-literal prompt"]);
  assert.equal(calls[0].args.includes("--no-alt-screen"), false);
  manager.createTerminal({ provider: "claude", cwd: dir, taskMode: true, permissionMode: "plan", model: "sonnet", initialPrompt: "Review" });
  assert.ok(calls[1].args.includes("--print"));
  assert.equal(calls[1].args[calls[1].args.indexOf("--permission-mode") + 1], "plan");
  assert.equal(calls[1].args[calls[1].args.indexOf("--model") + 1], "sonnet");
  manager.createTerminal({ provider: "codex", cwd: dir, permissionMode: "never", initialPrompt: "Interactive" });
  assert.equal(calls[2].args.includes("exec"), false);
  assert.throws(() => manager.createTerminal({ provider: "shell", cwd: dir, taskMode: true, initialPrompt: "No" }), { code: "invalid_launch_mode" });
});
