import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const dock = await createJiti(import.meta.url).import("./chat-dock.ts");
const Component = () => null;
const item = (id, order, group, engines = ["pi"]) => ({ id, order, ...(group ? { group } : {}), engines, icon: null, label: id, Menu: Component });
const ids = (items) => items.map((entry) => entry.id);

test("chatDockItems keeps only the engine's items", () => {
  const items = [item("a", 1, "x", ["pi"]), item("b", 2, "x", ["claude", "codex"]), item("c", 3, "x", ["pi", "codex"])];
  assert.deepEqual(ids(dock.chatDockItems(items, "pi")), ["a", "c"]);
  assert.deepEqual(ids(dock.chatDockItems(items, "codex")), ["b", "c"]);
  assert.deepEqual(ids(dock.chatDockItems(items, "claude")), ["b"]);
  assert.deepEqual(dock.chatDockItems([], "pi"), []);
});

test("chatDockItems orders groups by their lowest order, then items by order, stably", () => {
  const items = [
    item("later-group", 50, "z"), item("task-history", 20, "task"), item("solo", 15), item("task-new", 10, "task"),
    item("z-first", 5, "z"), item("tie-1", 30, "t"), item("tie-2", 30, "t"),
  ];
  // z (lowest 5) → task (10) → solo (15, its own group) → t (30); ties keep list order.
  assert.deepEqual(ids(dock.chatDockItems(items, "pi")), ["z-first", "later-group", "task-new", "task-history", "solo", "tie-1", "tie-2"]);
  // Groups with the same lowest order keep their first-listed position.
  assert.deepEqual(ids(dock.chatDockItems([item("b1", 1, "b"), item("a1", 1, "a"), item("b2", 2, "b")], "pi")), ["b1", "b2", "a1"]);
});

test("chatDockItems rejects duplicate ids outside production and keeps the first in production", (t) => {
  const items = [item("dup", 2, "g"), item("other", 1, "g"), item("dup", 0, "g")];
  const previous = process.env.NODE_ENV;
  t.after(() => { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; });
  process.env.NODE_ENV = "development";
  assert.throws(() => dock.chatDockItems(items, "pi"), /Duplicate chat dock item id "dup"/);
  process.env.NODE_ENV = "production";
  const logged = t.mock.method(console, "error", () => {});
  const result = dock.chatDockItems(items, "pi");
  assert.deepEqual(ids(result), ["other", "dup"]);
  assert.equal(result[1].order, 2);
  assert.equal(logged.mock.callCount(), 1);
});

test("nextDockIndex roves with wrap-around, Home and End", () => {
  assert.equal(dock.nextDockIndex(0, "ArrowRight", 3), 1);
  assert.equal(dock.nextDockIndex(2, "ArrowRight", 3), 0);
  assert.equal(dock.nextDockIndex(0, "ArrowLeft", 3), 2);
  assert.equal(dock.nextDockIndex(2, "ArrowLeft", 3), 1);
  assert.equal(dock.nextDockIndex(1, "Home", 3), 0);
  assert.equal(dock.nextDockIndex(0, "End", 3), 2);
  assert.equal(dock.nextDockIndex(0, "ArrowRight", 1), 0);
  assert.equal(dock.nextDockIndex(1, "x", 3), 1);
  assert.equal(dock.nextDockIndex(0, "End", 0), -1);
});

test("dockMenuLeft left-aligns to the icon, flips at the right bound and clamps to the column", () => {
  const bounds = { left: 300, right: 700 };
  assert.equal(dock.dockMenuLeft({ left: 310, right: 338 }, 200, bounds), 310);
  assert.equal(dock.dockMenuLeft({ left: 600, right: 628 }, 200, bounds), 428);
  assert.equal(dock.dockMenuLeft({ left: 100, right: 128 }, 200, bounds), 300);
  assert.equal(dock.dockMenuLeft({ left: 310, right: 338 }, 500, bounds), 300);
});
