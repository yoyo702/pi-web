/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

if (!require("./pi-cli-dispatch.mjs").dispatchPiCli()) {
  if (!process.send) throw Error("Missing Pi runtime channel");
  require("./pi-context-compat.cjs").install();
  const path = require("node:path");
  const loader = require("jiti").createJiti(__filename, { alias: { "@": path.resolve(__dirname, "..") } });
  const load = (name) => loader.import("../lib/" + name + ".ts");
  const wake = Symbol.for("pi-web.dev-task-wake");
  const post = (packet) => {
    if (process.connected)
      process.send(packet, (error) => {
        if (error) process.exit(1);
      });
  };
  // Calls to the web process (lib/pi-web-process.ts).
  const calls = new Map();
  let lastCall = 0;
  global.__piWebProcess = {
    tell: (name, ...args) => post({ op: "tell", name, args }),
    call: (name, args, { signal, answer } = {}) =>
      new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        const call = ++lastCall;
        const end = () => {
          calls.delete(call);
          signal?.removeEventListener("abort", abort);
        };
        const abort = () => {
          end();
          post({ op: "uncall", call });
          reject(signal.reason);
        };
        signal?.addEventListener("abort", abort, { once: true });
        calls.set(call, {
          answer,
          done(p) {
            end();
            if (p.error) reject(Object.assign(Error(p.error), { status: p.status }));
            else resolve(p.result);
          },
        });
        post({ op: "call", call, name, args });
      }),
  };
  async function answer({ call, ask, input }) {
    let reply;
    try {
      reply = { result: await calls.get(call)?.answer(input) };
    } catch (error) {
      reply = { error: error?.message || "It could not be asked" };
    }
    post({ op: "answer", call, ask, ...reply });
  }
  let notices = [];
  // The web process is the only notification writer and push sender.
  Object.assign(require("./notifications.cjs"), {
    list: () => notices,
    add: (entry) => post({ op: "notice", entry }),
    resolveReplies: (target) => post({ op: "resolve", target }),
  });
  const reservations = new Map();
  global.__piReserveInterrupted = (kind, id, token) => {
    const seq = reservations.get(token);
    if (!seq) return false;
    reservations.delete(token);
    return (accepted) => post({ op: "claim", seq, accepted });
  };
  function state(s, full = false) {
    const inner = s.inner;
    return {
      id: s.sessionId,
      file: s.sessionFile,
      running: s.isRunning(),
      progress: s.taskProgress() ?? null,
      wake: s.wakeState(),
      pending: inner.pendingMessageCount,
      leaf: inner.sessionManager.getLeafId(),
      ...(full && {
        requests: s.getPendingUiRequests(),
        jobs: s.subagents?.list() ?? [],
        cwd: inner.sessionManager.getCwd(),
        empty: s.forcesEmptySystemPrompt,
        fingerprint: s.resourceConfigFingerprint,
        skillReport: s.skillReport ?? null,
        sources: inner.resourceLoader?.getAgentsFiles?.().agentsFiles.map((f) => f.path) ?? [],
      }),
    };
  }
  const ready = load("rpc-manager").then((rpc) => {
    rpc.subscribeRunningSessions(() => {
      for (const s of global.__piSessions.values()) post({ op: "state", state: state(s) });
    });
    return rpc;
  });
  const bound = new WeakSet();
  function bind(s) {
    if (bound.has(s)) return;
    bound.add(s);
    // Streaming updates carry the entire growing message. Coalesce before
    // IPC as well as at SSE output. Never delay a completed message or a tool.
    let timer, pending;
    function flush() {
      clearTimeout(timer);
      timer = undefined;
      if (!pending) return;
      const event = pending;
      pending = undefined;
      post({ op: "event", state: state(s), event });
    }
    s.onEvent((event) => {
      if (event.type === "message_update") {
        pending = event;
        timer ??= setTimeout(flush, 50);
        return;
      }
      flush();
      const full = event.type.startsWith("extension_ui") || event.type === "subagents_changed";
      post({ op: "event", state: state(s, full), event, mark: event[wake] });
    });
    s.onDestroy(() => {
      clearTimeout(timer);
      post({ op: "closed", id: s.sessionId, pressure: s.releasedForMemoryPressure });
    });
  }
  async function handle(p) {
    const rpc = await ready;
    if (p.op === "start") {
      const { session } = await rpc.startRpcSession(...p.args);
      bind(session);
      return state(session, true);
    }
    const s = rpc.getRpcSession(p.id);
    if (!s?.isAlive()) throw Object.assign(Error("Pi session closed"), { status: 409 });
    switch (p.op) {
      case "close":
        return s.destroy();
      case "release":
        return s.tryReleaseForMemoryPressure(...p.args);
      case "ready":
        return s.waitUntilReady();
      case "confine":
        return s.confine(p.root);
      case "compat":
        return rpc.synchronizeModelCompat(s);
      case "cancel":
        return s.subagents.cancel(p.job);
      case "job":
        return s.subagents.get(p.job);
      case "usage":
        return s.inner.sessionManager.getLeafId() === p.leaf
          ? (await load("context-recovery")).readLiveContextUsage(s.inner)
          : null;
      case "title": {
        await s.waitUntilReady();
        const result = await (await load("session-title")).generateSessionTitle(s.inner);
        if (!s.isAlive()) throw Object.assign(Error("Pi session closed"), { status: 409 });
        s.inner.setSessionName(result.title);
        return result;
      }
      case "send": {
        const cmd = p.command;
        if (cmd.type === "abort" && cmd.stopToken && cmd.stopToken !== s.taskProgress()?.stopToken)
          throw Object.assign(Error("This turn is no longer active."), { status: 409 });
        if (p.wake) cmd[wake] = true;
        if (p.queued) {
          cmd.queueAccepted = () => post({ op: "accepted", seq: p.seq });
          cmd.queueRejected = (error) => post({ op: "rejected", seq: p.seq, error: error.message });
        }
        if (p.claim) reservations.set(cmd.resumeToken, p.seq);
        try {
          const result = await s.send(cmd);
          if (cmd.type === "set_model")
            return { ...result, contextUsage: (await load("context-recovery")).readLiveContextUsage(s.inner) };
          return result;
        } finally {
          if (p.claim) reservations.delete(cmd.resumeToken);
        }
      }
      default:
        throw Error("Unknown runtime operation");
    }
  }
  process.on("message", (p) => {
    if (p.op === "init") {
      global.__piWebInternalTerminalToken = p.token;
      require("./memory-pressure.cjs").start();
      return;
    }
    if (p.op === "called") return void calls.get(p.call)?.done(p);
    if (p.op === "ask") return void answer(p);
    if (p.op === "notices") {
      notices = p.rows;
      return;
    }
    if (p.op === "shutdown") {
      // What the sessions still told goes out first, such as that work of a task was interrupted.
      Promise.resolve(global.__piShutdownSessions?.()).finally(() => process.send({ op: "bye" }, () => process.exit()));
      return;
    }
    // Models are saved in the web process; an open session has to read them again.
    global.__piModelsConfigRevision = p.models;
    const finish = (response) => {
      const s = global.__piSessions?.get(p.id);
      post({ op: "response", seq: p.seq, ...(s?.isAlive() && { state: state(s, true) }), ...response });
    };
    handle(p).then(
      (result) => finish({ result }),
      (e) => finish({ error: e.message || "Pi command failed", status: e.status, details: e.details }),
    );
  });
  process.once("disconnect", () => process.exit());
  setInterval(() => post({ op: "beat" }), 2000).unref();
}
