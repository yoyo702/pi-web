import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { fileURLToPath } from "node:url";
const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const {
  EMPTY_SHELL, projectKey, activeKey, selectTab: chooseTab, applySent, unsentRequest, selectMachine, restorePlace, applyReady, applyActive, applyOpenResult, forgetPage, syncMachines,
  resumeChoice, framesToEvict, parsePlace, settleState, hubProjectEntries, hubBots, selectConversation, hubBarTabs, machineActivity,
} = await jiti.import("./hub-shell.ts");

const tab = (machineId, projectRoot) => ({ machineId, projectRoot });
/** A click whose question, if any, is sent at once. */
const selectTab = (state, entry) => applySent(chooseTab(state, entry));
/** A state whose machines have these projects open, the last one on screen. */
const opened = (...places) => places.reduce((state, [id, root]) => applyActive(applyReady(selectMachine(state, id), id), id, { projectRoot: root }), EMPTY_SHELL);
const result = (state, ok, reason) => ({ requestId: state.pending.requestId, ok, ...(reason && { reason }) });

test("a click highlights its project at once and asks for it", () => {
  const state = selectTab(opened(["a", "/one"]), tab("b", "/two"));
  assert.deepEqual(state.current, { machineId: "b", projectRoot: "/two" });
  assert.equal(state.pending.key, projectKey("b", "/two"));
  assert.equal(activeKey(state), projectKey("b", "/two"));
  assert.deepEqual(state.frames, ["b", "a"]);
});

test("A, B, A in a row ends on A, whatever arrives late", () => {
  // On two machines.
  const start = opened(["a", "/one"]);
  const b = selectTab(start, tab("b", "/two"));
  const a = selectTab(b, tab("a", "/one"));
  assert.equal(a.pending, null, "A is still open: asking again would reload its chat");
  const afterB = applyOpenResult(a, "b", result(b, true));
  assert.deepEqual([afterB.state.current, afterB.error], [{ machineId: "a", projectRoot: "/one" }, null]);
  assert.deepEqual(applyActive(afterB.state, "b", { projectRoot: "/two" }).current, { machineId: "a", projectRoot: "/one" });
  const failedB = applyOpenResult(a, "b", result(b, false, "The folder is gone."));
  assert.deepEqual([failedB.state.current, failedB.error], [{ machineId: "a", projectRoot: "/one" }, null]);

  // On one machine, where B may still open: A has to be asked for again.
  const toB = selectTab(start, tab("a", "/two"));
  const toA = selectTab(toB, tab("a", "/one"));
  assert.notEqual(toA.pending.requestId, toB.pending.requestId);
  for (const [ok, reason] of [[true], [false, "superseded"], [false, "The folder is gone."]]) {
    const late = applyOpenResult(toA, "a", result(toB, ok, reason));
    assert.deepEqual([late.state.current, late.state.pending, late.error], [toA.current, toA.pending, null]);
    const lateActive = applyActive(late.state, "a", { projectRoot: "/two" });
    assert.deepEqual([lateActive.current, lateActive.pending], [toA.current, toA.pending]);
    const done = applyOpenResult(lateActive, "a", result(toA, true));
    assert.deepEqual([done.state.current, done.state.pending], [{ machineId: "a", projectRoot: "/one" }, null]);
  }
});

test("a project left while it was opening is asked for again on return", () => {
  const start = opened(["b", "/other"], ["a", "/one"]);
  const toTwo = selectTab(start, tab("a", "/two"));
  const elsewhere = selectTab(toTwo, tab("b", "/other"));
  assert.equal(elsewhere.pending, null);
  assert.ok(selectTab(elsewhere, tab("a", "/one")).pending, "/two may open there any moment");
  const answered = applyOpenResult(elsewhere, "a", result(toTwo, true)).state;
  assert.equal(selectTab(answered, tab("a", "/two")).pending, null);
  assert.ok(selectTab(answered, tab("a", "/one")).pending);
  // Back by the machine menu, the highlight follows what opened there.
  const back = selectMachine(elsewhere, "a");
  assert.deepEqual(applyOpenResult(back, "a", result(toTwo, true)).state.current, { machineId: "a", projectRoot: "/two" });
});

