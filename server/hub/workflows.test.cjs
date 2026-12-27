"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { createWorkflows } = require("./workflows.cjs");
const step = { kind: "codex", model: "", text: "Check", after: [], when: "success", minutes: 1, retries: 1 };
function setup(t, steps = [step], limit = 4) {
  const dir = fs.mkdtempSync(join(tmpdir(), "hub-workflow-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = { cwd: "/repo", projectRoot: "/repo" };
  const machines = ["a", "b"].map((id) => ({
    id,
    grantId: "private-" + id,
    address: "example.com",
    connection: "online",
    projects: [project],
  }));
  const calls = [];
  let clock = 1000;
  const replies = [];
  const nodes = machines.map((m) => ({
    async json(method, path, body) {
      calls.push({ machine: m.id, method, path, body });
      const reply = replies.shift();
      if (!reply) throw Error("offline");
      return { status: 200, body: await reply };
    },
  }));
  const file = join(dir, "flow.json");
  const create = () =>
    createWorkflows({
      file,
      status: { state: () => ({ machines }) },
      store: { snapshot: () => ({ machines }) },
      ports: { upstream: (id) => nodes[id === "a" ? 0 : 1] },
      interval: 0,
      now: () => clock,
    });
  const api = create();
  const start = {
    action: "start",
    confirm: true,
    plan: { name: "Test", steps },
    targets: steps.map((_, i) => ({ ...project, machineId: machines[i % 2].id })),
    limit,
  };
  const event = (event, id = "one") => ({
    messages: [{ type: "notifications", notifications: [{ kind: "codex", targetId: id, cwd: project.cwd, event }] }],
  });
  return {
    api,
    file,
    create,
    calls,
    machines,
    replies,
    start,
    event,
    advance: (ms) => {
      clock += ms;
    },
  };
}
test("background steps survive restart and transfer only an acknowledged response after approval", async (t) => {
  const { api, file, create, calls, replies, start, event } = setup(t, [
    step,
    { ...step, manual: true, kind: "claude", after: [0] },
  ]);
  const first = api.action(start).run;
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(file, "utf8").includes("private-a"));
  replies.push(
    { threadId: "one" },
    event("completed"),
    { workflowResult: { status:"completed", text:"Checked", truncated:true } },
    { sessionId: "two" },
  );
  await api.tick();
  api.close();
  const next = create();
  await next.tick();
  await next.tick();
  assert.equal(next.view().run.phase, "approval");
  assert.throws(() => next.action({ action: "approve", confirm: true, revision: first.revision }));
  next.action({ action: "approve", confirm: true, revision: next.view().run.revision });
  await next.tick();
  assert.deepEqual(
    calls.filter((c) => c.method === "POST").map((c) => c.machine),
    ["a", "b"],
  );
  assert.match(calls.at(-1).body.text, /Checked/);
  assert.equal(next.view().run.steps[1].id, "two");
});
test("lost start and restart mid-POST can never trigger another launch", async (t) => {
  const { api, create, replies, start, calls } = setup(t);
  let finish;
  replies.push(new Promise((resolve) => (finish = resolve)));
  api.action(start);
  const task = api.tick();
  api.close();
  const next = create();
  finish({ threadId: "old" });
  await task;
  await next.tick();
  assert.equal(next.view().run.phase, "unknown");
  assert.equal(calls.length, 1);
  assert.throws(() => next.action(start));
});
test("retry only a confirmed failure with backoff and never exceed launch budget", async (t) => {
  const { api, replies, start, calls, event, advance } = setup(t, [step, { ...step, when: "failure", after: [0] }], 2);
  api.action(start);
  replies.push({ threadId: "one" }, event("failed"), { workflowResult: {status:"failed",text:"",truncated:false} }, { threadId: "two" }, event("failed", "two"), {
    workflowResult: {status:"failed",text:"",truncated:false},
  });
  await api.tick();
  await api.tick();
  await api.tick();
  assert.equal(calls.length, 3);
  advance(15001);
  await api.tick();
  await api.tick();
  await api.tick();
  assert.equal(api.view().run.phase, "budget");
  assert.equal(calls.filter((c) => c.method === "POST").length, 2);
});
test("a replaced destination or malformed plan does not receive instructions", async (t) => {
  const { api, machines, start, calls } = setup(t);
  assert.throws(() => api.action({ ...start, plan: { name: "bad", steps: [{ ...step, after: [0] }] } }));
  api.action(start);
  machines[0].grantId = "new";
  await api.tick();
  assert.equal(calls.length, 0);
});
test("pausing during submission retains the receipt and prevents further requests", async (t) => {
  const { api, replies, start, calls } = setup(t);
  api.action(start);
  replies.push({ threadId: "one" });
  const run = api.tick();
  api.action({ action: "pause", revision: api.view().run.revision });
  await run;
  await api.tick();
  assert.equal(calls.length, 1);
  assert.equal(api.view().run.steps[0].id, "one");
  assert.equal(api.view().run.phase, "paused");
});
test("estimated budget stops before a second launch and rejects invalid skill names", async (t) => {
  const { api, start, replies, event, calls } = setup(t, [{ ...step, skill: "review" }, step]);
  assert.throws(() => api.action({ ...start, plan: { ...start.plan, steps: [{ ...step, skill: "bad/name" }, step] } }));
  api.action({ ...start, budget: 100, estimate: 60 });
  replies.push({ threadId: "one" }, event("completed"), { workflowResult:{status:"completed",text:"Done",truncated:false} });
  await api.tick();
  await api.tick();
  await api.tick();
  assert.equal(api.view().run.phase, "budget");
  assert.match(calls[0].body.text, /\$review/);
  assert.equal(calls.filter((c) => c.method === "POST").length, 1);
});
test("a damaged saved launch receipt never falls back to fresh execution", async (t) => {
  const { api, file, create, start, calls } = setup(t);
  api.action(start);
  api.close();
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  state.runs[0].attempts = 1;
  fs.writeFileSync(file, JSON.stringify(state));
  const next = create();
  await next.tick();
  assert.throws(() => next.view(), /unavailable/);
  assert.equal(calls.length, 0);
});

test("a later failure or legacy preview cannot trigger a retry of an unverified Codex step", async t => {
  for (const result of [{ recentMessages: [] }, { workflowResult: { status: "completed", text: "Done" } }]) {
    const { api, start, event, replies, calls, advance } = setup(t);
    api.action(start);
    replies.push({ threadId: "one" }, event("failed"), result);
    await api.tick();
    await api.tick();
    advance(15001);
    await api.tick();
    assert.equal(api.view().run.phase, "paused");
    assert.equal(calls.filter(c => c.method === "POST").length, 1);
  }
});
