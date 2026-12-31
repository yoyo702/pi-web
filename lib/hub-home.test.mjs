import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const { hubHome, projectChats, railCounts, waitingCount } = await jiti.import("./hub-home.ts");
const { stepTrail, visitChat } = await jiti.import("./hub-trail.ts");

const machine = (id, connection = "online") => ({ id, name: id, address: "", port: 1, connection, reason: null, code: null, working: 0, approval: 0, projects: [] });
const project = (machineId, name, more) => ({ key: JSON.stringify([machineId, `/${name}`]), machineId, projectRoot: `/${name}`, cwd: `/${name}`, label: name, favorite: false, hidden: false, closed: false, ...more });
const row = (id, root, updatedAt, more) => ({ kind: "pi", id, title: `Title ${id}`, cwd: root, projectRoot: root, updatedAt, ...more });

const DAY = 86_400_000, NOW = 100 * DAY, at = (days) => NOW - days * DAY;
const LEAD = "/x/bots/lead-0a1b2c/workspace";

test("chats go by time, projects keep their places, and what waits is on top", () => {
  const groups = [{ id: "g", name: "Work", projectRoots: [project("a", "shop").key, project("a", "old").key], updatedAt: 1, revision: 1 }];
  const hub = { bar: [], catalog: { revision: 1, groups, projects: [project("a", "alone"), project("a", "old"), project("a", "shop"), project("a", "docs", { favorite: true }), project("b", "far")] },
    machines: [{ ...machine("a"), projects: [{ projectRoot: "/shop", state: "working" }], bots: [{ projectRoot: LEAD, label: "Lead", state: "working", text: "" }] }, machine("b", "offline")] };
  const results = {
    a: {
      recent: [row("s1", "/shop", at(1)), row("s3", "/shop", at(3)), row("d1", "/docs", at(9)), row("cli", "/alone", at(0.5), { outside: true }), row("old", "/old", at(8)),
        row("w", "/docs", at(0), { bot: true }), row("lead", LEAD, at(0))],
      tasks: [row("s3", "/shop", 0, { state: "working", title: "" }), row("s4", "/shop", at(2), { state: "approval", snippet: "Merge?" }), row("w", "/docs", at(0), { state: "approval" }),
        row("t1", LEAD, at(1), { state: "completed", botTask: true, title: "Lead · Update the guide" }), row("t2", LEAD, at(2), { state: "working", botTask: true, title: "Lead · Fix the login" }),
        row("t3", LEAD, at(2), { state: "approval", botTask: true, title: "Lead · Which provider?" }),
        row("t4", LEAD, at(0.5), { state: "failed", botTask: true, title: "Lead · Failed lately" }), row("t5", LEAD, at(1.5), { state: "failed", botTask: true, title: "Lead · Failed long ago" }), row("lead", LEAD, at(0), { state: "completed" }), row("new", "/shop", 0, { state: "working", title: "Bot work that has just begun" })],
    },
    b: { recent: [row("f1", "/far", at(20))], tasks: [row("f1", "/far", at(20), { state: "working" })] },
  };
  const view = hubHome(hub, true, results, NOW);
  assert.deepEqual(view.waiting.map(({ id }) => id), ["s4", "t3"], "what a Bot's work waits for is asked in the Bot's chat");
  // A run has the title of its chat and is going on now; nothing from outside, nothing twice.
  assert.deepEqual(view.recent.map(({ id }) => id), ["s1", "s3", "old", "d1", "f1"]);
  assert.equal(view.recent[1].title, "Title s3"); assert.equal(view.recent[1].state, "working");
  assert.equal(view.recent[4].state, undefined, "nobody knows whether it still runs");
  assert.deepEqual([...view.botTasks.values()].flat().map(({ title, state }) => [title, state]), [["Failed lately", "failed"], ["Fix the login", "working"], ["Update the guide", "completed"]]);
  assert.deepEqual([...view.botChats.values()].flat().map(({ id }) => id), ["lead"]);
  // Nobody can say yet whose the new one is.
  assert.deepEqual(view.unknown.map((key) => JSON.parse(key)[2]), ["s4", "new"]);
  // Of a machine that is away nothing is put aside.
  assert.deepEqual(view.sections.map(({ name, projects }) => [name, projects.map(({ entry }) => entry.label)]), [["Favorites", ["docs"]], ["Work", ["shop"]], ["Ungrouped", ["alone", "far"]]]);
  assert.deepEqual(view.idle.map(({ entry }) => entry.label), ["old"]);
  assert.equal(view.sections[1].projects[0].state, "working");
  // Each project shows the chat that something goes on in, or its latest.
  assert.deepEqual(view.sections[1].projects[0].chat.id, "s4");
  assert.equal(view.sections[2].projects[0].chat, undefined, "one from outside is no chat of the user's");
  assert.deepEqual(hubHome(hub, true, results, NOW, project("a", "old").key).idle, [], "the one on screen stays in its place");
  assert.deepEqual(hubHome(hub, true, {}, NOW).idle, [], "before a machine answered nothing is known");
});

test("a chat the user renamed keeps its name now, whatever its notice says", () => {
  const hub = { bar: [], catalog: { revision: 1, groups: [], projects: [project("a", "shop")] }, machines: [machine("a")] };
  const view = hubHome(hub, true, { a: { recent: [row("s1", "/shop", at(1), { title: "Refund flow" })], tasks: [row("s1", "/shop", at(0), { state: "working", title: "Why does the refund fail" })] } }, NOW);
  assert.deepEqual(view.recent.map(({ title, state }) => [title, state]), [["Refund flow", "working"]]);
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

test("a project's own chats leave out what Bots started and what came from outside, unless something goes on in it", () => {
  const rows = [row("old", "/p", at(3)), row("cli", "/p", at(1), { outside: true }), row("work", "/p", at(0), { bot: true }), row("cli2", "/p", at(2), { outside: true }), row("t", "/p", at(0), { kind: "terminal" })];
  const tasks = [row("cli2", "/p", at(0.1), { state: "approval", snippet: "Go on?" }), row("bt", "/p", at(0), { state: "working", botTask: true })];
  assert.deepEqual(projectChats(rows, tasks, "a").map(({ id, state, machineId }) => [id, state, machineId]), [["cli2", "approval", "a"], ["old", undefined, "a"]]);
});

test("the icons count what waits among the projects and among the Bots apart", () => {
  const hub = { bar: [], machines: [{ ...machine("a"), approval: 3, projects: [{ approval: 1, working: 1 }, { approval: 1, working: 0 }], bots: [{ state: "approval", parts: [["needsYou", 1]] }, { state: "working" }] }, { ...machine("b", "offline"), projects: [{ approval: 5, working: 1 }] }] };
  assert.deepEqual(railCounts(hub, true), { home: 3, bots: { waiting: 1, working: true }, projects: { waiting: 2, working: true } });
  assert.deepEqual(railCounts(hub, false), { home: 0, bots: { waiting: 0, working: false }, projects: { waiting: 0, working: false } });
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