test("a question that was never sent leaves nothing behind when another tab replaces it", () => {
  const start = opened(["a", "/one"]);
  const waiting = chooseTab(start, tab("a", "/two"));
  assert.deepEqual(unsentRequest(waiting), { machineId: "a", projectRoot: "/two", requestId: waiting.pending.requestId });
  assert.equal(unsentRequest(applySent(waiting)), null);
  // Nothing can open /two there, so /one needs no question.
  assert.equal(chooseTab(waiting, tab("a", "/one")).pending, null);
  assert.ok(chooseTab(applySent(waiting), tab("a", "/one")).pending);
  assert.equal(unsentRequest(start), null);
  assert.equal(unsentRequest(restorePlace(EMPTY_SHELL, tab("a", "/one"))), null);
});

test("a second click on the project being opened does not ask twice", () => {
  const state = selectTab(opened(["a", "/one"]), tab("a", "/two"));
  assert.equal(selectTab(state, tab("a", "/two")).pending.requestId, state.pending.requestId);
});

test("a failure puts the highlight back to what is open, and says why unless the user knows", () => {
  const start = opened(["b", "/two"], ["a", "/one"]);
  const state = selectTab(start, tab("b", "/three"));
  const failed = applyOpenResult(state, "b", result(state, false, "Directory does not exist: /three"));
  assert.deepEqual([failed.state.current, failed.state.pending, failed.error], [{ machineId: "b", projectRoot: "/two" }, null, "Directory does not exist: /three"]);
  for (const reason of ["superseded", "cancelled"]) {
    const silent = applyOpenResult(state, "b", result(state, false, reason));
    assert.deepEqual([silent.state.current, silent.error], [{ machineId: "b", projectRoot: "/two" }, null]);
  }
  assert.match(applyOpenResult(state, "b", result(state, false)).error, /could not be opened/);
  // Nothing was open there yet.
  const fresh = selectTab(opened(["a", "/one"]), tab("c", "/three"));
  assert.deepEqual(applyOpenResult(fresh, "c", result(fresh, false, "cancelled")).state.current, { machineId: "c", projectRoot: null });
  // An answer counts only from the machine that was asked.
  assert.equal(applyOpenResult(state, "a", result(state, false, "no")).state.pending, state.pending);
});

test("equal paths on two machines stay apart", () => {
  const state = opened(["a", "/app"], ["b", "/app"]);
  assert.equal(activeKey(state), projectKey("b", "/app"));
  assert.notEqual(projectKey("a", "/app"), projectKey("b", "/app"));
  const hub = {
    machines: [machine("a", { projects: [project("/app", { state: "approval", approval: 2 })] }), machine("b", { projects: [project("/app", { state: "working" })] })],
    bar: [entry("a", "/app", 4), entry("b", "/app")],
  };
  const tabs = hubBarTabs(hub, true);
  assert.deepEqual(tabs.map(({ key, prefix, state, waiting, changed }) => [key, prefix, state, waiting, changed]), [
    [projectKey("a", "/app"), "dev-a", "approval", 2, 4], [projectKey("b", "/app"), "dev-b", "working", 0, 0],
  ]);
  assert.deepEqual(tabs.map((item) => item.key === activeKey(state)), [false, true]);
  // The key is the hub's own.
  assert.equal(projectKey("a", "/app"), JSON.stringify(["a", "/app"]));
});

test("a page that starts over is asked again, with a new id", () => {
  const asked = selectTab(opened(["a", "/one"]), tab("a", "/two"));
  const again = applyReady(asked, "a");
  assert.equal(again.pending.key, asked.pending.key);
  assert.notEqual(again.pending.requestId, asked.pending.requestId, "the old one may still be refused as superseded");
  assert.equal(applyOpenResult(again, "a", result(asked, false, "superseded")).state.pending, again.pending);
  // Another machine's page changes nothing here, and what it was asked is void.
  const elsewhere = selectTab(asked, tab("b", "/x"));
  const ready = applyReady(elsewhere, "a");
  assert.equal(ready.pending, elsewhere.pending);
  assert.equal(ready.asked.a, undefined);
});

