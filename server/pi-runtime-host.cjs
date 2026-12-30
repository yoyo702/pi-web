/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const { fork } = require("node:child_process");
const path = require("node:path");
const { serverNodeArgs } = require("./node-options.cjs");
const notifications = require("./notifications.cjs");
const wake = Symbol.for("pi-web.dev-task-wake");

// One private IPC channel per web server. No listening socket or credentials
// in argv. Keep one SDK registry so the global sub-agent limit still applies.
function createHost(now = Date.now) {
  let child,
    lastBeat,
    exitedAt,
    sequence = 0,
    stopping = false;
  const sessions = new Map(),
    pending = new Map();
  const health = () => (!child ? (exitedAt ? "exited" : "idle") : now() - lastBeat > 12000 ? "busy" : "ready");
  function send(packet) {
    const proc = child;
    proc.send(packet, (error) => {
      if (error && child === proc) proc.kill("SIGKILL");
    });
  }
  // What Pi's process has this one do (lib/pi-runtime-calls.ts), until it is done, given up, or that process ends.
  const calls = new Map();
  let lastAsk = 0;
  async function run({ name, args }, context) {
    const handler = global.__piRuntimeCalls?.[name];
    if (!handler) throw Error(`Unknown call ${name}`);
    return handler(context, ...args);
  }
  function serve(p) {
    const controller = new AbortController();
    const { signal } = controller;
    const asked = new Map();
    const ask = (input) =>
      new Promise((resolve, reject) => {
        if (signal.aborted) return reject(signal.reason);
        const id = ++lastAsk;
        asked.set(id, { resolve, reject });
        send({ op: "ask", call: p.call, ask: id, input });
      });
    calls.set(p.call, {
      answer({ ask: id, error, result }) {
        const question = asked.get(id);
        asked.delete(id);
        if (error) question?.reject(Error(error));
        else question?.resolve(result);
      },
      abort() {
        calls.delete(p.call);
        controller.abort();
        for (const question of asked.values()) question.reject(signal.reason);
      },
    });
    const finish = (response) => {
      if (calls.delete(p.call)) send({ op: "called", call: p.call, ...response });
    };
    run(p, { signal, ask }).then(
      (result) => finish({ result }),
      (error) => finish({ error: error?.message || "The call failed", status: error?.status }),
    );
  }
  function syncNotices() {
    if (child?.connected)
      send({
        op: "notices",
        rows: notifications
          .list()
          .filter((n) => n.kind === "pi" && n.replyPending)
          .map(({ id, targetId, kind, replyPending }) => ({ id, targetId, kind, replyPending })),
      });
  }
  function launch() {
    if (stopping) throw Error("Server stopping");
    if (child) return;
    const proc = (child = fork(path.join(__dirname, "pi-runtime-child.cjs"), [], {
      execArgv: serverNodeArgs(),
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    }));
    lastBeat = now();
    const unsubscribe = require("./workspace-status.cjs").subscribe((m) => {
      if (m.type === "notifications") syncNotices();
    });
    const cleanup = () => {
      if (child !== proc) return;
      unsubscribe();
      child = null;
      exitedAt = Date.now();
      for (const call of [...calls.values()]) call.abort();
      for (const session of sessions.values()) session.closed(false);
      for (const task of pending.values()) {
        task.claim?.(false);
        task.reject(task.error(503, "Pi runtime exited. Check the conversation before retrying."));
      }
      pending.clear();
    };
    proc.once("exit", cleanup);
    proc.once("error", () => {
      if (!proc.pid) cleanup();
    });
    proc.on("message", (p) => {
      if (proc !== child) return;
      lastBeat = now();
      if (p.op === "tell") {
        run(p).catch((error) => console.warn(`[pi-runtime] ${p.name}:`, error));
        return;
      }
      if (p.op === "call") return serve(p);
      if (p.op === "uncall") return calls.get(p.call)?.abort();
      if (p.op === "answer") return calls.get(p.call)?.answer(p);
      if (p.op === "notice") {
        notifications.add(p.entry);
        syncNotices();
        return;
      }
      if (p.op === "resolve") {
        notifications.resolveReplies(p.target);
        syncNotices();
        return;
      }
      if (p.op === "closed") {
        sessions.get(p.id)?.closed(p.pressure);
        return;
      }
      if (p.state) sessions.get(p.state.id)?.update(p);
      const task = pending.get(p.seq);
      if (!task) return;
      if (p.op === "accepted") task.accept?.();
      if (p.op === "rejected") task.decline?.(Error(p.error));
      if (p.op === "claim") {
        task.claim?.(p.accepted);
        task.claim = null;
      }
      if (p.op !== "response") return;
      pending.delete(p.seq);
      task.claim?.(false);
      if (p.error) task.reject(task.error(p.status || 500, p.error, p.details));
      else task.resolve(p.result);
    });
    send({ op: "init", token: global.__piWebInternalTerminalToken });
    syncNotices();
  }
  function request(packet, error, callbacks) {
    return new Promise((resolve, reject) => {
      if (
        !child?.connected ||
        pending.size >= 512 ||
        (health() === "busy" &&
          (["start", "usage", "compat", "title", "job"].includes(packet.op) ||
            (packet.op === "send" && packet.command?.type === "get_state")))
      ) {
        callbacks?.claim?.(false);
        return reject(error(503, "Pi runtime unavailable"));
      }
      const seq = ++sequence;
      pending.set(seq, { resolve, reject, error, ...callbacks });
      try {
        send({ ...packet, seq, models: global.__piModelsConfigRevision });
      } catch (e) {
        pending.delete(seq);
        callbacks?.claim?.(false);
        reject(e);
      }
    });
  }
  async function start(args, hooks) {
    launch();
    const initial = await request({ op: "start", args }, hooks.error);
    const { id } = initial;
    if (sessions.has(id)) return sessions.get(id);
    let alive = true,
      closing;
    const listeners = new Set(),
      destroyed = new Set();
    const state = initial;
    const call = (op, fields, callbacks) =>
      alive
        ? request({ op, id, ...fields }, hooks.error, callbacks)
        : Promise.reject(hooks.error(409, "Pi session closed"));
    const session = {
      sessionId: id,
      isolated: true,
      contextMeterVersion: 2,
      activeCommands: 0,
      get sessionFile() {
        return state.file;
      },
      get forcesEmptySystemPrompt() {
        return state.empty;
      },
      get skillReport() { return state.skillReport; },
      get resourcesChanged() {
        return hooks.fingerprint(state.cwd) !== state.fingerprint;
      },
      inner: {
        sessionManager: { getCwd: () => state.cwd, getLeafId: () => state.leaf },
        resourceLoader: { getAgentsFiles: () => ({ agentsFiles: state.sources.map((path) => ({ path })) }) },
        get pendingMessageCount() {
          return state.pending;
        },
      },
      subagents: {
        list: () => state.jobs,
        get: (job) => state.jobs.find((x) => x.id === job),
        cancel: (job) => call("cancel", { job }),
      },
      jobResult: (job) => call("job", { job }),
      title: () => call("title"),
      usage: (leaf) => call("usage", { leaf }),
      confine: (root) => call("confine", { root }),
      sync: () => (state.running ? Promise.resolve() : call("compat")),
      waitUntilReady: () => call("ready"),
      isAlive: () => alive && !closing,
      isRunning: () => alive && state.running,
      wakeState: () => state.wake,
      taskProgress: () => state.progress ?? undefined,
      getPendingUiRequests: () => state.requests,
      onEvent(listener) {
        listeners.add(listener);
        for (const event of state.requests) listener(event);
        return () => listeners.delete(listener);
      },
      onDestroy(cb) {
        if (!alive) cb();
        else destroyed.add(cb);
        return () => destroyed.delete(cb);
      },
      tryReleaseForMemoryPressure(...args) {
        if (alive && !state.running) void call("release", { args }).catch(() => {});
        return false;
      },
      update(packet) {
        const before = state.running;
        Object.assign(state, packet.state);
        if (before !== state.running) hooks.running();
        if (!packet.event) return;
        if (packet.mark !== undefined) packet.event[wake] = packet.mark;
        for (const listener of listeners) {
          try {
            listener(packet.event);
          } catch {
            /* closed client */
          }
        }
        hooks.event(id, packet.event);
      },
      closed(pressure) {
        if (!alive) return;
        session.releasedForMemoryPressure = pressure;
        alive = false;
        sessions.delete(id);
        for (const cb of destroyed) {
          try {
            cb();
          } catch {
            /* closed stream */
          }
        }
        listeners.clear();
        destroyed.clear();
        hooks.running();
      },
      destroy() {
        if (!alive) return closing ?? Promise.resolve();
        return (closing ??= call("close"));
      },
      async send(command) {
        if (!session.isAlive()) throw hooks.error(409, "Pi session closed");
        const { queueAccepted, queueRejected, ...body } = command;
        const queued = typeof queueAccepted === "function";
        const claim =
          body.resumeToken !== undefined && global.__piReserveInterrupted?.("pi", id, body.resumeToken);
        if (body.resumeToken !== undefined && !claim)
          throw hooks.error(409, "This interrupted turn is no longer available.");
        if (body.replyToNotice !== undefined) syncNotices();
        session.activeCommands++;
        try {
          return await call(
            "send",
            { command: body, queued, claim: !!claim, wake: command[wake] === true },
            {
              claim: claim || null,
              accept: queued ? queueAccepted : null,
              decline: queued ? queueRejected : null,
            },
          );
        } finally {
          session.activeCommands--;
        }
      },
    };
    sessions.set(id, session);
    return session;
  }
  async function shutdown() {
    stopping = true;
    const proc = child;
    if (!proc) return;
    const timer = setTimeout(() => proc.kill("SIGKILL"), 3500);
    try {
      const done = new Promise((resolve) => proc.once("exit", resolve));
      if (proc.connected) send({ op: "shutdown" });
      await done;
    } finally {
      clearTimeout(timer);
    }
  }
  return { start, health, shutdown };
}
module.exports = { createHost };
