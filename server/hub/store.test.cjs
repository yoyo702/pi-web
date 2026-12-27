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

test("Hub catalog migrates once, groups across nodes, survives offline restart and rejects stale edits", () => {
  const dir = tmp();
  const store = openStore(dir);
  const a = store.addMachine(machine(1)).id;
  const b = store.addMachine(machine(2)).id;
  const project = { label: "app", cwd: "/repo", projectRoot: "/repo" };
  const original = [{ name: "Shared", projectRoots: ["/repo"] }];
  store.syncProjects(a, [project], original, [{ path: "/repo" }]);
  const first = store.syncProjects(b, [project], [], []);
  const [left, right] = first.projects;
  assert.notEqual(left.key, right.key);
  assert.equal(left.favorite,true);
  assert.equal(right.favorite,false);
  const next = store.changeCatalog({ base: first.revision, action: "assign", projectRoot: right.key, groupId: first.groups[0].id });
  assert.throws(() => store.changeCatalog({ base: first.revision, action: "delete", id: first.groups[0].id }), { code: "catalog_conflict" });
  store.syncProjects(a, [project], original, []);
  assert.deepEqual(openStore(dir).catalog(),next);
  assert.deepEqual(next.groups[0].projectRoots,[left.key,right.key]);
  const ordered = store.changeCatalog({base:next.revision,action:"move",sourceId:right.key,targetId:left.key,position:"before"});
  assert.equal(ordered.projects[0].key,right.key);
  store.removeMachine(a);
  const final = openStore(dir).catalog();
  assert.deepEqual(final.groups[0].projectRoots,[right.key]);
  assert.equal(final.projects.length,1);
});

test("closed projects retain membership and favorites on first discovery", () => {
  const dir = tmp();
  const store = openStore(dir);
  const id = store.addMachine(machine(1)).id;
  const initial = store.syncProjects(id, [], [{name: "group", projectRoots: ["/a", "/b"]}], [{path: "/a", label: "A"}]);
  assert.equal(initial.projects.every(p => p.closed), true);
  const again = openStore(dir).syncProjects(id, ["/a", "/b"].map(projectRoot => ({ projectRoot, label: projectRoot, cwd: projectRoot })));
  assert.equal(again.projects.every(p => !p.closed), true);
  assert.equal(again.projects.find(p => p.projectRoot === "/a").favorite, true);
  assert.deepEqual(again.groups[0].projectRoots, ["/a","/b"].map(root => JSON.stringify([id,root])));
});

test("a stale group form cannot steal another device's membership or bypass group revision", () => {
  const store = openStore(tmp());
  const id = store.addMachine(machine(1)).id;
  const first = store.syncProjects(id, [{ projectRoot: "/a", cwd: "/a", label: "A" }], ["one","two"].map(name => ({name,projectRoots:[]})), []);
  const [a,b] = first.groups;
  const root = first.projects[0].key;
  const next = store.changeCatalog({ action:"assign", base:first.revision, groupId:b.id, projectRoot:root });
  const edit = { action:"save", id:a.id, name:a.name, revision:a.revision, projectRoots:[root], base:first.revision };
  assert.throws(() => store.changeCatalog(edit), {code:"catalog_conflict"});
  assert.throws(() => store.changeCatalog({...edit,base:next.revision,id:b.id,revision:b.revision}), {code:"catalog_conflict"});
  assert.deepEqual(store.catalog(),next);
});

test("draft edits are scoped, atomic, and reject stale changes even after send and restart", () => {
  const dir = tmp();
  const store = openStore(dir);
  const a = store.addMachine(machine(1));
  const b = store.addMachine(machine(2));
  const saved = store.draft(a.id, "../same", "", "local");
  assert.deepEqual(store.draft(b.id, "../same"), { revision: "", value: "" });
  assert.deepEqual(store.draft(a.id, "../same", "", "other"), { ...saved, conflict: true });
  const empty = store.draft(a.id, "../same", saved.revision, "");
  assert.notEqual(empty.revision, saved.revision);
  assert.deepEqual(openStore(dir).draft(a.id, "../same", saved.revision, "old"), { ...empty, conflict: true });
  assert.equal(fs.readFileSync(file(dir), "utf8").includes("local"), false);
  fs.rmSync(dir, { recursive: true });
});