test("a page that reloads keeps its project highlighted, and gets it back if another one opens", () => {
  const reloaded = applyReady(opened(["a", "/one"]), "a");
  assert.deepEqual([reloaded.current.projectRoot, reloaded.pending.restoring], ["/one", true]);
  const starting = applyActive(reloaded, "a", { projectRoot: null });
  assert.equal(starting.current.projectRoot, "/one");
  const same = applyActive(starting, "a", { projectRoot: "/one" });
  assert.deepEqual([same.pending, same.current.projectRoot], [null, "/one"]);
  const other = applyActive(starting, "a", { projectRoot: "/two" });
  assert.deepEqual([other.pending.key, other.pending.restoring, other.current.projectRoot], [projectKey("a", "/one"), undefined, "/one"]);
  // Unless the user has just chosen it there.
  const chosen = applyActive(starting, "a", { projectRoot: "/two" }, true);
  assert.deepEqual([chosen.pending, chosen.current.projectRoot, chosen.activeProjects.a], [null, "/two", "/two"]);
  assert.equal(applyActive(starting, "a", { projectRoot: null }, true).pending.restoring, true);
  // It does not get in the way of what was asked for in the shell.
  const asked = selectTab(starting, tab("a", "/three"));
  assert.equal(applyActive(asked, "a", { projectRoot: "/two" }, true).pending, asked.pending);
  // A click asks, even for the same project.
  assert.equal(selectTab(starting, tab("a", "/one")).pending.restoring, undefined);
});

test("the last place is taken up again without a detour", () => {
  const state = restorePlace(EMPTY_SHELL, { machineId: "a", projectRoot: "/one" });
  assert.equal(activeKey(state), projectKey("a", "/one"));
  assert.equal(applyReady(state, "a").pending.restoring, true);
  assert.equal(applyActive(applyReady(state, "a"), "a", { projectRoot: "/one" }).pending, null);
  assert.equal(restorePlace(EMPTY_SHELL, { machineId: "a", projectRoot: null }).pending, null);

  assert.deepEqual(parsePlace(JSON.stringify({ machineId: "a", projectRoot: "/one" })), { machineId: "a", projectRoot: "/one" });
  assert.deepEqual(parsePlace(JSON.stringify({ machineId: "a", projectRoot: null })), { machineId: "a", projectRoot: null });
  for (const bad of [null, "", "{", "null", "[]", JSON.stringify({ machineId: 1 }), JSON.stringify({ projectRoot: "/one" }), JSON.stringify({ machineId: "a", projectRoot: 3 })]) assert.equal(parsePlace(bad), null);
});

test("what the user does inside a page moves the highlight, but only for the machine on screen", () => {
  const state = opened(["b", "/two"], ["a", "/one"]);
  assert.deepEqual(applyActive(state, "a", { projectRoot: "/three" }).current, { machineId: "a", projectRoot: "/three" });
  assert.equal(activeKey(applyActive(state, "a", { projectRoot: null })), null);
  const hidden = applyActive(state, "b", { projectRoot: "/four" });
  assert.deepEqual(hidden.current, state.current);
  assert.deepEqual(selectMachine(hidden, "b").current, { machineId: "b", projectRoot: "/four" });
});

test("the least recently used page is dropped first, never the current or an unsaved one", () => {
  const state = opened(["a", "/a"], ["b", "/b"], ["c", "/c"], ["d", "/d"]);
  assert.deepEqual(state.frames, ["d", "c", "b", "a"]);
  assert.deepEqual(framesToEvict(state, 3, new Set()), ["a"]);
  assert.deepEqual(framesToEvict(state, 3, new Set(["a"])), ["b"]);
  assert.deepEqual(framesToEvict(state, 3, new Set(["a", "b", "c"])), []);
  assert.deepEqual(framesToEvict(state, 1, new Set(["b"])), ["a", "c"]);
  assert.deepEqual(framesToEvict(state, 4, new Set()), []);
  assert.deepEqual(framesToEvict(state, 0, new Set()), ["a", "b", "c"]);
  // Clicked while the question about it was open.
  assert.deepEqual(framesToEvict(selectMachine(state, "a"), 3, new Set()), ["b"]);

  const dropped = forgetPage(state, "a");
  assert.deepEqual(dropped.frames, ["d", "c", "b"]);
  assert.ok(selectTab(dropped, tab("a", "/a")).pending, "its page has to open the project again");
});

