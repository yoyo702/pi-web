/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

/**
 * Lets the Bots of one machine work on the others. The machines do not know
 * each other: the hub tells each one which others there are and what projects
 * they have, takes calls from its status stream (`bot_call`, status.cjs) and
 * brings back the answers. Both sides are lib/bot-peers.ts and lib/bot-guests.ts
 * on the machines.
 *
 * Nothing is kept or repeated here. Whoever called decides: work has an id, and
 * a machine takes the same work only once.
 */
const { upstreamError } = require("./upstream.cjs");

const PATH = "/api/hub-link/bots";
/** What a machine may ask of another one, and how long that may take. A merge waits for Git and its hooks. */
const CALL_MS = 60_000;
const MERGE_MS = 360_000;
const OPERATIONS = new Map([["start", CALL_MS], ["message", CALL_MS], ["correct", CALL_MS], ["control", CALL_MS], ["rework", CALL_MS], ["stop", CALL_MS], ["permit", CALL_MS], ["reply", CALL_MS], ["delegate", CALL_MS], ["settings", CALL_MS], ["diff", CALL_MS], ["review", CALL_MS], ["merge", MERGE_MS], ["discard", MERGE_MS],
  ["service", MERGE_MS], ["news", CALL_MS], ["sessions", CALL_MS], ["pi-models", CALL_MS], ["start-relay", CALL_MS], ["start-checked", CALL_MS], ["pi-relay", CALL_MS], ["session", CALL_MS]]);
/** Calls of one machine at once. */
const MAX_CALLS = 32;
const RETRY_MS = 30_000;

const REASONS = {
  gone: "这台机器已经不在 Hub 里了",
  offline: "现在连不上",
  tooOld: "它的 TianForge 太旧，还不支持别的机器派活：更新并重启它",
  busy: "同时发出的请求太多，稍后再试",
};

/** `status` is createHubStatus(); its `onMessage` has to call `receive`. */
function createBotRelay({ status, upstreamFor }) {
  /** By id: the directory it has, what it cannot do, and its calls under way. */
  const machines = new Map();
  let stopped = false;

  const entry = (id) => {
    if (!machines.has(id)) machines.set(id, { told: null, telling: false, tooOld: false, calls: 0, timer: null });
    return machines.get(id);
  };

  /** A machine that answers 401 has done nothing, so this one time a request is sent again. */
  async function post(id, body, timeoutMs = CALL_MS) {
    const upstream = upstreamFor(id);
    if (!upstream) throw new Error("gone");
    const answer = await upstream.json("POST", PATH, body, timeoutMs);
    return answer.status === 401 ? upstream.json("POST", PATH, body, timeoutMs) : answer;
  }
  /** Next answers a path it does not know with a page. */
  const isTooOld = ({ status: code, body }) => (code === 404 || code === 405) && !body?.error;

  /** What `id` should know about the others. */
  function directoryFor(id, all) {
    return all.filter((machine) => machine.id !== id).map((machine) => ({ id: machine.id, name: machine.name,
      state: machine.connection !== "online" ? "offline" : entry(machine.id).tooOld ? "too_old" : "online",
      projects: machine.projects.map(({ projectRoot, label }) => ({ projectRoot, label })) }));
  }

  /** Brings a machine's directory up to date; what changes meanwhile follows. */
  async function tell(id) {
    const m = entry(id);
    if (m.telling || m.tooOld) return;
    m.telling = true;
    try {
      for (;;) {
        const all = status.state().machines;
        if (stopped || all.find((machine) => machine.id === id)?.connection !== "online") return;
        const directory = directoryFor(id, all), key = JSON.stringify(directory);
        if (m.told === key) return;
        const answer = await post(id, { op: "directory", machines: directory });
        if (isTooOld(answer)) { m.tooOld = true; update(); return; }
        if (answer.status !== 200) throw new Error(`HTTP ${answer.status}`);
        m.told = key;
      }
    } catch {
      clearTimeout(m.timer);
      m.timer = setTimeout(() => { void tell(id); }, RETRY_MS);
      m.timer.unref?.();
    } finally { m.telling = false; }
  }

  function update() {
    if (stopped) return;
    const all = status.state().machines;
    for (const id of machines.keys()) if (!all.some((machine) => machine.id === id)) { clearTimeout(machines.get(id).timer); machines.delete(id); }
    for (const machine of all) {
      // It may be another version, or have lost its memory, when it comes back.
      if (machine.connection !== "online") Object.assign(entry(machine.id), { told: null, tooOld: false });
      else void tell(machine.id);
    }
  }

  async function run(from, { to, op, input }) {
    const all = status.state().machines, target = all.find((machine) => machine.id === to), caller = all.find((machine) => machine.id === from);
    if (!target || !caller || to === from) return { error: REASONS.gone };
    if (!OPERATIONS.has(op)) return { status: 400, body: { error: "Unknown operation" } };
    if (target.connection !== "online") return { error: REASONS.offline };
    try {
      const answer = await post(to, { op, from: { id: from, name: caller.name }, input }, OPERATIONS.get(op));
      if (isTooOld(answer)) { entry(to).tooOld = true; update(); return { error: REASONS.tooOld }; }
      return answer;
    } catch (error) { return { error: upstreamError(error).message }; }
  }

  /** A message of a machine's status stream; `opened` when a new stream has its first summary. */
  async function receive(from, message) {
    if (stopped) return;
    if (message.type === "opened") {
      Object.assign(entry(from), { told: null, tooOld: false });
      update();
      return;
    }
    if (message.type !== "bot_call" || typeof message.id !== "string") return;
    const m = entry(from);
    m.calls += 1;
    try {
      const { status: code, body, error } = m.calls > MAX_CALLS ? { error: REASONS.busy } : await run(from, message);
      await post(from, { op: "answer", id: message.id, ...(error ? { error } : { status: code, body }) });
    } catch { /* It is gone, or notices by itself that no answer comes. */ } finally { m.calls -= 1; }
  }

  const unsubscribe = status.subscribe(update);
  return {
    receive,
    stop() {
      stopped = true;
      unsubscribe();
      for (const { timer } of machines.values()) clearTimeout(timer);
    },
  };
}

module.exports = { createBotRelay };
