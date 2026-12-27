/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createAlerts } = require("./alerts.cjs");

test("Hub delivers only fresh, machine-scoped alerts and keeps the prompt off the lock screen", async t => {
  let now = 900000, enabled = false;
  const machines = ["a", "b"].map(id => ({ id, name: id, connection: "online" }));
  const notes = [{ id: "old", kind: "pi", event: "completed", createdAt: now }];
  const sent = [];
  const runtimes = [];
  let reads = 0;
  const alerts = createAlerts({ now: () => now, status: { state: () => ({ machines }) },
    ports: { upstream: () => ({ json: async () => {
      reads++;
      return { status: 200, body: { serverNow: now, messages: [
        { type: "notifications", notifications: notes }, { type: "codex_runtimes", runtimes },
      ] } };
    } }) }, push: { hasSubscribers: () => enabled, send: entry => sent.push(entry) } });
  t.after(() => alerts.stop());
  await alerts.tick();
  assert.equal(reads, 0);
  enabled = true;
  await alerts.tick();
  assert.equal(sent.length, 0);
  notes.unshift({ id: "same", targetId: "chat", title: "private prompt", cwd: "/private-path", event: "completed", kind: "pi", replyPending: true, createdAt: now });
  await alerts.tick();
  await alerts.tick();
  assert.deepEqual(sent.map(s => s.event), ["approval", "approval"]);
  assert.doesNotMatch(JSON.stringify(sent), /private/);
  assert.deepEqual(sent.map(s => alerts.resolve(s.id).machineId), ["a", "b"]);
  assert.equal(alerts.resolve(sent[0].id).id, "chat");
  machines[0].connection = "offline";
  await alerts.tick();
  await alerts.tick();
  machines[0].connection = "online";
  await alerts.tick();
  assert.deepEqual(sent.slice(2).map(s => s.event), ["connection", "connection"]);
  runtimes.push({ state: "running", threadId: "slow", cwd: "/work", progress: { startedAt: 1, updatedAt: 2 } });
  await alerts.tick();
  await alerts.tick();
  assert.deepEqual(sent.slice(4).map(s => s.event), ["stalled", "stalled"]);
  machines.pop();
  assert.equal(alerts.resolve(sent[1].id), null);
  now += 86400000;
  assert.equal(alerts.resolve(sent[0].id), null);
});

test("an open Hub receives cross-node unread totals without push; private previews are opt-in", async t => {
  const unread = [], sent = [], notes = [];
  const machine = { id: "one", name: "Work", connection: "online", projects: [{ projectRoot: "/work", label: "Desk" }] };
  const alerts = createAlerts({ status: { hasViewers: () => true, setUnread: (id, value) => unread.push([id, value]), state: () => ({ machines: [machine] }) },
    ports: { upstream: () => ({ json: async () => ({ status: 200, body: { serverNow: 100, messages: [{ type: "notifications", notifications: notes }] } }) }) },
    push: { hasSubscribers: () => false, send: (entry, context) => sent.push({ entry, context }) } });
  t.after(() => alerts.stop());
  await alerts.tick();
  notes.push({ id: "n", targetId: "job", kind: "pi", title: "Review", event: "completed", cwd: "/work", elapsedMs: 3000, createdAt: 90 });
  await alerts.tick();
  assert.deepEqual(unread, [["one", 0], ["one", 1]]);
  assert.match(sent[0].context.preview, /Desk · Review · 3s/);
  assert.doesNotMatch(JSON.stringify(sent[0].entry), /Review/);
});

test("stalled Pi worktrees share the project mute key with ordinary alerts", async t => {
  const keys = [];
  const machine = { id: "machine", name: "Node", connection: "online" };
  const notes = [];
  const piProgress = {};
  const alerts = createAlerts({
    status: { state: () => ({ machines: [machine] }) },
    ports: { upstream: () => ({ json: async () => ({ status: 200, body: { serverNow: 900000, piProgress,
      messages: [{ type: "notifications", notifications: notes }] } }) }) },
    push: { hasSubscribers: () => true, send: (_, context) => keys.push(context.project) },
  });
  t.after(() => alerts.stop());
  await alerts.tick();
  notes.push({ id: "note", kind: "pi", targetId: "chat", cwd: "/repo", event: "completed", createdAt: 890000 });
  piProgress.chat = { startedAt: 1, updatedAt: 2, cwd: "/other", projectRoot: "/repo" };
  await alerts.tick();
  assert.equal(keys.length, 2);
  assert.ok(keys[0]);
  assert.equal(keys[0], keys[1]);
});

test("a reconnect omits approvals that were read or whose runtime left approval", async t => {
  const sent = [], notes = [];
  const machine = { id: "one", name: "Work", connection: "online" };
  const alerts = createAlerts({ now: () => 100, status: { state: () => ({ machines: [machine] }) },
    ports: { upstream: () => ({ json: async () => ({ status: 200, body: { messages: [
      { type: "notifications", notifications: notes },
      { type: "codex_runtimes", runtimes: [{ threadId: "done", state: "idle" }, { threadId: "open", state: "approval" }] },
    ] } }) }) }, push: { hasSubscribers: () => true, send: entry => sent.push(entry) } });
  t.after(() => alerts.stop());
  await alerts.tick();
  for (const id of ["done", "open", "removed", "read"]) {
    notes.push({ id, targetId: id, kind: id === "read" ? "pi" : "codex", read: id === "read",
      event: "approval", cwd: "/work", createdAt: 90 });
  }
  await alerts.tick();
  assert.deepEqual(sent.map(entry => entry.targetId), ["one:open"]);
});

test("missing files only retire notifications, explicit deletion clears shared data once", async t => {
  const forgotten = [];
  const removed = [{kind:"pi", id:"one", at:1, notificationsOnly:true}];
  const alerts = createAlerts({
    status: { state: () => ({ machines: [{id:"node", name:"Node", connection:"online"}] }) },
    ports: { upstream: () => ({ json: async () => ({status:200, body:{serverNow:Date.now(),
      messages:[{type:"notifications", notifications:[], removed}]}}) }) },
    push: { hasSubscribers: () => true, send() {} },
    forget: (...args) => forgotten.push(args),
  });
  t.after(() => alerts.stop());
  await alerts.tick();
  assert.deepEqual(forgotten, []);
  removed[0] = {kind:"pi", id:"one", at:2};
  await alerts.tick();
  await alerts.tick();
  assert.deepEqual(forgotten, [["node","pi","one"]]);
});
