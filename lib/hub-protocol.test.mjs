import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { MAX_HUB_TEXT, hubMessage, parseToMachine, parseToHub } = await jiti.import("./hub-protocol.ts");

const project = { projectRoot: "/p/app", cwd: "/p/app-worktrees/x", label: "app" };
const toMachine = [
  { type: "init", machineId: "m1", visible: true, barProjects: ["/p/app"], barFull: false },
  { type: "open-project", requestId: 7, ...project },
  { type: "visibility", visible: false },
  { type: "bar", barProjects: [], barFull: true },
  { type: "confirm-result", requestId: 1, ok: true },
  { type: "prompt-result", requestId: 2, value: "" },
  { type: "prompt-result", requestId: 2, value: null },
  { type: "can-unload", requestId: 0 },
  { type: "open-project-menu" },
];
const toHub = [
  { type: "ready", version: "0.8.1" },
  { type: "active", ...project, dark: true },
  { type: "active", projectRoot: null, cwd: null, label: null, dark: false },
  { type: "open-result", requestId: 7, ok: true },
  { type: "open-result", requestId: 7, ok: false, reason: "superseded" },
  { type: "toggle-bar", ...project },
  { type: "shortcut", index: 0 },
  { type: "shortcut", index: 8 },
  { type: "confirm", requestId: 1, message: "Discard?" },
  { type: "prompt", requestId: 2, message: "Name", value: "" },
  { type: "unload-state", requestId: 0, dirty: true },
  { type: "open-switcher" },
];

test("every message survives the round trip, and only in its own direction", () => {
  for (const [messages, parse, other] of [[toMachine, parseToMachine, parseToHub], [toHub, parseToHub, parseToMachine]]) {
    for (const message of messages) {
      const sent = structuredClone(hubMessage(message));
      assert.equal(sent.source, "pi-web-hub");
      assert.equal(sent.protocol, 1);
      assert.deepEqual(parse(sent), message);
      assert.equal(other(sent), null, message.type);
    }
  }
});

test("a message without one of its fields, or with another type in it, is refused", () => {
  for (const [messages, parse] of [[toMachine, parseToMachine], [toHub, parseToHub]]) {
    for (const message of messages) {
      for (const key of Object.keys(message)) {
        if (key === "reason") continue;
        const rest = Object.fromEntries(Object.entries(message).filter(([name]) => name !== key));
        assert.equal(parse(hubMessage(rest)), null, `${message.type} without ${key}`);
        assert.equal(parse(hubMessage({ ...message, [key]: { nested: true } })), null, `${message.type} with an object as ${key}`);
      }
    }
  }
  assert.equal(parseToHub(hubMessage({ type: "open-result", requestId: 1, ok: false, reason: 3 })), null);
});

test("dialog locale is optional, bounded and passed to the Hub", () => {
  for (const type of ["confirm", "prompt"]) {
    const message = { type, message: "Continue?", language: "es-MX", requestId: 2, ...(type === "prompt" ? { value: "" } : {}) };
    assert.deepEqual(parseToHub(hubMessage(message)), message);
    assert.equal(parseToHub(hubMessage({ ...message, language: "x".repeat(100) })), null);
    assert.equal(parseToHub(hubMessage({ ...message, language: {} })), null);
  }
});

test("the chat on screen is optional", () => {
  const message = { type: "active", ...project, dark: true, conversation: { kind: "pi", id: "s1", title: "A chat" } };
  assert.deepEqual(parseToHub(hubMessage(message)), message);
  assert.equal(parseToHub(hubMessage({ ...message, conversation: { kind: "pi" } })), null);
});

test("anything that is not this protocol is refused", () => {
  const good = hubMessage({ type: "can-unload", requestId: 1 });
  assert.notEqual(parseToMachine(good), null);
  for (const bad of [{ ...good, protocol: 2 }, { ...good, protocol: "1" }, { ...good, protocol: undefined }, { ...good, source: "react-devtools" }, { ...good, type: "constructor" }, { ...good, type: "toString" }, null, undefined, "init", 1, []]) {
    assert.equal(parseToMachine(bad), null);
    assert.equal(parseToHub(bad), null);
  }
});

test("limits", () => {
  const confirm = (message) => parseToHub(hubMessage({ type: "confirm", requestId: 1, message }));
  assert.notEqual(confirm("x".repeat(MAX_HUB_TEXT)), null);
  assert.equal(MAX_HUB_TEXT, 4000);
  assert.equal(confirm("x".repeat(4001)), null);
  assert.equal(parseToHub(hubMessage({ type: "prompt", requestId: 1, message: "x".repeat(4001), value: "" })), null);
  for (const index of [9, -1, 1.5, NaN, "1"]) assert.equal(parseToHub(hubMessage({ type: "shortcut", index })), null, String(index));
  for (const requestId of [-1, 1.5, NaN, Infinity, "1"]) assert.equal(parseToMachine(hubMessage({ type: "can-unload", requestId })), null, String(requestId));
  // A project without a folder cannot be opened or kept in the bar.
  assert.equal(parseToMachine(hubMessage({ type: "open-project", requestId: 1, ...project, projectRoot: "" })), null);
  assert.equal(parseToHub(hubMessage({ type: "toggle-bar", ...project, cwd: "" })), null);
  assert.equal(parseToMachine(hubMessage({ type: "bar", barProjects: ["/a", 1], barFull: false })), null);
});

test("fields nobody asked for are dropped", () => {
  assert.deepEqual(parseToMachine({ ...hubMessage({ type: "visibility", visible: true }), origin: "https://evil.test" }), { type: "visibility", visible: true });
});
