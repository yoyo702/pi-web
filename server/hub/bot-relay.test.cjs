"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { startFakeMachine, readBody } = require("./fixtures/fake-machine.cjs");
const { createBotRelay } = require("./bot-relay.cjs");
const { createHubStatus } = require("./status.cjs");
const { openStore } = require("./store.cjs");
const { createUpstream } = require("./upstream.cjs");

async function until(condition, what = String(condition)) {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
const project = (root) => ({ projectRoot: root, cwd: root, label: path.basename(root), state: "idle", working: 0, approval: 0, failed: 0 });
const reply = (res, status, body) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };

/** A hub with two machines; `got` is what each one was sent, `answers` what it says to a call. */
async function setup(t) {
  const store = openStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-test-hub-bots-")), "hub"));
  const machines = [], upstreams = new Map();
  for (const name of ["home", "lab"]) {
    const machine = await startFakeMachine();
    t.after(() => machine.close());
    Object.assign(machine, { got: [], answers: async () => [200, {}] });
    machine.route("/api/hub-link/bots", async (req, res) => {
      const body = JSON.parse(await readBody(req));
      machine.got.push(body);
      if (body.op === "directory" || body.op === "answer") return reply(res, 200, {});
      const [status, answer] = await machine.answers(body);
      reply(res, status, answer);
    });
    machine.setSummary({ projects: [project(`/${name}/app`)] });
    machine.id = store.addMachine({ name, address: machine.address, ...machine.grant, fingerprint: null, plainHttpAccepted: false }).id;
    machine.directories = () => machine.got.filter((body) => body.op === "directory").map((body) => body.machines);
    machine.call = (id, to, op, input = {}) => machine.sendStatus(`data: ${JSON.stringify({ type: "bot_call", id, to, op, input })}\n\n`);
    machine.answer = async (id) => { await until(() => machine.got.some((body) => body.op === "answer" && body.id === id), `answer ${id}`); return machine.got.find((body) => body.id === id); };
    machines.push(machine);
  }
  const upstreamFor = (id) => {
    if (!upstreams.has(id)) upstreams.set(id, createUpstream(store.snapshot().machines.find((machine) => machine.id === id)));
    return upstreams.get(id);
  };
  let relay;
  const start = () => {
    const status = createHubStatus({ store, upstreamFor: ({ id }) => upstreamFor(id), onMessage: (id, message) => { void relay.receive(id, message); } });
    relay = createBotRelay({ status, upstreamFor });
    t.after(() => { relay.stop(); status.stop(); for (const upstream of upstreams.values()) upstream.destroy(); });
  };
  return { machines, store, start };
}

test("each machine hears of the others and of what changes there", async (t) => {
  const { machines: [home, lab], start } = await setup(t);
  start();
  const known = () => home.directories().at(-1)?.[0];
  await until(() => known()?.state === "online", "lab is online");
  assert.deepEqual(known(), { id: lab.id, name: "lab", state: "online", projects: [{ projectRoot: "/lab/app", label: "app" }] });
  const count = home.directories().length;
  lab.setSummary({ other: { working: 3, approval: 0 } });
  lab.setSummary({ projects: [project("/lab/app"), project("/lab/web")] });
  await until(() => known().projects.length === 2, "the new project");
  assert.equal(home.directories().length, count + 1, "activity alone is no news");
  await lab.close();
  await until(() => known().state === "offline", "lab is offline");
});

test("a call reaches the other machine once, with who asks, and its answer comes back", async (t) => {
  const { machines: [home, lab], start } = await setup(t);
  start();
  await until(() => home.directories().at(-1)?.[0].state === "online", "online");
  lab.answers = async (body) => body.op === "merge" ? [409, { error: "conflict" }] : [200, { echo: body.input }];
  home.call("1", lab.id, "start", { a: 1 });
  assert.deepEqual(await home.answer("1"), { op: "answer", id: "1", status: 200, body: { echo: { a: 1 } } });
  assert.deepEqual(lab.got.filter((body) => body.op === "start"), [{ op: "start", from: { id: home.id, name: "home" }, input: { a: 1 } }]);
  home.call("2", lab.id, "merge");
  assert.deepEqual(await home.answer("2"), { op: "answer", id: "2", status: 409, body: { error: "conflict" } });
  // Its session expired: nothing was done, so the call is sent again.
  lab.restart();
  home.call("3", lab.id, "stop");
  assert.equal((await home.answer("3")).status, 200);
  // Only what Bots need, and never a machine itself.
  home.call("4", lab.id, "directory");
  assert.equal((await home.answer("4")).status, 400);
  home.call("5", home.id, "start");
  assert.match((await home.answer("5")).error, /不在 Hub/);
  await lab.close();
  home.call("6", lab.id, "start");
  assert.equal(typeof (await home.answer("6")).error, "string");
});

test("a machine without Bots of other machines is marked, until it comes back updated", async (t) => {
  const { machines: [home, lab], start } = await setup(t);
  let old = true;
  const current = lab.got;
  lab.route("/api/hub-link/bots", async (req, res) => {
    const body = JSON.parse(await readBody(req));
    if (old) { res.writeHead(404, { "Content-Type": "text/html" }); return res.end("<!doctype html>"); }
    current.push(body);
    reply(res, 200, {});
  });
  start();
  await until(() => home.directories().at(-1)?.[0].state === "too_old", "too old");
  home.call("1", lab.id, "start");
  assert.match((await home.answer("1")).error, /太旧/);
  old = false;
  lab.dropConnections();
  await until(() => home.directories().at(-1)?.[0].state === "online", "updated");
  await until(() => lab.directories().length > 0, "hears of the others too");
});
