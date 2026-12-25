/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openStore, BOTTOM_BAR_MAX } = require("./store.cjs");

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-test-hub-store-")), "hub");
const machine = (n, extra = {}) => ({ name: `m${n}`, address: `https://host${n}:30141`, grantId: `g${n}`, secret: `s${n}`, fingerprint: null, plainHttpAccepted: false, ...extra });
const file = (dir) => path.join(dir, "hub.json");

test("ports are handed out once and never reused, also after reopening", () => {
  const dir = tmp();
  const store = openStore(dir);
  const a = store.addMachine(machine(1));
  const b = store.addMachine(machine(2));
  assert.deepEqual([a.port, b.port], [30151, 30152]);
  store.removeMachine(b.id);
  assert.equal(store.addMachine(machine(3)).port, 30153);
  const again = openStore(dir);
  assert.equal(again.addMachine(machine(4)).port, 30154);
  again.removeMachine(again.snapshot().machines.at(-1).id);
  assert.equal(openStore(dir).addMachine(machine(5)).port, 30155);
});

test("same project path on two machines is two independent tabs", () => {
  const store = openStore(tmp());
  const a = store.addMachine(machine(1));
  const b = store.addMachine(machine(2));
  const ea = store.addBar({ machineId: a.id, projectRoot: "/home/me/app", cwd: "/home/me/app", label: "app" });
  const eb = store.addBar({ machineId: b.id, projectRoot: "/home/me/app", cwd: "/home/me/app", label: "app" });
  assert.notEqual(ea.key, eb.key);
  assert.equal(ea.key, JSON.stringify([a.id, "/home/me/app"]));
  store.removeBar(ea.key);
  assert.deepEqual(store.snapshot().bar.map((e) => e.key), [eb.key]);
});

test("the bar is capped, duplicates change nothing", () => {
  const store = openStore(tmp());
  const m = store.addMachine(machine(1));
  for (let i = 0; i < BOTTOM_BAR_MAX; i++) store.addBar({ machineId: m.id, projectRoot: `/p${i}`, cwd: `/p${i}`, label: `p${i}` });
  assert.throws(() => store.addBar({ machineId: m.id, projectRoot: "/extra", cwd: "/extra", label: "x" }), { code: "bar_full" });
  let notified = 0;
  store.onChange(() => notified++);
  store.addBar({ machineId: m.id, projectRoot: "/p0", cwd: "/p0", label: "p0" });
  assert.equal(notified, 0);
  assert.equal(store.snapshot().bar.length, BOTTOM_BAR_MAX);
});

test("BOTTOM_BAR_MAX agrees with lib/bottom-bar.ts", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../lib/bottom-bar.ts"), "utf8");
  assert.equal(Number(/BOTTOM_BAR_MAX\s*=\s*(\d+)/.exec(source)[1]), BOTTOM_BAR_MAX);
});

test("syncBar updates only that machine's labels, never a folder; removing a machine removes its tabs", () => {
  const store = openStore(tmp());
  const a = store.addMachine(machine(1));
  const b = store.addMachine(machine(2));
  store.addBar({ machineId: a.id, projectRoot: "/x", cwd: "/x-worktrees/one", label: "old" });
  store.addBar({ machineId: b.id, projectRoot: "/x", cwd: "/x", label: "old" });
  store.syncBar(a.id, [{ projectRoot: "/x", cwd: "/x", label: "new" }, { projectRoot: "/unknown", cwd: "/u", label: "u" }]);
  const [ea, eb] = store.snapshot().bar;
  assert.deepEqual([ea.cwd, ea.label, ea.projectRoot], ["/x-worktrees/one", "new", "/x"]);
  assert.deepEqual([eb.cwd, eb.label], ["/x", "old"]);
  assert.equal(store.snapshot().bar.length, 2);
  store.removeMachine(a.id);
  assert.deepEqual(store.snapshot().bar.map((e) => e.machineId), [b.id]);
});

