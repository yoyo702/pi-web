import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { fileURLToPath } from "node:url";
const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const { parseBottomBar, addBottomBarEntry, removeBottomBarEntry, moveBottomBarEntry, bottomBarWorkspace, syncBottomBarEntries, bottomBarShortcut, BOTTOM_BAR_MAX } = await jiti.import("./bottom-bar.ts");

const ws = (name) => ({ id: `/p/${name}`, projectRoot: `/p/${name}`, cwd: `/p/${name}`, label: name, sessionId: null, lastActive: 0 });
const build = (...names) => names.reduce((list, name) => addBottomBarEntry(list, ws(name)), []);
const ids = (list) => list.map((entry) => entry.label);

test("add keeps order, ignores duplicates and respects the cap", () => {
  const list = build("a", "b");
  assert.deepEqual(ids(list), ["a", "b"]);
  assert.equal(addBottomBarEntry(list, ws("a")), list);
  let full = [];
  for (let i = 0; i < BOTTOM_BAR_MAX + 5; i++) full = addBottomBarEntry(full, ws(`p${i}`));
  assert.equal(full.length, BOTTOM_BAR_MAX);
});

test("remove returns the same list when the id is unknown", () => {
  const list = build("a", "b");
  assert.deepEqual(ids(removeBottomBarEntry(list, "/p/a")), ["b"]);
  assert.equal(removeBottomBarEntry(list, "/p/zzz"), list);
});

test("move places the source before or after the target", () => {
  const list = build("a", "b", "c", "d");
  assert.deepEqual(ids(moveBottomBarEntry(list, "/p/a", "/p/c", "after")), ["b", "c", "a", "d"]);
  assert.deepEqual(ids(moveBottomBarEntry(list, "/p/d", "/p/a", "before")), ["d", "a", "b", "c"]);
  assert.deepEqual(ids(moveBottomBarEntry(list, "/p/c", "/p/a", "after")), ["a", "c", "b", "d"]);
});

test("move that changes nothing returns the same list", () => {
  const list = build("a", "b", "c");
  assert.equal(moveBottomBarEntry(list, "/p/a", "/p/a", "after"), list);
  assert.equal(moveBottomBarEntry(list, "/p/a", "/p/b", "before"), list);
  assert.equal(moveBottomBarEntry(list, "/p/b", "/p/a", "after"), list);
  assert.equal(moveBottomBarEntry(list, "/p/x", "/p/a", "after"), list);
});

test("parse drops malformed and duplicate entries", () => {
  assert.deepEqual(parseBottomBar(null), []);
  assert.deepEqual(parseBottomBar("not json"), []);
  assert.deepEqual(parseBottomBar('{"a":1}'), []);
  const parsed = parseBottomBar(JSON.stringify([{ projectRoot: "/p/a", cwd: "/p/a", label: "a" }, { projectRoot: "/p/a", cwd: "/p/a2" }, { cwd: "/x" }, null, { projectRoot: "/p/b", cwd: "/p/b" }]));
  assert.deepEqual(parsed.map((entry) => entry.id), ["/p/a", "/p/b"]);
  assert.equal(parsed[1].label, "/p/b");
});

test("a tab of a closed project is rebuilt from what it remembers", () => {
  const entry = build("a")[0];
  assert.equal(bottomBarWorkspace(entry, [ws("a")]).open, true);
  const closed = bottomBarWorkspace(entry, []);
  assert.equal(closed.open, false);
  assert.equal(closed.workspace.cwd, "/p/a");
});

test("sync follows a rename of an open project and leaves closed ones alone", () => {
  const list = build("a", "b");
  assert.equal(syncBottomBarEntries(list, [ws("a"), ws("b")]), list);
  assert.equal(syncBottomBarEntries(list, []), list);
  const synced = syncBottomBarEntries(list, [{ ...ws("a"), label: "Renamed", cwd: "/p/a/sub" }]);
  assert.deepEqual(synced.map((entry) => [entry.label, entry.cwd]), [["Renamed", "/p/a/sub"], ["b", "/p/b"]]);
  assert.equal(synced[1], list[1]);
});

test("the shortcut is Ctrl+Alt+digit alone, by key position, and not under a dialog", () => {
  let dialogs = [];
  globalThis.document = { querySelectorAll: () => dialogs };
  const press = (init = {}, altGraph = false) => bottomBarShortcut({ ctrlKey: true, altKey: true, metaKey: false, shiftKey: false, isComposing: false, defaultPrevented: false, code: "Digit2", key: "\u2122", getModifierState: () => altGraph, ...init });
  assert.equal(press(), 1);
  assert.deepEqual(["Digit1", "Digit9", "Digit0", "Numpad1", "KeyA"].map((code) => press({ code })), [0, 8, null, null, null]);
  for (const init of [{ ctrlKey: false }, { altKey: false }, { metaKey: true }, { shiftKey: true }, { isComposing: true }, { defaultPrevented: true }]) assert.equal(press(init), null);
  assert.equal(press({}, true), null);
  dialogs = [{ checkVisibility: () => false }];
  assert.equal(press(), 1);
  dialogs = [{ checkVisibility: () => true }];
  assert.equal(press(), null);
});
