/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { createDelivery } = require("./delivery.cjs");
const { createAlerts } = require("./alerts.cjs");

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-delivery-"));
  const file = path.join(dir, "delivery.json");
  const sub = { endpoint: "private-subscription", preferences: { reminders: true } };
  const sent = [], notes = [], machines = [{ id: "m", name: "Machine", connection: "online" }];
  let time = 1000;
  const now = () => time;
  const push = {
    subscriptions: () => [sub], suppression: () => null, hasSubscribers: () => true,
    payloadFor: (_, entry) => entry,
    deliver: async (_, entry) => { sent.push(entry); return { ok: true }; },
  };
  const start = () => {
    const queue = createDelivery({ file, now, push });
    const alerts = createAlerts({ push, now, delivery: queue, status: { state: () => ({ machines }) },
      ports: { upstream: () => ({ json: async () => ({ status: 200, body: {
        inboxReplies:true, messages: [{ type: "notifications", notifications: notes }],
      } }) }) } });
    const close = () => { alerts.stop(); queue.close(); };
    t.after(close);
    return { queue, tick: alerts.tick, close };
  };
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const add = (id, event = "completed", replyPending = false) =>
    notes.unshift({ id, event, replyPending, createdAt: now(), kind: "pi", targetId: id, cwd: "/project" });
  return { file, add, start, push, sub, sent, notes, advance(ms) { time += ms; } };
}

test("a burst commits every alert and its cursor across restarts, with approvals first", async t => {
  const c = setup(t);
  const first = c.start();
  await first.tick();
  c.add("approval", "approval");
  for (let i = 0; i < 15; i++) c.add("n" + i);
  await first.tick();
  first.close();
  c.add("during-restart");
  const { queue, tick } = c.start();
  await tick();
  await tick();
  await queue.pump();
  assert.equal(c.sent.length, 6);
  assert.equal(c.sent[0].event, "approval");
  await queue.pump();
  await queue.pump();
  assert.equal(new Set(c.sent.map(e => e.targetId)).size, 17);
  assert.equal(c.sent.length, 17);
  assert.equal(queue.resolve(c.sent[0].id).id, "approval");
  assert.doesNotMatch(fs.readFileSync(c.file, "utf8") + JSON.stringify(queue.history()), /private-subscription/);
  assert.equal(fs.statSync(c.file).mode & 0o777, 0o600);
});

test("429 and transient retries survive restart, honor Retry-After and stop at the limit", async t => {
  const c = setup(t);
  const first = c.start();
  await first.tick();
  c.add("retry");
  await first.tick();
  c.push.deliver = async () => ({ status: 429, retryAfter: "20" });
  await first.queue.pump();
  first.close();
  const { queue } = c.start();
  const latest = () => queue.history()[0];
  assert.equal(latest().due, 21000);
  c.push.deliver = async () => { throw Error("private-subscription"); };
  for (const delay of [20000, 30000, 120000, 600000]) {
    c.advance(delay - 1);
    await queue.pump();
    assert.equal(latest().state, "retry");
    c.advance(1);
    await queue.pump();
  }
  assert.equal(latest().state, "failed");
  assert.equal(latest().retries, 4);
  assert.equal(latest().reason, "network");
  assert.equal(latest().due, null);
});

test("only one live tab receives an alert, fallback shares the ID and late receipts cannot undo a click", async t => {
  const c = setup(t);
  const { queue, tick } = c.start();
  const live = [];
  for (let i = 0; i < 2; i++) {
    const res = Object.assign(new EventEmitter(), { writeHead() {}, end(text) {
      if (text) live.push(JSON.parse(text));
      this.emit("close");
    } });
    queue.live(c.sub.endpoint, res);
  }
  await tick();
  c.add("first");
  await tick();
  await queue.pump();
  assert.equal(live.length, 1);
  assert.equal(c.sent.length, 0);
  c.advance(4000);
  await queue.pump();
  const id = live[0].deliveryId;
  assert.equal(c.sent[0].deliveryId, id);
  assert.equal(queue.receipt("other", id, "shown"), false);
  for (const state of ["shown", "clicked", "shown"]) queue.receipt(c.sub.endpoint, id, state);
  assert.equal(queue.history()[0].state, "clicked");
  c.add("second");
  await tick();
  await queue.pump();
  queue.receipt(c.sub.endpoint, live[1].deliveryId, "shown");
  c.advance(4000);
  await queue.pump();
  assert.equal(c.sent.length, 1);
});

