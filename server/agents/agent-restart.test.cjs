/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { EventEmitter } = require("node:events");
const test = require("node:test");
const { createRestart, activity } = require("../agent-restart.cjs");
const bus = require("../workspace-status.cjs");

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "idle-restart-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let time = 100, exits = 0;
  const work = { tasks: [], terminals: 0, pending: 0 };
  const file = path.join(dir, "turns.json");
  const start = (restart = () => exits++) => {
    const service = createRestart({ file, now: () => time, restart, inspect: () => work, notify() {} });
    service.tick();
    const boot = service.snapshot()?.boot;
    return { ...service, act: (action, token) => service.change({ action, boot, token }) };
  };
  return { file, work, start, exits: () => exits, advance(ms) { time += ms; } };
}

test("only a continuous idle window restarts once, new requests reset it and cancellation persists", t => {
  const ctx = setup(t);
  ctx.work.tasks.push({ kind: "pi", id: "a" });
  const s = ctx.start();
  assert.equal(s.act("schedule"), 200);
  ctx.advance(20000);
  s.tick();
  assert.equal(s.snapshot().seconds, null);
  ctx.work.tasks = [];
  ctx.work.terminals = 1;
  s.tick();
  assert.equal(s.snapshot().seconds, null);
  ctx.work.terminals = 0;
  s.tick();
  ctx.advance(9999);
  s.tick();
  assert.equal(s.snapshot().seconds, 1);
  const response = new EventEmitter();
  s.track(response);
  ctx.advance(5000);
  s.tick();
  assert.equal(s.snapshot().seconds, null);
  response.emit("close");
  s.tick();
  assert.equal(s.snapshot().seconds, 10);
  s.act("cancel");
  ctx.advance(20000);
  s.tick();
  assert.equal(ctx.exits(), 0);
  s.act("schedule");
  ctx.advance(10000);
  s.tick();
  s.tick();
  assert.equal(ctx.exits(), 1);
});

test("crash recovery is isolated per engine, cannot be claimed twice, and drops finished work", t => {
  const ctx = setup(t);
  ctx.work.tasks = ["pi", "codex", "claude"].map(kind => ({ kind, id: "same", progress: { activity: "Editing files", title: "private" } }));
  const old = ctx.start();
  old.act("schedule");
  assert.doesNotMatch(fs.readFileSync(ctx.file, "utf8"), /private/);
  assert.equal(fs.statSync(ctx.file).mode & 0o777, 0o600);
  ctx.work.tasks = [];
  const s = ctx.start();
  assert.equal(s.snapshot().waiting, false);
  assert.equal(s.change({ action: "schedule", boot: old.snapshot().boot }), 409);
  const [pi, codex] = s.snapshot().interrupted;
  assert.equal(s.reserve("codex", "same", pi.token), false);
  assert.equal(s.reserve("pi", "other", pi.token), false);
  const release = s.reserve("pi", "same", pi.token);
  assert.equal(s.reserve("pi", "same", pi.token), false);
  assert.equal(s.act("dismiss", pi.token), 409);
  ctx.work.tasks = [{ kind: "pi", id: "same" }];
  s.tick();
  ctx.work.tasks = [];
  release(false);
  assert.equal(s.snapshot().interrupted.length, 3);
  const accepted = s.reserve("pi", "same", pi.token);
  release(false);
  accepted(true);
  assert.equal(s.reserve("pi", "same", pi.token), false);
  assert.equal(s.act("dismiss", codex.token), 200);
  assert.equal(s.snapshot().interrupted.length, 1);
  ctx.advance(30001);
  s.tick();
  assert.equal(s.snapshot().interrupted.length, 1);
  assert.equal(s.reserve("pi", "same", pi.token), false);
  ctx.work.tasks = [{ kind: "pi", id: "same" }];
  s.tick();
  ctx.work.tasks = [];
  s.stop();
  assert.deepEqual(ctx.start().snapshot().interrupted.map(r => r.kind), ["claude"]);
});

test("manual shutdown captures the last activity and unmanaged nodes decline scheduling", t => {
  const ctx = setup(t);
  const s = ctx.start(null);
  assert.equal(s.act("schedule"), 400);
  ctx.work.tasks = [{ kind: "claude", id: "chat", approval: true }];
  s.stop();
  ctx.work.tasks = [];
  assert.equal(ctx.start().snapshot().interrupted[0].activity, "Waiting for approval");
  ctx.advance(8 * 86400000);
  assert.equal(ctx.start().snapshot().interrupted.length, 0);
});

test("counts active Pi, approvals, running subagents, starting sessions and open terminals", t => {
  t.after(() => { bus._resetForTests(); delete global.__piSessions; delete global.__piStartLocks; });
  global.__piSessions = new Map([["p", { isRunning: () => true }]]);
  global.__piStartLocks = new Map([["starting", {}]]);
  bus.registerProvider("terminals", () => ({ terminals: [{ state: "running" }, { state: "ended" }] }));
  bus.registerProvider("codex_runtimes", () => ({ runtimes: [{ threadId: "c", state: "idle", agents: [{ status: "running" }] }] }));
  bus.registerProvider("claude_runtimes", () => ({ runtimes: [{ sessionId: "a", state: "approval" }] }));
  const result = activity();
  assert.deepEqual(result.tasks.map(t => t.id), ["p", "c", "a"]);
  assert.equal(result.pending, 1);
  assert.equal(result.terminals, 1);
});

test("a failed inspection blocks restart, cancellation still works and corrupted storage stays untouched", t => {
  const ctx = setup(t);
  const s = ctx.start();
  s.act("schedule");
  ctx.work.tasks = null;
  ctx.advance(11000);
  s.tick();
  assert.equal(ctx.exits(), 0);
  assert.equal(s.snapshot().error, true);
  assert.equal(s.act("cancel"), 200);
  assert.equal(s.snapshot().waiting, false);
  fs.writeFileSync(ctx.file, "invalid");
  assert.equal(ctx.start().act("schedule"), 409);
  assert.equal(fs.readFileSync(ctx.file, "utf8"), "invalid");
});
