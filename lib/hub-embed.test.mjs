import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const { startHubEmbed, hubEmbedSnapshot, subscribeHubEmbed, sendToHub, onOpenProject, onProjectMenu } = await jiti.import("./hub-embed.ts");
const { confirmAction, promptAction } = await jiti.import("./confirm-action.ts");
const { hubMessage, parseToHub } = await jiti.import("./hub-protocol.ts");
const { writeChatStorage } = await jiti.import("./chat-storage.ts");

const HUB = "https://hub.test:30140";
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

class FakeWindow extends EventTarget {
  capture = [];
  addEventListener(type, listener, options) {
    if (options === true) this.capture.push([type, listener]);
    else super.addEventListener(type, listener);
  }
  removeEventListener(type, listener, options) {
    if (options === true) this.capture = this.capture.filter((entry) => entry[1] !== listener);
    else super.removeEventListener(type, listener);
  }
}

/** Like the browser: state on the prototype, and events that pass the window's capturing listeners first. */
class FakeDocument extends EventTarget {
  static visible = true;
  static focused = true;
  get visibilityState() { return FakeDocument.visible ? "visible" : "hidden"; }
  get hidden() { return !FakeDocument.visible; }
  hasFocus() { return FakeDocument.focused; }
  #classes = new Set();
  get documentElement() { return { classList: { add: (name) => this.#classes.add(name), remove: (name) => this.#classes.delete(name), value: [...this.#classes].join(" ") } }; }
  querySelector(selector) { return selector === "[data-unsaved]" ? this.unsavedInput ?? null : null; }
  dispatchEvent(event) {
    let stopped = false;
    event.stopImmediatePropagation = () => { stopped = true; };
    for (const [type, listener] of globalThis.window.capture) if (type === event.type && !stopped) listener(event);
    return stopped || super.dispatchEvent(event);
  }
}

/** A page in the hub's frame. `top: true` is the same page opened directly. */
function openPage(t, { top = false, init = {} } = {}) {
  FakeDocument.visible = FakeDocument.focused = true;
  const window = new FakeWindow();
  const document = new FakeDocument();
  const sent = [];
  const hub = { postMessage: (data, targetOrigin) => sent.push({ data: structuredClone(data), targetOrigin }) };
  window.parent = top ? window : hub;
  const refuse = () => { throw new Error("a native dialog"); };
  Object.assign(window, { confirm: refuse, prompt: refuse });
  Object.assign(globalThis, { window, document });
  const changes = [];
  document.addEventListener("visibilitychange", () => changes.push(document.visibilityState));
  const stop = startHubEmbed(HUB, "1.2.3");
  t.after(stop);
  const receive = (message, { origin = HUB, source = hub } = {}) => {
    window.dispatchEvent(Object.assign(new Event("message"), { data: hubMessage(message), origin, source }));
  };
  /** What the hub got since the last call. */
  const take = () => sent.splice(0).map(({ data, targetOrigin }) => {
    assert.equal(targetOrigin, HUB);
    return parseToHub(data);
  });
  /** The browser itself shows or hides the tab. */
  const browser = (visible) => { FakeDocument.visible = visible; document.dispatchEvent(new Event("visibilitychange")); };
  if (init && !top) receive({ type: "init", machineId: "m1", visible: true, barProjects: ["/p/a"], barFull: false, ...init });
  return { window, document, hub, changes, stop, receive, take, sent, browser };
}

test("leaves the safe areas to the hub's page only while it is in there", (t) => {
  const page = openPage(t);
  assert.equal(page.document.documentElement.classList.value, "in-hub");
  page.stop();
  assert.equal(page.document.documentElement.classList.value, "");
  assert.equal(openPage(t, { top: true }).document.documentElement.classList.value, "");
});

test("announces itself once it listens, and follows the hub's bar", (t) => {
  const page = openPage(t, { init: null });
  assert.deepEqual(page.take(), [{ type: "ready", version: "1.2.3" }]);
  assert.deepEqual(hubEmbedSnapshot(), { embedded: true, barProjects: [], barFull: false });
  let notified = 0;
  t.after(subscribeHubEmbed(() => { notified += 1; }));
  page.receive({ type: "init", machineId: "m1", visible: true, barProjects: ["/p/a"], barFull: true });
  assert.deepEqual(hubEmbedSnapshot(), { embedded: true, barProjects: ["/p/a"], barFull: true });
  page.receive({ type: "bar", barProjects: [], barFull: false });
  assert.deepEqual(hubEmbedSnapshot(), { embedded: true, barProjects: [], barFull: false });
  assert.equal(notified, 2);
  page.stop();
  assert.equal(hubEmbedSnapshot().embedded, false);
});

test("the mobile header follows the hub machine name and renames", t => {
  const page = openPage(t, { init: { machineName: "studio" } });
  assert.equal(hubEmbedSnapshot().machineName, "studio");
  page.receive({ type: "bar", machineName: "office", barProjects: [], barFull: false });
  assert.equal(hubEmbedSnapshot().machineName, "office");
});

test("a page that is not in a frame is left alone", async (t) => {
  const page = openPage(t, { top: true });
  assert.equal(hubEmbedSnapshot().embedded, false);
  assert.deepEqual(Object.getOwnPropertyNames(page.document), []);
  assert.deepEqual(page.changes, []);
  assert.deepEqual(page.window.capture, []);
  sendToHub({ type: "open-switcher" });
  assert.deepEqual(page.sent, []);
  Object.assign(page.window, { confirm: () => true });
  assert.equal(await confirmAction("x"), true);
});

test("messages from another origin or another window are ignored", (t) => {
  const page = openPage(t);
  page.take();
  const { hub } = page;
  for (const from of [{ origin: "https://evil.test" }, { origin: "https://hub.test:30141" }, { origin: "null" }, { source: page.window }, { source: null }, { source: { postMessage: hub.postMessage } }]) {
    page.receive({ type: "visibility", visible: false }, from);
    page.receive({ type: "can-unload", requestId: 1 }, from);
  }
  assert.equal(page.document.visibilityState, "visible");
  assert.deepEqual(page.sent, []);
});

test("is visible only when the browser and the hub both say so, with one event per change", (t) => {
  const page = openPage(t, { init: null });
  const { document, changes } = page;
  // Not before the hub said so.
  assert.equal(document.visibilityState, "hidden");
  assert.deepEqual(changes.splice(0), ["hidden"]);
  page.receive({ type: "init", machineId: "m1", visible: true, barProjects: [], barFull: false });
  assert.deepEqual([document.visibilityState, document.hidden, document.hasFocus()], ["visible", false, true]);
  assert.deepEqual(changes.splice(0), ["visible"]);

  const late = [];
  document.addEventListener("visibilitychange", () => late.push(document.visibilityState));
  page.receive({ type: "visibility", visible: false });
  assert.deepEqual([document.visibilityState, document.hidden, document.hasFocus()], ["hidden", true, false]);
  page.receive({ type: "visibility", visible: false });
  // The tab comes and goes while another machine is shown: nothing changed here.
  page.browser(false);
  page.browser(true);
  assert.deepEqual(changes.splice(0), ["hidden"]);
  page.browser(false);
  page.receive({ type: "visibility", visible: true });
  assert.deepEqual(changes, []);
  page.browser(true);
  page.browser(false);
  assert.deepEqual(changes.splice(0), ["visible", "hidden"]);
  assert.deepEqual(late, ["hidden", "visible", "hidden"]);

  // The hub's message can arrive between the browser's change and its event.
  page.browser(true);
  changes.length = 0;
  FakeDocument.visible = false;
  page.receive({ type: "visibility", visible: false });
  document.dispatchEvent(new Event("visibilitychange"));
  assert.deepEqual(changes, ["hidden"]);

  FakeDocument.focused = false;
  page.browser(true);
  page.receive({ type: "visibility", visible: true });
  assert.equal(document.hasFocus(), false);
  page.stop();
  assert.deepEqual(Object.getOwnPropertyNames(document), []);
});

test("asks the hub to confirm, and waits as long as it takes", async (t) => {
  const page = openPage(t);
  page.take();
  const answer = confirmAction("Discard?");
  const [{ requestId, ...request }] = page.take();
  assert.deepEqual(request, { type: "confirm", message: "Discard?" });
  let done = false;
  void answer.then(() => { done = true; });
  // Neither another request's answer nor the wrong kind of answer, nor the user looking at another tab, ends it.
  page.receive({ type: "confirm-result", requestId: requestId + 1, ok: true });
  page.receive({ type: "prompt-result", requestId, value: "x" });
  page.browser(false);
  page.browser(true);
  await settled();
  assert.equal(done, false);
  page.receive({ type: "confirm-result", requestId, ok: true });
  assert.equal(await answer, true);

  const declined = confirmAction("Again?");
  const [second] = page.take();
  assert.notEqual(second.requestId, requestId);
  page.receive({ type: "confirm-result", requestId: second.requestId, ok: false });
  assert.equal(await declined, false);
});

test("a reloaded page does not reuse the ids of its dialogs", async (t) => {
  const ids = [];
  for (let load = 0; load < 3; load += 1) {
    const page = openPage(t);
    page.take();
    const answer = confirmAction("x");
    ids.push(page.take()[0].requestId);
    page.stop();
    assert.equal(await answer, false);
  }
  assert.equal(new Set(ids).size, 3);
});

test("asks the hub for text, empty text included", async (t) => {
  const page = openPage(t);
  page.take();
  for (const value of ["typed", "", null]) {
    const answer = promptAction("Stash message", "wip");
    const [{ requestId, ...request }] = page.take();
    assert.deepEqual(request, { type: "prompt", message: "Stash message", value: "wip" });
    page.receive({ type: "prompt-result", requestId, value });
    assert.equal(await answer, value);
  }
});

test("a text too long for the protocol is shortened rather than lost", async (t) => {
  const page = openPage(t);
  page.take();
  const answer = confirmAction("x".repeat(5000));
  const [request] = page.take();
  assert.equal(request.message, `${"x".repeat(3999)}…`);
  page.receive({ type: "confirm-result", requestId: request.requestId, ok: true });
  assert.equal(await answer, true);
  const failed = { type: "open-result", requestId: 1, ok: false, reason: "y".repeat(5000) };
  sendToHub(failed);
  assert.equal(page.take()[0].reason.length, 4000);
});

test("a hidden page cancels without asking", async (t) => {
  const page = openPage(t, { init: { visible: false } });
  page.take();
  assert.equal(await confirmAction("x"), false);
  assert.equal(await promptAction("x"), null);
  page.receive({ type: "visibility", visible: true });
  page.browser(false);
  assert.equal(await confirmAction("x"), false);
  assert.deepEqual(page.take(), []);
});

test("an open dialog is cancelled when the hub shows another machine, starts over, or the page goes away", async (t) => {
  const page = openPage(t);
  const init = { type: "init", machineId: "m1", visible: true, barProjects: [], barFull: false };
  for (const end of [
    () => page.receive({ type: "visibility", visible: false }),
    () => page.receive(init),
    () => page.window.dispatchEvent(new Event("pagehide")),
  ]) {
    page.receive(init);
    page.take();
    const confirm = confirmAction("x");
    const [{ requestId }] = page.take();
    end();
    assert.equal(await confirm, false);
    page.receive({ type: "visibility", visible: true });
    // A late answer belongs to nobody, and the next dialog is not blocked.
    page.receive({ type: "confirm-result", requestId, ok: true });
    const prompt = promptAction("y");
    assert.equal(page.take().length, 1);
    end();
    assert.equal(await prompt, null);
  }
  page.receive(init);
  const last = confirmAction("z");
  page.stop();
  assert.equal(await last, false);
});

test("reports unsaved content by asking the page as if it closed", (t) => {
  const page = openPage(t);
  page.take();
  page.receive({ type: "can-unload", requestId: 4 });
  assert.deepEqual(page.take(), [{ type: "unload-state", requestId: 4, dirty: false }]);
  page.document.unsavedInput = {};
  page.receive({ type: "can-unload", requestId: 6 });
  assert.deepEqual(page.take(), [{ type: "unload-state", requestId: 6, dirty: true }]);
  page.document.unsavedInput = null;
  // A draft the browser did not store.
  for (const [requestId, value] of [[7, { value: "hi" }], [8, undefined]]) {
    writeChatStorage("draft:a", value);
    page.receive({ type: "can-unload", requestId });
    assert.deepEqual(page.take(), [{ type: "unload-state", requestId, dirty: value !== undefined }]);
  }
  page.window.addEventListener("beforeunload", (event) => event.preventDefault());
  page.receive({ type: "can-unload", requestId: 5 });
  assert.deepEqual(page.take(), [{ type: "unload-state", requestId: 5, dirty: true }]);
});

test("a project requested before the page can open one is kept, the last one only", (t) => {
  const page = openPage(t);
  page.take();
  const request = (requestId, name) => ({ type: "open-project", requestId, projectRoot: `/p/${name}`, cwd: `/p/${name}`, label: name });
  page.receive(request(1, "a"));
  page.receive(request(2, "b"));
  assert.deepEqual(page.take(), [{ type: "open-result", requestId: 1, ok: false, reason: "superseded" }]);
  const opened = [];
  const off = onOpenProject((message) => opened.push(message.requestId));
  assert.deepEqual(opened, [2]);
  page.receive(request(3, "c"));
  off();
  page.receive(request(4, "d"));
  t.after(onOpenProject((message) => opened.push(message.requestId)));
  assert.deepEqual(opened, [2, 3, 4]);
});

test("opens the project menu on request", (t) => {
  const page = openPage(t);
  let opened = 0;
  const off = onProjectMenu(() => { opened += 1; });
  page.receive({ type: "open-project-menu" });
  off();
  page.receive({ type: "open-project-menu" });
  assert.equal(opened, 1);
});
