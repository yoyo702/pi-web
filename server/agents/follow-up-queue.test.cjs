/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createQueue } = require("../follow-up-queue.cjs");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "follow-up-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = { kind: "codex", id: "session", cwd: dir };
  const calls = [];
  const options = { dir, state: () => "idle", send: async (_, item) => calls.push(item.text) };
  const start = () => {
    const queue = createQueue(options);
    const list = () => queue.apply({ ...target, action: "list" });
    const act = (action, extra = {}) => queue.apply({ ...target, revision: list().revision, action, ...extra });
    return { queue, list, act };
  };
  return { start, target, calls, options, ...start() };
}
test("node serializes sends, rejects stale edits and protects a claimed message while allowing tail edits", async t => {
  const { act, list, options, queue, calls } = fixture(t);
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const node = createQueue({ ...options, send: async (_, item) => { calls.push(item.text); await wait; } });
  const target = { kind:"codex", id:"another", cwd:options.dir };
  const run = (action, extra = {}) => node.apply({ ...target, action, revision:node.apply({ ...target, action:"list" }).revision, ...extra });
  const a = run("append", { text:"A" });
  const b = run("append", { text:"B" });
  assert.ok(run("clear", { revision:a.revision }).conflict);
  const sending = node.tick();
  await node.tick();
  assert.deepEqual(calls, ["A"]);
  assert.throws(() => run("remove", { item:a.items[0].id }));
  assert.throws(() => run("move", { item:b.items[1].id, to:0 }));
  run("edit", { item:b.items[1].id, text:"B2" });
  run("pause");
  release(); await sending; await node.tick();
  assert.deepEqual(calls, ["A"]);
  assert.equal(run("list", { revision:"" }).items[0].text, "B2");
  run("resume"); await node.tick();
  assert.deepEqual(calls, ["A","B2"]);
  assert.equal(list().items.length, 0);
  assert.equal(act("append", { text:"untouched" }).items.length, 1);
  assert.equal(queue.pending(), 1);
});
test("paused queue survives restart and undo restores order without sending failed heads twice", async t => {
  const { act, start, options, calls } = fixture(t);
  act("append", { text:"one" });
  const second = act("append", { text:"two", images:[{ mimeType:"image/png", data:"AA==" }] });
  act("move", { item:second.items[1].id, to:0 });
  act("clear");
  assert.deepEqual(act("undo").items.map(m => m.text), ["two","one"]);
  options.send = async (_, m) => { calls.push(m.text); throw Error("lost"); };
  const next = start();
  assert.ok(next.list().paused);
  await next.queue.tick();
  assert.deepEqual(calls, []);
  next.act("resume");
  await next.queue.tick();
  await next.queue.tick();
  assert.ok(next.list().failed);
  assert.deepEqual(calls, ["two"]);
  for (const file of fs.readdirSync(options.dir)) assert.equal(fs.statSync(path.join(options.dir,file)).mode & 0o777, 0o600);
});
test("a crash during a claimed send restores it for explicit review", async t => {
  const { options, start } = fixture(t);
  options.send = () => new Promise(() => {});
  const first = start();
  first.act("append", { text:"uncertain" });
  void first.queue.tick();
  const recovered = start();
  assert.ok(recovered.list().failed && recovered.list().paused);
  assert.equal(recovered.queue.pending(), 0);
});
test("missing runtime requires explicit resume for this head only", async t => {
  const { options, start, calls } = fixture(t);
  options.state = () => "missing";
  options.send = async (_, item, allowStart) => calls.push([item.text, allowStart]);
  const { act, queue, list } = start();
  act("append", { text:"A" });
  act("append", { text:"B" });
  await queue.tick();
  assert.ok(list().paused);
  assert.deepEqual(calls, []);
  act("resume");
  await queue.tick();
  await queue.tick();
  assert.deepEqual(calls, [["A", true]]);
  assert.ok(list().paused);
});

test("forget drops a persisted queue and its undo without replay",async t=>{
  const {act,target,queue,start,calls}=fixture(t);
  act("append",{text:"private"});
  queue.forget(target);
  await queue.tick();
  assert.deepEqual(calls,[]);
  assert.deepEqual(start().list().items,[]);
});
