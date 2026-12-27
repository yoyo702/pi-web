import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

// public/sw.js run against a fake worker scope: handlers are captured, clients are plain objects.
function loadWorker(windows, failure) {
  const handlers = {};
  const opened = [];
  const shown = [];
  const self = {
    location: { origin: "https://pi.example.ts.net" },
    addEventListener: (type, handler) => { handlers[type] = handler; },
    skipWaiting: () => undefined,
    registration: {
      getNotifications: async () => shown.filter(n => !n.closed),
      showNotification: async (title, options) => { shown.push({ title, ...options, close() { this.closed = true; } }); } },
    clients: {
      claim: async () => undefined,
      matchAll: async () => windows,
      openWindow: async (url) => { opened.push(url); return {}; },
    },
  };
  if (failure) {
    self.registration.pushManager = { getSubscription: async () => ({ endpoint: "device" }) };
    self.registration.showNotification = () => { throw Object.assign(new Error(), { name: failure.name }); };
  }
  const fetch = async (_, init) => failure?.receipts.push(JSON.parse(init.body));
  vm.runInNewContext(readFileSync(new URL("../public/sw.js", import.meta.url), "utf8"), { self, URL, Date, fetch });
  const dispatch = async (type, event) => {
    let done = Promise.resolve();
    handlers[type]({ ...event, waitUntil: (promise) => { done = promise; } });
    await done;
  };
  return { dispatch, opened, shown };
}

function fakeWindow(id, url, { focused = false, visibilityState = "hidden", navigates = true } = {}) {
  return {
    id, url, focused, visibilityState, messages: [], focusedCalls: 0, navigatedTo: null,
    focus() { this.focusedCalls += 1; return Promise.resolve(this); },
    // Copied: objects from the vm realm have other prototypes.
    postMessage(message) { this.messages.push(structuredClone(message)); },
    navigate(url) { this.navigatedTo = url; return navigates ? Promise.resolve(this) : Promise.reject(new Error("not controlled")); },
  };
}

const click = (id) => ({ notification: { data: { id }, close: () => undefined } });

test("a push shows a notification that replaces the one for the same target", async () => {
  const { dispatch, shown } = loadWorker([]);
  await dispatch("push", { data: { json: () => ({ id: "n1", title: "Terminal failed", body: "Build · pi-web", tag: "terminal:t1" }) } });
  assert.deepEqual(shown.map(({ title, body, tag, renotify, data }) => ({ title, body, tag, renotify, id: data.id })), [{ title: "Terminal failed", body: "Build · pi-web", tag: "terminal:t1", renotify: true, id: "n1" }]);
});

test("a click opens a new window when none is open", async () => {
  const { dispatch, opened } = loadWorker([fakeWindow("other", "https://other.example/")]);
  await dispatch("notificationclick", click("n 1"));
  assert.deepEqual(opened, ["/?notification=n%201"]);
});

test("a click goes to the focused window, then to a visible one", async () => {
  const hidden = fakeWindow("a", "https://pi.example.ts.net/");
  const visible = fakeWindow("b", "https://pi.example.ts.net/", { visibilityState: "visible" });
  const { dispatch, opened } = loadWorker([hidden, visible]);
  await dispatch("notificationclick", click("n1"));
  assert.equal(visible.focusedCalls, 1);
  assert.deepEqual(visible.messages, [{ type: "pi-web:open-notification", id: "n1" }]);
  assert.deepEqual(hidden.messages, []);
  assert.deepEqual(opened, []);
});

test("a window on another page loads the app, or a new window opens", async () => {
  const login = fakeWindow("a", "https://pi.example.ts.net/login");
  const first = loadWorker([login]);
  await first.dispatch("notificationclick", click("n1"));
  assert.equal(login.navigatedTo, "/?notification=n1");
  assert.deepEqual(first.opened, []);

  const uncontrolled = fakeWindow("b", "https://pi.example.ts.net/login", { navigates: false });
  const second = loadWorker([uncontrolled]);
  await second.dispatch("notificationclick", click("n1"));
  assert.deepEqual(second.opened, ["/?notification=n1"]);
});

test("a window that was still loading gets the entry again when it reports ready, once", async () => {
  const loading = fakeWindow("a", "https://pi.example.ts.net/");
  const { dispatch } = loadWorker([loading]);
  await dispatch("notificationclick", click("n1"));
  await dispatch("message", { data: { type: "pi-web:ready" }, source: { id: "other", postMessage: () => assert.fail("wrong window") } });
  await dispatch("message", { data: { type: "pi-web:ready" }, source: loading });
  await dispatch("message", { data: { type: "pi-web:ready" }, source: loading });
  assert.deepEqual(loading.messages, [{ type: "pi-web:open-notification", id: "n1" }, { type: "pi-web:open-notification", id: "n1" }]);

  // Received the first time: nothing is sent again.
  await dispatch("notificationclick", click("n2"));
  await dispatch("message", { data: { type: "pi-web:notification-received", id: "n2" }, source: loading });
  await dispatch("message", { data: { type: "pi-web:ready" }, source: loading });
  assert.equal(loading.messages.filter((message) => message.id === "n2").length, 1);
});

