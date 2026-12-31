import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const { hubHome, waitingCount } = await jiti.import("./hub-home.ts");
const { stepTrail, visitChat } = await jiti.import("./hub-trail.ts");

const machine = (id, connection = "online") => ({ id, name: id, address: "", port: 1, connection, reason: null, code: null, working: 0, approval: 0, projects: [] });
const project = (machineId, name, more) => ({ key: JSON.stringify([machineId, `/${name}`]), machineId, projectRoot: `/${name}`, cwd: `/${name}`, label: name, favorite: false, hidden: false, closed: false, ...more });
const row = (id, root, updatedAt, more) => ({ kind: "pi", id, title: `Title ${id}`, cwd: root, projectRoot: root, updatedAt, ...more });

test("projects come with their latest chats, by what happened last, and what waits is on top", () => {
  const hub = { machines: [machine("a"), machine("b", "offline")], bar: [], catalog: { revision: 1, groups: [], projects: [project("a", "quiet"), project("a", "shop"), project("a", "docs", { favorite: true }), project("b", "far")] } };
  const view = hubHome(hub, true, {
    a: {
      recent: [row("s1", "/shop", 50), row("s2", "/shop", 40), row("s3", "/shop", 30), row("d1", "/docs", 90), row("w", "/docs", 95, { bot: true }), row("lead", "/x/bots/lead-0a1b2c/workspace", 99)],
      tasks: [row("s3", "/shop", 0, { state: "working", title: "" }), row("s4", "/shop", 45, { state: "approval", snippet: "Merge?" }), row("w", "/docs", 95, { state: "approval" }),
        row("lead", "/x/bots/lead-0a1b2c/workspace", 98, { state: "approval", botTask: true })],
    },
    b: { recent: [row("f1", "/far", 1000)], tasks: [row("f1", "/far", 1000, { state: "working" })] },
  });
  assert.deepEqual(view.projects.map(({ entry }) => entry.label), ["docs", "shop", "quiet", "far"]);
  const [docs, shop, quiet, far] = view.projects;
  assert.deepEqual(docs.chats.map(({ id }) => id), ["d1"], "what a Bot started is not the user's");
  assert.equal(docs.favorite, true);
  // Waiting and running ones always, then the newest; a run keeps the title and time its chat has.
  assert.deepEqual(shop.chats.map(({ id }) => id), ["s4", "s3"]);
  assert.equal(shop.chats[1].title, "Title s3"); assert.equal(shop.chats[1].updatedAt, 30);
  assert.deepEqual(quiet.chats, []);
  assert.equal(far.online, false); assert.equal(far.chats[0].state, undefined, "nobody knows whether it still runs");
  assert.deepEqual(view.waiting.map(({ id, machineId }) => [machineId, id]), [["a", "lead"], ["a", "s4"]]);
  assert.equal(view.running, 1);
});

test("what Bots ask counts as waiting, but a chat of theirs only once", () => {
  const count = (more, live = true) => waitingCount({ machines: [{ ...machine("a"), ...more }], bar: [] }, live);
  const bots = [{ projectRoot: "/lead", label: "Lead", state: "approval", text: "", parts: [["needYou", 2], ["running", 3]] }];
  assert.equal(count({ bots }), 2);
  assert.equal(count({ bots, approval: 1 }), 2, "one of the two is a chat");
  assert.equal(count({ bots, approval: 1, projects: [{ approval: 1 }] }), 3);
  assert.equal(count({ approval: 4 }), 4);
  assert.equal(count({ bots: [{ ...bots[0], parts: undefined }] }), 1);
  assert.equal(count({ bots }, false), 0);
  assert.equal(count({ bots, connection: "offline" }), 0);
});

test("swiping goes back through the chats and forth again, and staying in one makes it the latest", () => {
  const chat = (id, machineId = "a") => ({ ...row(id, "/p", 1), machineId });
  let trail = { list: [], current: null, swipedAt: 0 }, now = 100_000;
  for (const id of ["one", "two", "three"]) trail = visitChat(trail, chat(id), now);
  const ids = () => trail.list.map(({ id }) => id), all = () => true;
  assert.deepEqual(ids(), ["three", "two", "one"]);
  assert.equal(stepTrail(trail, "newer", all, now), null);

  const go = (direction, isUp = all) => { const next = stepTrail(trail, direction, isUp, now); trail = next.trail; trail = visitChat(trail, next.chat, now + 200); now += 1000; return next.chat.id; };
  assert.equal(go("older"), "two");
  assert.equal(go("older"), "one");
  assert.equal(stepTrail(trail, "older", all, now), null);
  assert.equal(go("newer"), "two");
  // It stayed: from here the one before is the last it was in, not the next of the old order.
  now += 60_000;
  assert.equal(go("older"), "three");
  now += 60_000;
  assert.equal(go("older"), "two");

  // A chat without an id yet: back leads to the last one. Those of a machine that is away are passed over.
  now += 60_000;
  trail = visitChat(trail, chat("away", "b"), now);
  trail = visitChat(trail, null, now);
  assert.equal(stepTrail(trail, "older", ({ machineId }) => machineId !== "b", now).chat.id, "two");
  assert.equal(stepTrail(trail, "newer", all, now), null);
});