test("reminders recheck pending replies, unread failures and device suppression", async t => {
  const c = setup(t);
  const { queue, tick } = c.start();
  await tick();
  c.add("reply", "completed", true);
  c.add("failed", "failed");
  c.add("resolved", "approval");
  c.add("muted", "failed");
  await tick();
  await queue.pump();
  c.notes.find(n => n.id === "resolved").read = true;
  c.notes.find(n => n.id === "reply").read = true;
  c.notes.find(n => n.id === "failed").read = true;
  c.push.suppression = (_, entry) => entry.targetId.endsWith(":muted") ? "muted" : null;
  c.advance(300000);
  await tick();
  await queue.pump();
  assert.equal(c.sent.length, 5);
  assert.equal(c.sent[4].targetId, "m:reply");
  c.notes.find(n => n.id === "reply").replyPending = false;
  c.advance(600000);
  await tick();
  await queue.pump();
  assert.equal(c.sent.length, 5);
  assert.equal(queue.history()[0].reason, "muted");
});

test("manual test records expired subscriptions without retry", async t => {
  const c = setup(t);
  const { queue } = c.start();
  c.push.deliver = async () => ({ status: 410 });
  assert.equal(await queue.test(c.sub, { event: "test" }), 410);
  assert.equal(queue.history()[0].reason, 410);
  assert.equal(queue.history()[0].due, null);
});

test("successful retry keeps the original HTTP failure for diagnosis", async t => {
  const c = setup(t);
  const { queue, tick } = c.start();
  await tick();
  c.add("later");
  await tick();
  const deliver = c.push.deliver;
  c.push.deliver = async () => ({ status: 503 });
  await queue.pump();
  c.push.deliver = deliver;
  c.advance(5000);
  await queue.pump();
  const [row] = queue.history();
  assert.equal(row.state, "accepted");
  assert.deepEqual(row.failures, [{ at: 1000, reason: 503 }]);
});

test("live display failure falls back only once and permission denial stops delivery", async t => {
  const c = setup(t);
  const { queue, tick } = c.start();
  await tick();
  for (const status of ["failed", "denied"]) {
    let id;
    queue.live(c.sub.endpoint, Object.assign(new EventEmitter(), { writeHead() {}, end(text) {
      id = JSON.parse(text).deliveryId;
      this.emit("close");
    } }));
    c.add(status);
    await tick();
    await queue.pump();
    assert.ok(id);
    queue.receipt(c.sub.endpoint, id, status, "Live");
    await queue.pump();
    assert.equal(c.sent.length, 1);
    if (status === "failed") {
      assert.equal(c.sent[0].deliveryId, id);
      queue.receipt(c.sub.endpoint, id, status, "Live");
      assert.equal(queue.history()[0].state, "accepted");
      assert.equal(queue.history()[0].failures[0].reason, "display");
      queue.receipt(c.sub.endpoint, id, status, "Web Push");
      await queue.pump();
      assert.equal(c.sent.length, 1);
    } else assert.equal(queue.history()[0].reason, "permission");
  }
});

test("resolved approvals and replies cannot retry after a restart", async t => {
  const c = setup(t);
  const first = c.start();
  await first.tick();
  c.add("request", "completed", true);
  c.add("approval", "approval");
  await first.tick();
  first.close();
  const { queue, tick } = c.start();
  await queue.pump();
  assert.equal(c.sent.length, 0);
  c.notes[0].read = true;
  c.notes[1].replyPending = false;
  await tick();
  await queue.pump();
  assert.equal(c.sent.length, 0);
  assert.deepEqual(queue.history().map(row => row.reason), ["resolved", "resolved"]);
});

test("in-app notices merge per thread, dismiss across clients and snooze through a restart", async t => {
  const c = setup(t);
  const first = c.start();
  await first.tick();
  c.add("session");
  await first.tick();
  c.add("second", "failed");
  c.notes[0].targetId = "session";
  await first.tick();
  const list = () => first.queue.notices({ action: "list" });
  assert.equal(list().length, 1);
  const id = list()[0].id;
  first.queue.notices({ action: "schedule", ids:[id], due:601000 });
  assert.equal(list()[0].due, 601000);
  first.close();
  const { queue } = c.start();
  c.advance(600001);
  await queue.pump();
  const pending = queue.notices({ action:"list" });
  assert.equal(pending.length,1);
  assert.equal(pending[0].detail, "Session reminder");
  assert.equal(queue.resolve(pending[0].id).id,"session");
  queue.notices({ action:"dismiss", ids:[pending[0].id] });
  assert.deepEqual(queue.notices({ action:"list" }), []);
  assert.equal(queue.notices({ action:"schedule", due:0 }), null);
});