test("a machine that is gone takes its page and its question with it", () => {
  const state = selectTab(opened(["a", "/a"], ["b", "/b"]), tab("c", "/c"));
  assert.equal(syncMachines(state, ["a", "b", "c", "x"]), state);
  const next = syncMachines(state, ["a", "b"]);
  assert.deepEqual([next.current, next.pending, next.frames], [{ machineId: "b", projectRoot: "/b" }, null, ["b", "a"]]);
  assert.deepEqual(syncMachines(state, ["x"]).current, { machineId: "x", projectRoot: null });
  assert.equal(syncMachines(state, []).current, null);
  // The first time there are machines, the first one is shown.
  assert.deepEqual(syncMachines(EMPTY_SHELL, ["a", "b"]).current, { machineId: "a", projectRoot: null });
});

function machine(id, fields = {}) {
  return { id, name: `dev-${id}`, address: `https://${id}`, port: 30151, connection: "online", reason: null, code: null, working: 0, approval: 0, projects: [], ...fields };
}
const project = (projectRoot, fields = {}) => ({ projectRoot, cwd: projectRoot, label: "app", state: "idle", working: 0, approval: 0, failed: 0, ...fields });
const entry = (machineId, projectRoot, changedFiles = 0) => ({ key: projectKey(machineId, projectRoot), machineId, projectRoot, cwd: projectRoot, label: "app", changedFiles });

test("only an online machine's states are shown as current", () => {
  const projects = [project("/app", { state: "working", approval: 1 })];
  const show = (fields, live = true) => hubBarTabs({ machines: [machine("a", fields)], bar: [entry("a", "/app", 2)] }, live)[0];
  assert.deepEqual([show({ projects }).open, show({ projects }).status, show({ projects }).dimmed], [true, undefined, false]);
  const offline = show({ projects, connection: "offline", code: "unreachable", reason: "The machine cannot be reached." });
  assert.deepEqual([offline.open, offline.dimmed, offline.waiting, offline.changed, offline.state], [false, true, 0, 0, "idle"]);
  assert.match(offline.status, /Offline.*cannot be reached/);
  const connecting = show({ projects, connection: "connecting" });
  assert.deepEqual([connecting.open, connecting.dimmed, connecting.waiting], [false, false, 0]);
  assert.match(connecting.status, /Connecting/);
  const cut = show({ projects }, false);
  assert.deepEqual([cut.open, cut.waiting], [false, 0]);
  assert.match(cut.status, /hub/i);
  // Closed on its machine. Said in words for a mouse and for fingers.
  assert.deepEqual([show({}).open, show({}).status, show({}).dimmed], [false, "Closed — select to reopen", true]);
});

test("a machine shows its most urgent state, by the rules of the activity center", () => {
  const show = (projects, totals = {}) => { const { state, text } = machineActivity(machine("a", { projects, ...totals })); return [state, text]; };
  const working = project("/w", { state: "working", working: 1 });
  const failed = project("/f", { state: "failed", failed: 1 });
  const completed = project("/c", { state: "completed" });
  assert.deepEqual(show([project("/i")]), ["idle", "Nothing running"]);
  assert.deepEqual(show([completed, project("/i")]), ["completed", "Recently completed"]);
  assert.deepEqual(show([completed, working], { working: 2 }), ["working", "2 working"]);
  assert.deepEqual(show([working, failed], { working: 1 }), ["failed", "1 failed · 1 working"]);
  assert.deepEqual(show([working, failed], { working: 1, approval: 2 }), ["approval", "2 waiting · 1 failed · 1 working"]);
  // The totals also count work outside the listed projects.
  assert.deepEqual(show([], { working: 1 }), ["working", "1 working"]);
});