test("updateBar changes the folder of one entry and nothing else", () => {
  const dir = tmp();
  const store = openStore(dir);
  const [a, b] = [1, 2].map((n) => store.addMachine(machine(n)));
  const entries = [[a, "/x"], [a, "/y"], [b, "/x"]].map(([m, root]) => store.addBar({ machineId: m.id, projectRoot: root, cwd: root, label: "name" }));
  let notified = 0;
  store.onChange(() => notified++);
  const changed = { ...entries[0], cwd: "/x-worktrees/one" };
  assert.deepEqual(store.updateBar(entries[0].key, { cwd: "/x-worktrees/one" }), changed);
  assert.deepEqual(store.snapshot().bar, [changed, entries[1], entries[2]]);
  assert.deepEqual(openStore(dir).snapshot().bar, [changed, entries[1], entries[2]]);
  assert.equal(notified, 1);

  const content = fs.readFileSync(file(dir), "utf8");
  store.updateBar(entries[0].key, { cwd: "/x-worktrees/one" });
  for (const patch of [undefined, null, {}, { cwd: "" }, { cwd: 5 }, { cwd: "x".repeat(5000) }, { cwd: "/z", label: "other" }, { cwd: "/z", projectRoot: "/z" }]) {
    assert.throws(() => store.updateBar(entries[0].key, patch), { code: "invalid_bar_entry" });
  }
  for (const key of ["unknown", null]) assert.throws(() => store.updateBar(key, { cwd: "/z" }), { code: "machine_not_found" });
  assert.deepEqual([notified, fs.readFileSync(file(dir), "utf8")], [1, content]);
});

test("the same origin spelled differently is one machine", () => {
  const store = openStore(tmp());
  const a = store.addMachine(machine(1, { address: "https://Host1.example:443/" }));
  assert.equal(a.address, "https://host1.example");
  assert.throws(() => store.addMachine(machine(2, { address: "HTTPS://host1.example" })), { code: "machine_exists" });
  assert.throws(() => store.addMachine(machine(2, { address: "https://host2/path" })), { code: "invalid_address" });
  assert.throws(() => store.addMachine(machine(2, { address: "ftp://host2" })), { code: "invalid_address" });
  const b = store.addMachine(machine(2));
  assert.throws(() => store.updateMachine(b.id, { address: "https://host1.example/" }), { code: "machine_exists" });
});

test("update, move and unknown ids", () => {
  const store = openStore(tmp());
  const a = store.addMachine(machine(1));
  const b = store.addMachine(machine(2));
  assert.equal(store.updateMachine(a.id, { name: "renamed", fingerprint: "ab:cd" }).fingerprint, "ab:cd");
  assert.throws(() => store.updateMachine(a.id, { port: 1 }), { code: "invalid_machine" });
  assert.throws(() => store.moveMachine(a.id, a.id, "left"), { code: "invalid_position" });
  assert.throws(() => store.moveBar("a", "b"), { code: "invalid_position" });
  assert.throws(() => store.updateMachine("nope", { name: "x" }), { code: "machine_not_found" });
  store.moveMachine(b.id, a.id, "before");
  assert.deepEqual(store.snapshot().machines.map((m) => m.id), [b.id, a.id]);
  const ea = store.addBar({ machineId: a.id, projectRoot: "/1", cwd: "/1", label: "1" });
  const eb = store.addBar({ machineId: a.id, projectRoot: "/2", cwd: "/2", label: "2" });
  store.moveBar(eb.key, ea.key, "before");
  assert.deepEqual(store.snapshot().bar.map((e) => e.key), [eb.key, ea.key]);
  assert.throws(() => store.addBar({ machineId: "nope", projectRoot: "/1", cwd: "/1", label: "1" }), { code: "machine_not_found" });
});

test("no-op operations write and notify nothing; listeners cannot break the store", () => {
  const dir = tmp();
  const store = openStore(dir);
  const a = store.addMachine(machine(1));
  const before = fs.readFileSync(file(dir), "utf8");
  const inode = fs.statSync(file(dir)).ino;
  let calls = 0;
  store.onChange(() => { throw new Error("boom"); });
  const off = store.onChange(() => calls++);
  store.updateMachine(a.id, { name: a.name });
  store.removeMachine("nope");
  store.removeBar("nope");
  store.moveMachine(a.id, a.id, "after");
  store.syncBar(a.id, []);
  assert.equal(calls, 0);
  assert.equal(fs.statSync(file(dir)).ino, inode);
  assert.equal(fs.readFileSync(file(dir), "utf8"), before);
  store.updateMachine(a.id, { name: "other" });
  assert.equal(calls, 1);
  off();
  store.updateMachine(a.id, { name: "third" });
  assert.equal(calls, 1);
});