test("Hub notifications route to the Hub and survive a loading workspace without replacing its draft", async () => {
  const event = { notification: { data: { hub: true, id: "token" }, close() {} } };
  const fresh = loadWorker([]);
  await fresh.dispatch("notificationclick", event);
  assert.deepEqual(fresh.opened, ["/hub#alert=token"]);
  const window = fakeWindow("hub", "https://pi.example.ts.net/hub");
  const active = loadWorker([window]);
  await active.dispatch("notificationclick", event);
  await active.dispatch("message", { source: window, data: { type: "pi-web:ready" } });
  assert.deepEqual(window.messages, [{ type: "hub:open-alert", id: "token" }]);
  await active.dispatch("message", { source: window, data: { type: "hub:ready" } });
  assert.equal(window.messages.length, 2);
  assert.equal(window.navigatedTo, null);
});

test("a quiet Hub completion uses the silent option and a manual test opens the Hub", async () => {
  const { dispatch, shown, opened } = loadWorker([]);
  await dispatch("push", { data: { json: () => ({ hub: true, silent: true, title: "Test" }) } });
  assert.equal(shown[0].silent, true);
  await dispatch("notificationclick", { notification: { data: shown[0].data, close() {} } });
  assert.deepEqual(opened, ["/hub"]);
});

test("only an open Hub gets a display receipt for a manual push test", async () => {
  const hub = fakeWindow("hub", "https://pi.example.ts.net/hub");
  const other = fakeWindow("login", "https://pi.example.ts.net/login");
  const { dispatch } = loadWorker([hub, other]);
  for (const tag of ["hub:pi:task", "hub:test:device"]) {
    await dispatch("push", { data: { json: () => ({ hub: true, tag }) } });
  }
  assert.deepEqual(hub.messages, [{ type: "hub:test-receipt", shown: true }]);
  assert.deepEqual(other.messages, []);
});

test("a concurrent live and push alert displays once and echoes the exact test ID", async () => {
  const hub = fakeWindow("hub", "https://pi.example.ts.net/hub");
  const { dispatch, shown } = loadWorker([hub]);
  const payload = { hub: true, requireInteraction: true, deliveryId: "same", testId: "only-this-test", tag: "hub:test:device" };
  await Promise.all([
    dispatch("push", { data: { json: () => payload } }),
    dispatch("message", { origin: new URL(hub.url).origin, data: { type: "hub:deliver", payload } }),
  ]);
  assert.equal(shown.length, 1);
  assert.equal(shown[0].requireInteraction, true);
  assert.equal(shown[0].data.testId, payload.testId);
  assert.deepEqual(hub.messages, [{ type: "hub:test-receipt", shown: true, testId: payload.testId }]);
});

test("live receipts distinguish permission denial from a transient display failure", async () => {
  for (const name of ["NotAllowedError", "AbortError"]) {
    const receipts = [];
    const { dispatch } = loadWorker([], { receipts, name });
    await dispatch("message", { origin: "https://pi.example.ts.net", data: {
      type: "hub:deliver", payload: { hub: true, deliveryId: "test" },
    } });
    assert.deepEqual(receipts, [{ endpoint: "device", deliveryId: "test", channel: "Live",
      status: name === "NotAllowedError" ? "denied" : "failed" }]);
  }
});

test("Hub alerts get fresh OS tags and only retire the prior notification for that target", async () => {
  const { dispatch, shown } = loadWorker([]);
  const send = (tag, deliveryId) => dispatch("push", { data: { json: () => ({ hub: true, tag, deliveryId }) } });
  await send("hub:pi:x", "first");
  await send("hub:pi:y", "other");
  await send("hub:pi:x", "second");
  assert.notEqual(shown[0].tag, shown[2].tag);
  assert.equal(shown[0].closed, true);
  assert.deepEqual(shown.filter(n => !n.closed).map(n => n.data.deliveryId), ["other", "second"]);
});

test("only audible deliveries ask open Hub tabs for a fallback tone", async () => {
  const hub = fakeWindow("hub", "https://pi.example.ts.net/hub");
  const other = fakeWindow("login", "https://pi.example.ts.net/login");
  const { dispatch } = loadWorker([hub, other]);
  for (const silent of [true, false]) {
    await dispatch("push", { data: { json: () => ({ hub: true, tag: "hub:pi:x:session", project: "scope", deliveryId: String(silent), silent }) } });
  }
  assert.deepEqual(hub.messages.map(m => [m.type, m.id, m.machine, m.project]), [["hub:system-tone", "false", "x", "scope"]]);
  assert.deepEqual(other.messages, []);
});

test("Hub sounds distinguish input and completion, including older push payloads", async () => {
  const hub = fakeWindow("hub", "https://pi.example.ts.net/hub");
  const { dispatch } = loadWorker([hub]);
  for (const [i, data] of [
    { event: "approval", body: "private" }, { event: "completed" },
    { body: "pi · Needs input · project · title" }, { body: "codex · Finished" },
    { body: "claude · Failed" }, { body: "terminal · No progress for 10 min" },
  ].entries()) {
    await dispatch("push", { data: { json: () => ({ hub:true, deliveryId: String(i), ...data }) } });
  }
  assert.deepEqual(hub.messages.map(m => m.event), ["approval","completed","approval","completed","failed","stalled"]);
  assert.ok(hub.messages.every(m => !("body" in m)));
});