test("a machine that keeps failing keeps its reason through the retries", () => {
  const down = { connection: "offline", code: "unreachable", reason: "Gone." };
  const state = (fields) => ({ machines: [machine("a", fields), machine("b")], bar: [] });
  const offline = settleState(null, state(down));
  const retrying = settleState(offline, state({ connection: "connecting" }));
  assert.deepEqual([retrying.machines[0].connection, retrying.machines[0].code, retrying.machines[0].reason], ["offline", "unreachable", "Gone."]);
  const again = settleState(retrying, state({ connection: "connecting" }));
  assert.equal(again.machines[0].reason, "Gone.");
  assert.equal(settleState(again, state({ connection: "offline", code: "grant_revoked", reason: "Revoked." })).machines[0].reason, "Revoked.");
  const online = settleState(again, state({}));
  assert.equal(online.machines[0].connection, "online");
  assert.equal(settleState(online, state({ connection: "connecting" })).machines[0].connection, "connecting");
  assert.equal(settleState(null, state({ connection: "connecting" })).machines[0].connection, "connecting");
});

test("all projects keep pins first and distinguish the same folder across machines", () => {
  const project = { projectRoot: "/repo", cwd: "/repo", label: "repo" };
  const pin = { ...project, key: projectKey("b", "/repo"), machineId: "b", changedFiles: 2 };
  const bar = [pin];
  const entries = hubProjectEntries({ bar, machines: ["a", "b"].map(id => ({ id, projects: [project] })) });
  assert.deepEqual(entries.map(entry => entry.machineId), ["b", "a"]);
  assert.deepEqual(entries[0], pin);
  assert.deepEqual(bar, [pin]);
});

test("a session choice survives a cold frame, even when the same project is already open", () => {
  const recent = { machineId: "a", projectRoot: "/repo", cwd: "/tree", kind: "pi", id: "s", title: "Chat", updatedAt: 1 };
  const state = selectConversation(opened(["a", "/repo"]), recent);
  assert.ok(unsentRequest(state));
  const ready = applyReady(applySent(state), "a");
  assert.deepEqual(ready.pending.recent, recent);
  assert.ok(unsentRequest(ready));
  assert.equal(chooseTab(ready, tab("a", "/repo")).pending.recent, undefined);
});

test("Bots of all machines are listed apart from the projects, without old states of a machine that is away", () => {
  const bot = (label, state = "working") => ({ projectRoot: `/bots/${label}`, label, state, text: "1 running" });
  const machine = (id, connection, bots) => ({ id, name: id.toUpperCase(), connection, projects: [], ...(bots && { bots }) });
  const hub = { bar: [], machines: [machine("a", "online", [bot("lead")]), machine("b", "offline", [bot("lead")]), machine("old", "online")] };
  Object.assign(hub.machines[0].bots[0],{parts:[["running",1]],group:"Tools",pinned:true});
  const zh = jiti("../server/locales/zh.json");
  const [local,away]=hubBots(hub,zh);
  assert.equal(local.group,"Tools");
  assert.equal(local.pinned,true);
  assert.equal(local.text,zh.tasks.summary.running.replace("{count}","1"));
  assert.equal(away.text,"离线");
  assert.deepEqual(hubBots(hub).map(({ key, machine, label, state, text }) => [key, machine, label, state, text]), [
    [projectKey("a", "/bots/lead"), "A", "lead", "working", "1 running"], [projectKey("b", "/bots/lead"), "B", "lead", "idle", "Offline"],
  ]);
  assert.deepEqual(hubProjectEntries(hub), []);
});

test("a choice that waited for an answer keeps what happened meanwhile, and is dropped with its machine", () => {
  const asked = opened(["b", "/two"], ["a", "/one"]), next = selectTab(asked, tab("b", "/three"));
  const later = applyActive({ ...asked, lastRequestId: 9 }, "b", { projectRoot: "/four" });
  const choice = resumeChoice(later, next, ["a", "b"]);
  assert.deepEqual(choice.current, { machineId: "b", projectRoot: "/three" });
  assert.equal(choice.pending, next.pending);
  assert.equal(choice.activeProjects.b, "/four");
  assert.equal(choice.lastRequestId, 9);
  assert.equal(resumeChoice(later, next, ["a"]), null);
});