test("snapshots are copies", () => {
  const store = openStore(tmp());
  store.addMachine(machine(1));
  const snap = store.snapshot();
  snap.machines[0].name = "hacked";
  snap.machines.push({});
  assert.equal(store.snapshot().machines[0].name, "m1");
  assert.equal(store.snapshot().machines.length, 1);
});

test("file and directory are private", () => {
  const dir = tmp();
  openStore(dir).addMachine(machine(1));
  assert.equal(fs.statSync(file(dir)).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
});

test("a failed write throws and leaves memory as it was", () => {
  const dir = tmp();
  const store = openStore(dir);
  const { key } = store.addBar({ machineId: store.addMachine(machine(1)).id, projectRoot: "/x", cwd: "/x", label: "x" });
  const rename = fs.renameSync;
  fs.renameSync = () => { throw Object.assign(new Error("disk"), { code: "ENOSPC" }); };
  try {
    assert.throws(() => store.addMachine(machine(2)), { code: "hub_data_unavailable" });
    assert.throws(() => store.updateBar(key, { cwd: "/y" }), { code: "hub_data_unavailable" });
  } finally { fs.renameSync = rename; }
  assert.equal(store.snapshot().bar[0].cwd, "/x");
  assert.equal(store.snapshot().machines.length, 1);
  assert.equal(openStore(dir).snapshot().machines.length, 1);
  assert.equal(store.addMachine(machine(2)).port, 30152);
});

test("a file another hub has changed is not written over", () => {
  const dir = tmp();
  const first = openStore(dir);
  const second = openStore(dir);
  first.addMachine(machine(1));
  assert.throws(() => second.addMachine(machine(2)), { code: "hub_data_unavailable", message: /changed by another program/ });
  assert.deepEqual(second.snapshot().machines, []);
  assert.deepEqual(openStore(dir).snapshot().machines.map(({ name }) => name), [first.snapshot().machines[0].name]);
  // The one that wrote last goes on.
  assert.equal(first.addMachine(machine(3)).port, 30152);
  fs.rmSync(file(dir));
  assert.throws(() => first.addMachine(machine(4)), { code: "hub_data_unavailable" }, "removed meanwhile");
});

test("a damaged file refuses to open and is left byte for byte", () => {
  const bad = ["{", "[]", JSON.stringify({ nextPort: 30151, machines: [{ id: "x" }], bar: [] }), JSON.stringify({ nextPort: 5, machines: [], bar: [] }),
    JSON.stringify({ nextPort: 30151, machines: [], bar: [{ key: "k", machineId: "m", projectRoot: "/", cwd: "/", label: "" }] })];
  for (const content of bad) {
    const dir = tmp();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file(dir), content);
    assert.throws(() => openStore(dir), { code: "hub_data_damaged" });
    assert.equal(fs.readFileSync(file(dir), "utf8"), content);
  }
});

test("an unreadable file is an error, a missing one is a first start", () => {
  const dir = tmp();
  assert.deepEqual(openStore(dir).snapshot(), { machines: [], bar: [] });
  const directory = tmp();
  fs.mkdirSync(file(directory), { recursive: true });
  assert.throws(() => openStore(directory), { code: "hub_data_unavailable" });
});

test("an address is checked as adding or changing would, with machines still being added counted", () => {
  const store = openStore(tmp());
  const ids = Array.from({ length: 30 }, (_, index) => store.addMachine(machine(index)).id);
  const code = (...args) => { try { store.checkAddress(...args); return null; } catch (error) { return error.code; } };
  assert.equal(code("https://new"), null);
  assert.equal(code("https://new", { adding: 1 }), null);
  assert.equal(code("https://new", { adding: 2 }), "machine_limit");
  assert.equal(code("https://host3:30141", { adding: 2 }), "machine_exists");
  assert.equal(code("https://host3:30141", { id: ids[3], adding: 2 }), null);
  assert.equal(code("https://host3:30141", { id: ids[4] }), "machine_exists");
});