test("draft probes omit unchanged text, expire only old tombstones and purge removed nodes", t => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = openStore(dir);
  const a = store.addMachine(machine(1)).id;
  const b = store.addMachine(machine(2)).id;
  const saved = store.draft(a, "live", "", "keep");
  const initial = store.draft(a, "gone", "", "clear");
  const empty = store.draft(a, "gone", initial.revision, "");
  store.draft(b, "live", "", "other node");
  assert.deepEqual(store.draft(a, "live", undefined, undefined, saved.revision), { revision: saved.revision, unchanged: true });
  assert.equal(store.draftStats(a).count, 2);
  const future = Date.now() + 32 * 86400000;
  t.mock.method(Date, "now", () => future);
  assert.equal(store.draftStats(a).count, 1);
  assert.equal(store.draft(a, "gone", empty.revision, "late").conflict, true);
  assert.equal(store.draft(a, "live").value, "keep");
  store.removeMachine(a);
  assert.equal(fs.readdirSync(path.join(dir, "drafts")).length, 1);
  assert.equal(store.draft(b, "live").value, "other node");
});

test("reading markers survive restart, isolate machines and reject stale writes", () => {
  const dir = tmp();
  const store = openStore(dir);
  const a = store.addMachine(machine(1)), b = store.addMachine(machine(2));
  const key = "pi:same";
  const first = store.reading(a.id, key, "", "entry1");
  assert.equal(store.reading(b.id, key).value, "");
  assert.equal(store.draft(a.id, key).value, "");
  assert.equal(store.reading(a.id, key, "", "stale").conflict, true);
  assert.equal(openStore(dir).reading(a.id, key).revision, first.revision);
  store.removeMachine(a.id);
  assert.equal(store.reading(a.id, key).value, "");
});

test("only the oldest reading position is retired at capacity, stale writes stay rejected", t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => ++now);
  const storage = require("./drafts.cjs").createDrafts(tmp(), {
    readText: file => fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null,
    writeFile(dir, file, content) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, content);
    },
    HubStoreError: Error,
  }, { readingLimit: 2 });
  const first = storage.draft("m", "a", "", "1");
  const second = storage.draft("m", "b", "", "2");
  storage.draft("m", "a", first.revision, "3");
  storage.draft("m", "c", "", "4");
  assert.equal(storage.stats("m").count, 2);
  assert.equal(storage.draft("m", "a").value, "3");
  assert.equal(storage.draft("m", "b").value, "");
  assert.equal(storage.draft("m", "b", second.revision, "late").conflict, true);
  assert.equal(storage.draft("m", "c").value, "4");
});

test("reviews persist independently per conversation and machine and reject stale edits",()=>{
  const dir=tmp();
  const store=openStore(dir);
  const a=store.addMachine(machine(1)), b=store.addMachine(machine(2));
  const key="review-v1:codex:thread";
  const initial=store.review(a.id,key,"","first");
  assert.equal(store.review(b.id,key).value,"");
  assert.equal(store.draft(a.id,key).value,"");
  assert.equal(store.review(a.id,key,"","second").conflict,true);
  const reopened=openStore(dir);
  assert.equal(reopened.review(a.id,key).value,"first");
  assert.equal(reopened.review(a.id,key,initial.revision,"resolved").value,"resolved");
  reopened.removeMachine(a.id);
  assert.equal(reopened.review(a.id,key).value,"");
});

test("Hub quick replies survive restart and reject stale, duplicate and oversized edits", () => {
  const dir = tmp();
  const store = openStore(dir);
  const one = store.quickReplies("", ["First", "Second"]);
  assert.deepEqual(openStore(dir).quickReplies(),one);
  assert.equal(store.quickReplies("",["Other"]).conflict,true);
  for(const invalid of [[""],["a","a"],["x".repeat(401)],Array.from({length:21},(_,i)=>String(i))])
    assert.throws(()=>store.quickReplies(one.revision,invalid),{code:"invalid_replies"});
  assert.deepEqual(store.quickReplies(one.revision,[]).items,[]);
});

test("deletion removes matching Hub drafts and comments only", () => {
  const store=openStore(tmp());
  const a=store.addMachine(machine(1)).id, b=store.addMachine(machine(2)).id;
  const saved=store.draft(a,"codex:id","","private");
  store.draft(b,"codex:id","","other");
  store.review(a,"review-v1:codex:id","","private");
  store.forgetConversation(a,"codex","id");
  assert.equal(store.draft(a,"codex:id").value,"");
  assert.equal(store.draft(a,"codex:id",saved.revision,"late").conflict,true);
  assert.equal(store.review(a,"review-v1:codex:id").value,"");
  assert.equal(store.draft(b,"codex:id").value,"other");
});