test("snoozing a reply cancels automatic repeats and answering cancels the snooze", async t => {
  const c = setup(t);
  const { queue, tick } = c.start();
  await tick();
  c.add("question", "completed", true);
  await tick();
  await queue.pump();
  const [notice] = queue.notices({ action: "list" });
  queue.notices({ action: "schedule", ids:[notice.id], due:601000 });
  c.advance(300001);
  await tick();
  await queue.pump();
  assert.equal(c.sent.length, 1);
  c.notes[0].replyPending = false;
  c.advance(300001);
  await tick();
  await queue.pump();
  assert.equal(c.sent.length, 1);
  assert.deepEqual(queue.notices({ action:"list" }), []);
});

test("focused tones respect the original push decision, target, quiet hours and live time window", async t => {
  const c = setup(t);
  let reason = "focused";
  c.push.suppression = () => reason;
  const { queue, tick } = c.start();
  const target = JSON.stringify(["m","pi","one"]);
  const cues = () => queue.tones(c.sub.endpoint, target);
  await tick();
  c.add("one");
  c.notes[0].read = true;
  await tick();
  assert.deepEqual(cues().map(c => c.event), ["completed"]);
  assert.match(cues()[0].project, /^[a-f0-9]{64}$/);
  const payload = require("../web-push.cjs").payloadFor({}, {
    hub: true, kind: "pi", event: "completed", targetId: "m:one"
  }, { project: cues()[0].project, preview: "/project" });
  assert.equal(payload.project, cues()[0].project);
  assert.doesNotMatch(JSON.stringify(payload), /\/project/);
  assert.deepEqual(queue.tones(c.sub.endpoint, "another"), []);
  assert.equal(queue.tones(undefined, target).length, 1);
  reason = "quiet";
  assert.deepEqual(cues(), []);
  reason = "muted";
  assert.deepEqual(cues(), []);
  reason = null;
  c.add("two","failed");
  c.notes[0].targetId = "one";
  await tick();
  await queue.pump();
  assert.equal(c.sent.length, 1);
  reason = "focused";
  assert.deepEqual(cues().map(c => c.event), ["completed"]);
  c.advance(12001);
  assert.deepEqual(cues(), []);
});

test("only an active reply request on an actual notice exposes a Pi reply handle",async t=>{
  const c=setup(t);
  const {queue,tick}=c.start();
  await tick();
  c.add("pending","completed",true);
  await tick();
  const [item]=queue.notices({action:"list"});
  assert.equal(item.request.replyId,"pending");
  assert.equal(item.request.machineId,"m");
  const [later]=queue.notices({action:"schedule",ids:[item.id],due:601000});
  assert.equal(later.request,undefined);
});

test("registered device diagnostics omit subscription endpoints and private chat data",async t=>{
  const c=setup(t);
  c.sub.events=["approval"];
  c.sub.userAgent="iPhone";
  const {queue,tick}=c.start();
  await tick();
  c.add("secret-chat","approval");
  await tick();
  const rows=queue.devices(c.sub.endpoint);
  assert.equal(rows[0].current,true);
  assert.match(rows[0].name,/iPhone/);
  assert.deepEqual(rows[0].events,["approval"]);
  assert.equal(queue.devices("other")[0].current,false);
  assert.doesNotMatch(JSON.stringify(rows),/private-subscription|secret-chat|project/);
});

test("device check uses actual receipt order and retains pending failures across newer deliveries",async t=>{
  const c=setup(t);
  const {queue,tick}=c.start();
  await tick();
  for(const id of ["first","second"]){
    c.add(id);
    await tick();
    await queue.pump();
    c.advance(100);
  }
  assert.equal(queue.receipt(c.sub.endpoint,c.sent[1].deliveryId,"shown"),true);
  c.advance(100);
  assert.equal(queue.receipt(c.sub.endpoint,c.sent[0].deliveryId,"shown"),true);
  assert.equal(queue.devices()[0].shown,1300);
  const deliver=c.push.deliver;
  c.push.deliver=async()=>({status:503});
  c.add("retry");
  await tick();
  await queue.pump();
  c.advance(100);
  c.push.deliver=deliver;
  c.add("accepted");
  await tick();
  await queue.pump();
  const [d]=queue.devices();
  assert.equal(d.state,"accepted");
  assert.deepEqual(d.failed,{at:1300,reason:503});
  assert.equal(d.retryCount,1);
  assert.equal(d.due,6300);
});

test("an explicit deletion purges queued completions and titles before retry",async t=>{
  const c=setup(t);
  const {queue,tick}=c.start();
  await tick();
  c.add("deleted");
  c.notes[0].title="private title";
  c.add("other");
  await tick();
  queue.sample("m",c.notes.slice(0,1),{notifications:{removed:[{kind:"pi",id:"deleted"}]}},[]);
  await queue.pump();
  assert.deepEqual(c.sent.map(row=>row.targetId),["m:other"]);
  assert.doesNotMatch(fs.readFileSync(c.file,"utf8"),/private title/);
});
