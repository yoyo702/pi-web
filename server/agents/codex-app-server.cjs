/* eslint-disable @typescript-eslint/no-require-imports */
"use strict"; // Optional Codex app-server process manager.
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const { join } = require("node:path");
const workspaceStatus = require("../workspace-status.cjs");
const requests = require("./codex-requests.cjs");
const notifications = require("../notifications.cjs");
const { attachProjectRoot } = require("./project-root.cjs");
const { createSubAgents } = require("./codex-subagents.cjs");
const { appendEvent } = require("./event-replay.cjs");
const { chatPosition } = require("./chat-position.cjs");
const { noteHere } = require("../sessions-here.cjs");
// On global: Next's bundle (lib/bot-engines.ts) loads a copy of this module.
const sessions = global.__piWebCodexChatSessions || new Map();
global.__piWebCodexChatSessions = sessions;
const modelCatalogCache = global.__piWebCodexModelCatalogCache || new Map();
global.__piWebCodexModelCatalogCache = modelCatalogCache;
const MODEL_CATALOG_TTL_MS = 10 * 60_000;
// Leave enough time for thread/resume and EventSource reconnects before releasing ownership.
const DEFAULT_RUNTIME_OPTIONS = { command: "codex", args: ["app-server", "--stdio"], env: undefined, idleMs: 30_000 };
let runtimeOptions = DEFAULT_RUNTIME_OPTIONS;
/** Tests point runtimes at a fake app-server; `null` restores the defaults. */
function configure(options) { runtimeOptions = options ? { ...DEFAULT_RUNTIME_OPTIONS, ...options } : DEFAULT_RUNTIME_OPTIONS; }
if (!global.__piWebCodexAppServerCleanup) { global.__piWebCodexAppServerCleanup = true; process.once("exit", () => { for (const state of sessions.values()) state.child.kill(); }); }
function cancelIdleShutdown(state) { if (state.idleTimer) { clearTimeout(state.idleTimer); state.idleTimer = null; } }
function stop(threadId) {
  const state = sessions.get(threadId);
  if (!state) return false;
  cancelIdleShutdown(state);
  sessions.delete(threadId);
  workspaceStatus.notify("codex_runtimes");
  try { state.child.kill(); } catch { /* process already exited */ }
  return true;
}
// Server shutdown. Ctrl+C also reaches the app-server children (same process
// group); stopping them first keeps their exits from being recorded as failed turns.
function shutdownRuntimes() {
  for (const threadId of [...sessions.keys()]) stop(threadId);
}
async function stopAndWait(threadId) {
  const state = sessions.get(threadId);
  if (!state) return false;
  const child = state.child;
  stop(threadId);
  if (child.exitCode !== null || child.signalCode !== null) return true;
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 2_000);
    timer.unref?.();
    child.once("exit", () => { clearTimeout(timer); resolve(); });
  });
  return true;
}
// A turn, approval or running sub-agent keeps the runtime alive without a
// viewer, so closing the tab (or a phone locking) does not interrupt it; the
// idle timer restarts when they end.
function isBusy(state) { return Boolean(state.activeTurnId || state.incoming?.size); }
function shouldStayUp(state) { return state.listeners.size > 0 || isBusy(state) || Boolean(state.agents?.running()); }
// Created on first use: the thread id of a new chat is known only after thread/start.
function subAgentsOf(state) { if (!state.agents) state.agents = createSubAgents(state.threadId); return state.agents; }
function scheduleIdleShutdown(state) {
  cancelIdleShutdown(state);
  if (state.listeners.size > 0 || isBusy(state)) return;
  // Running sub-agents hold it up until they have been silent too long (a crashed one sends nothing more).
  const delay = Math.max(runtimeOptions.idleMs, (state.agents?.quietAt() ?? 0) - Date.now());
  state.idleTimer = setTimeout(() => {
    state.idleTimer = null;
    if (sessions.get(state.threadId) !== state) return;
    if (!shouldStayUp(state)) stop(state.threadId);
    else if (!state.listeners.size && !isBusy(state)) scheduleIdleShutdown(state);
  }, delay);
  state.idleTimer.unref?.();
}
// Sessions being archived or deleted; no runtime may start for them meanwhile.
const removing = global.__piWebCodexRemoving || new Set();
global.__piWebCodexRemoving = removing;
async function withRemovalLock(threadId, task) {
  if (removing.has(threadId)) throw Object.assign(new Error("This Codex session is already being archived or deleted"), { code: "session_busy" });
  removing.add(threadId);
  try { return await task(); } finally { removing.delete(threadId); }
}
function isRemoving(threadId) { return removing.has(threadId); }
function protocolError(error) {
  const message = error?.message || "Codex app-server error";
  if (/already has an active writer/i.test(message)) {
    return Object.assign(new Error("This session is open in another Codex client (for example the ChatGPT desktop app). Quit that app completely and try again, or fork the session from the Agents panel."), { code: "writer_conflict" });
  }
  return Object.assign(new Error(message), { code: "rpc_error", rpcCode: error?.code, rpcData: error?.data });
}
function handleProtocolMessage(state, message) {
  // JSON-RPC ids are scoped to each direction. A Codex server request may use
  // the same numeric id as one of our pending client requests, so `method`
  // must take precedence over an id lookup.
  if (!message.method && message.id != null && state.pending.has(message.id)) {
    const pending = state.pending.get(message.id);
    state.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(protocolError(message.error));
    else pending.resolve(message.result);
    return;
  }
  // A request pi-web cannot answer is refused now instead of stalling the turn;
  // the browser gets a notice saying what was declined.
  if (message.id != null && message.method && !requests.isSupported(message.method)) {
    console.warn(`[pi-web] Declined unsupported Codex request ${message.method}`);
    state.child?.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `pi-web does not support ${message.method}` } })}\n`);
    message = { method: "codex/unsupportedRequest", params: { method: message.method } };
  }
  const isRequest = message.id != null && Boolean(message.method);
  if (state.threadId) {
    const agents = subAgentsOf(state);
    const agentsChanged = agents.observe(message);
    if (agentsChanged) workspaceStatus.notify("codex_runtimes");
    // A sub-agent's own events do not belong to the parent's turn or chat;
    // its approval requests (and their resolution) do, since only this chat can answer them.
    if (!isRequest && message.method !== "serverRequest/resolved" && (agents.isChild(message.params?.threadId) || agents.isChild(message.params?.thread?.id))) {
      // Wake only the worker watching this runtime. Child content stays private.
      if (agentsChanged && !state.activeTurnId) state.onWorkerChildrenChanged?.();
      if (agentsChanged && !state.idleTimer) scheduleIdleShutdown(state);
      return;
    }
  }
  recordNotification(state, message);
  if (message.method === "turn/started") {
    state.turnStartedAt = Date.now();
    state.editFiles = new Set();
    state.activity = "Starting turn";
    state.activeTurnId = message.params?.turn?.id || message.params?.turnId || state.activeTurnId;
    cancelIdleShutdown(state);
    if (state.agents?.pruneFinished()) workspaceStatus.notify("codex_runtimes");
  }
  if (state.activeTurnId) {
    state.lastEventAt = Date.now();
    if (message.method === "item/started") {
      switch (message.params?.item?.type) {
        case "commandExecution": state.activity = "Running command"; break;
        case "fileChange": state.activity = "Editing files"; break;
        case "agentMessage": state.activity = "Writing response"; break;
        case "reasoning": state.activity = "Thinking"; break;
        default: state.activity = "Working";
      }
    } else if (message.method === "item/completed") {
      state.activity = "Working";
      const item = message.params?.item;
      if (item?.type === "fileChange" && Array.isArray(item.changes)) {
        for (const change of item.changes) {
          if (state.editFiles?.size >= 12) break;
          if (typeof change?.path === "string") state.editFiles?.add(change.path);
        }
      }
    }
  }
  // Approvals left open when a turn ends can no longer be answered, except
  // those of sub-agents still running: the chat drops every card at the end
  // of the turn, so they are sent again after it.
  let stillOpen = [];
  if (message.method === "turn/completed") {
    stillOpen = [...state.incoming.values()].filter((request) => state.agents?.isChild(request.params?.threadId));
    state.activeTurnId = null;
    state.turnStartedAt = null;
    state.incoming.clear();
  }
  if (message.method === "serverRequest/resolved" && message.params?.requestId != null) state.incoming.delete(String(message.params.requestId));
  if (message.id != null && message.method) state.incoming.set(String(message.id), message);
  const changed = (message.method === "turn/started" || message.method === "turn/completed" || message.method === "serverRequest/resolved" || (message.id != null && message.method));
  if (changed) workspaceStatus.notify("codex_runtimes");
  if ((message.method === "turn/completed" || message.method === "serverRequest/resolved") && !state.idleTimer) scheduleIdleShutdown(state);
  broadcast(state, message);
  for (const request of stillOpen) { state.incoming.set(String(request.id), request); broadcast(state, request); }
}
function broadcast(state, message) {
  const event = { ...message, piSeq: state.nextEventSeq++, piRuntime: state.runtimeId };
  appendEvent(state, event);
  for (const listener of state.listeners) listener(event);
}
// Turn outcomes and approval requests go to the shared activity notifications.
function recordNotification(state, message) {
  if (message.method === "thread/name/updated" && message.params?.threadName) state.title = message.params.threadName;
  const base = { kind: "codex", targetId: state.threadId, cwd: state.cwd, title: state.title || "Codex chat", projectRoot: state.projectRoot };
  if (message.method === "turn/completed") {
    const turn = message.params?.turn;
    if (state.turnStartedAt) base.elapsedMs = Date.now() - state.turnStartedAt;
    if (state.editFiles) base.editFiles = [...state.editFiles];
    if (turn?.error || turn?.status === "failed") notifications.add({ ...base, event: "failed", detail: turn?.error?.message || "Turn failed" });
    // `quiet`: a Bot's work, whose Bot tells the user.
    else if (turn?.status === "completed" && !state.quiet && !global.__tianforgeBotAgents?.quiet(state)) notifications.add({ ...base, event: "completed" });
    state.botWake = undefined;
  } else if (message.id != null && message.method && !global.__tianforgeBotAgents?.quietAsk(state, message.method)) {
    notifications.add({ ...base, event: "approval" });
  }
}
function failState(state, error) {
  if (state.failure) return;
  state.failure = error instanceof Error ? error : new Error(String(error));
  cancelIdleShutdown(state);
  if (sessions.get(state.threadId) === state) {
    sessions.delete(state.threadId);
    workspaceStatus.notify("codex_runtimes");
    // A crash mid-turn ends the turn without turn/completed. A stopped runtime is no longer in `sessions`.
    if (state.activeTurnId) notifications.add({ kind: "codex", event: "failed", targetId: state.threadId, cwd: state.cwd, title: state.title || "Codex chat", projectRoot: state.projectRoot, detail: state.failure.message });
  }
  // stderr may name local paths; it goes to the server log, not to clients.
  const detail = state.stderrTail?.trim();
  if (detail) console.warn(`[pi-web] Codex app-server for ${state.threadId}: ${state.failure.message}\n${detail}`);
  const failure = Object.assign(new Error(state.failure.message), { code: "runtime_unavailable" });
  for (const pending of state.pending.values()) { clearTimeout(pending.timer); pending.reject(failure); }
  state.pending.clear();
  for (const listener of state.listeners) listener({ method: "codex/closed", params: { error: failure.message } });
}
// The process for one thread; the caller registers it in `sessions` once it knows the thread id.
function spawnRuntime(threadId, cwd) {
  const child = spawn(runtimeOptions.command, runtimeOptions.args, { cwd, env: runtimeOptions.env, stdio: ["pipe", "pipe", "pipe"] });
  // Event sequence numbers restart with each process; runtimeId lets a
  // reconnecting client tell a new process from the one it last saw.
  const state = { child, threadId, cwd, runtimeId: crypto.randomUUID().slice(0, 8), nextId: 1, nextEventSeq: 1, activeTurnId: null, pending: new Map(), incoming: new Map(), listeners: new Set(), buffer: "", stderrTail: "", failure: null, events: [], idleTimer: null, loaded: false };
  child.once("exit", () => state.skillStage?.done());
  attachProjectRoot(state, cwd);
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { state.buffer += chunk; let index; while ((index = state.buffer.indexOf("\n")) >= 0) { const line = state.buffer.slice(0, index); state.buffer = state.buffer.slice(index + 1); try { handleProtocolMessage(state, JSON.parse(line)); } catch {} } });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { state.stderrTail = `${state.stderrTail}${chunk}`.slice(-16_384); });
  child.on("error", (error) => failState(state, new Error(`Unable to start Codex app-server: ${error.message}`)));
  // EPIPE after Codex exits; unhandled, it would crash the server.
  child.stdin.on("error", (error) => failState(state, error));
  child.on("exit", () => failState(state, new Error("Codex app-server exited")));
  state.request = (method, params) => new Promise((resolve, reject) => { if (state.failure) { reject(state.failure); return; } const id = state.nextId++; const timer = setTimeout(() => { if (state.pending.delete(id)) reject(Object.assign(new Error(`Codex did not answer ${method} in time`), { code: "runtime_timeout" })); }, 60_000); state.pending.set(id, { resolve, reject, timer }); state.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (error) => { if (error) failState(state, error); }); });
  return state;
}
/** Rules and tools of a Bot's own chat (lib/bot-agents.ts); nothing for every other folder. */
function botOptions(state) {
  const bot = global.__tianforgeBotAgents?.launch("codex", state);
  if (!bot) return {};
  state.child.once("exit", bot.done); state.child.once("error", bot.done);
  return { developerInstructions: bot.prompt, config: { mcp_servers: { [bot.mcp.name]: {
    command: bot.mcp.command, args: bot.mcp.args, env: bot.mcp.env,
    // A tool waits for the user's answer; the tools ask themselves where it matters.
    tool_timeout_sec: 86_400, tools: Object.fromEntries(bot.mcp.tools.map((tool) => [tool, { approval_mode: "approve" }])),
  } } } };
}
// One app-server per thread. Register before start/resume and recheck the
// manifest at idle turn boundaries. Never persist paths in the user's config.
async function syncBotSkills(state, owner) {
  const hooks = global.__tianforgeBotAgents;
  const snapshot = await hooks?.sessionSkills?.("codex", state.cwd, state.threadId || "", owner);
  if (snapshot?.fingerprint === state.skillFingerprint) return;
  state.skillReport = snapshot ? { botId: snapshot.botId, role: snapshot.role, fingerprint: snapshot.fingerprint,
    state: "pending" } : null;
  const old = state.skillStage;
  const next = snapshot?.enabled.length ? hooks.stageSkills(snapshot, "codex") : null;
  let verified = true;
  if (old || next) {
    try {
      await state.request("skills/extraRoots/set", { extraRoots: next ? [next.skills] : [] });
      const listed = await state.request("skills/list", { cwds: [state.cwd], forceReload: true });
      const paths = new Set(listed.data.flatMap(row => row.skills.filter(s => s.enabled).map(s => s.path)));
      if (next) verified = snapshot.enabled.every(s => paths.has(join(next.skills, s.name, "SKILL.md")));
    } catch (error) {
      next?.done();
      // Unknown methods on older app-servers leave the compatibility tool available.
      if (!old && /unknown method|method not found|unsupported method/i.test(error.message)) {
        state.skillFingerprint = snapshot?.fingerprint;
        state.skillReport.state = "unavailable";
        return;
      }
      if (state.skillReport) state.skillReport.state = "unavailable";
      state.skillFingerprint = null;
      throw error;
    }
    old?.done();
    state.skillStage = next;
  }
  state.skillFingerprint = snapshot?.fingerprint;
  if (state.skillReport) state.skillReport.state = !verified ? "unavailable" : next ? "loaded" : "empty";
}
const INITIALIZE = { clientInfo: { name: "pi-web", version: "0.8.1" }, capabilities: {} };
function start({ threadId, cwd, model, serviceTier, approvalPolicy = "untrusted", sandbox }) {
  if (sessions.has(threadId)) { const existing = sessions.get(threadId); if (existing.loaded) { cancelIdleShutdown(existing); scheduleIdleShutdown(existing); } return existing; }
  if (removing.has(threadId)) throw Object.assign(new Error("This Codex session is being archived or deleted"), { code: "session_busy" });
  const state = spawnRuntime(threadId, cwd);
  // What a chat reopened without its tab should show (listed on codex_runtimes).
  state.settings = { model: model || null, reasoningEffort: null, serviceTier: serviceTier || null, approvalPolicy };
  state.sandbox = sandbox;
  sessions.set(threadId, state); workspaceStatus.notify("codex_runtimes");
  state.ready = state.request("initialize", INITIALIZE).then(() => syncBotSkills(state)).then(() => state.request("thread/resume", { ...botOptions(state), threadId, cwd, model: model || null, serviceTier: serviceTier || null, approvalPolicy, ...(sandbox ? { sandbox } : {}) })).then((result) => { state.title = state.title || result?.thread?.name || result?.thread?.preview || ""; return result; });
  // A runtime that never resumed is useless; drop it so the next request retries.
  // The idle clock starts once the thread is loaded, not while it is loading.
  state.ready.then(() => { state.loaded = true; if (!state.idleTimer) scheduleIdleShutdown(state); }, () => { if (sessions.get(threadId) === state) stop(threadId); });
  return state;
}
/** Starts a new thread in `cwd`; its runtime is registered under the id Codex gives it. */
async function create({ cwd, model, serviceTier, approvalPolicy = "untrusted", sandbox, botWorker = false, owner }) {
  const state = spawnRuntime(null, cwd);
  state.settings = { model: model || null, reasoningEffort: null, serviceTier: serviceTier || null, approvalPolicy };
  state.sandbox = sandbox;
  try {
    await state.request("initialize", INITIALIZE);
    if (!botWorker || owner) await syncBotSkills(state, owner);
    const result = await state.request("thread/start", { ...(botWorker ? {} : botOptions(state)), cwd, model: model || null, serviceTier: serviceTier || null, approvalPolicy, ...(sandbox ? { sandbox } : {}) });
    if (typeof result?.thread?.id !== "string") throw Object.assign(new Error("Codex did not return a thread id"), { code: "runtime_unavailable" });
    state.threadId = result.thread.id;
  } catch (error) {
    try { state.child.kill(); } catch { /* process already exited */ }
    throw error;
  }
  state.ready = Promise.resolve();
  state.loaded = true;
  sessions.set(state.threadId, state); workspaceStatus.notify("codex_runtimes");
  scheduleIdleShutdown(state);
  return state;
}
// `sandbox` also applies to a thread that was loaded with another one.
const SANDBOX_POLICIES = { "read-only": "readOnly", "workspace-write": "workspaceWrite" };
async function prompt(state, text, model = null, approvalPolicy = null, images = [], clientUserMessageId = null, effort = null, serviceTier = null, sandbox = null) { await state.ready; noteHere(state.threadId); await syncBotSkills(state); if (!state.title && text) state.title = text; const result = await state.request("turn/start", { threadId: state.threadId, cwd: state.cwd, input: [...(text ? [{ type: "text", text }] : []), ...images.map((url) => ({ type: "image", url }))], clientUserMessageId, approvalPolicy, model, effort, serviceTier, summary: "auto", ...(sandbox && sandbox !== state.sandbox ? { sandboxPolicy: { type: SANDBOX_POLICIES[sandbox] } } : {}) }); if (sandbox) state.sandbox = sandbox; if (state.settings) { if (model) state.settings.model = model; if (effort) state.settings.reasoningEffort = effort; if (serviceTier) state.settings.serviceTier = serviceTier; if (approvalPolicy) state.settings.approvalPolicy = approvalPolicy; } state.activeTurnId = result?.turn?.id || result?.id || state.activeTurnId; if (state.activeTurnId) cancelIdleShutdown(state); workspaceStatus.notify("codex_runtimes"); return result; }
// Adds input to the running turn. Codex refuses it if that turn has already ended.
async function steer(state, text, images = [], clientUserMessageId = null) {
  await state.ready;
  if (!state.activeTurnId) throw Object.assign(new Error("No active turn to add this message to"), { code: "no_active_turn" });
  try {
    return await state.request("turn/steer", { threadId: state.threadId, expectedTurnId: state.activeTurnId, clientUserMessageId, input: [...(text ? [{ type: "text", text }] : []), ...images.map((url) => ({ type: "image", url }))] });
  } catch (error) {
    // The turn ended (or a review/compact turn cannot take input); the browser queues the message instead.
    const notSteerable = /activeTurnNotSteerable/.test(JSON.stringify(error.rpcData ?? null));
    if (error.code === "rpc_error" && (notSteerable || /no active turn|expected active turn id/i.test(error.message))) throw Object.assign(new Error("This turn can no longer take new input", { cause: error }), { code: "no_active_turn" });
    throw error;
  }
}
// A thread just started here has no turns on disk until Codex writes the first
// message; the event replay has the running turn meanwhile.
async function readThread(state) {
  await state.ready;
  try { return await state.request("thread/read", { threadId: state.threadId, includeTurns: true }); } catch (error) {
    if (!/not materialized/i.test(error?.message ?? "")) throw error;
    return state.request("thread/read", { threadId: state.threadId, includeTurns: false });
  }
}
async function command(state, name) { await state.ready; if (name === "compact") return state.request("thread/compact/start", { threadId: state.threadId }); if (name === "review") return state.request("review/start", { threadId: state.threadId, target: { type: "uncommittedChanges" }, delivery: "inline" }); if (name === "models") return state.request("model/list", { cursor: null, includeHidden: false, limit: 100 }); throw Object.assign(new Error(`Unsupported Codex command: /${name}`), { code: "invalid_request" }); }
// `answer` is the browser's reply; codex-requests turns it into the protocol result.
function respond(state, requestId, answer) {
  const request = state.incoming.get(String(requestId));
  if (!request) throw Object.assign(new Error("Approval request is no longer pending"), { code: "approval_expired" });
  const result = requests.responseFor(request, answer);
  state.incoming.delete(String(requestId));
  workspaceStatus.notify("codex_runtimes");
  state.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
}
// Forks `threadId` into a new thread, keeping the turns up to and including
// `lastTurnId` (all of them without it). A Codex process stays the writer of
// every thread it has loaded, even after `thread/unsubscribe`, so the fork is
// made by a short-lived process: once it exits, the fork's own chat runtime can
// resume it. Forking only reads the source rollout, so the source may be open
// in a chat or another client meanwhile.
async function fork({ threadId, cwd }, lastTurnId = null) {
  if (removing.has(threadId)) throw Object.assign(new Error("This Codex session is being archived or deleted"), { code: "session_busy" });
  const state = spawnRuntime(threadId, cwd);
  // "close", not "exit": a process that failed to spawn never emits "exit".
  const exited = new Promise((resolve) => state.child.once("close", resolve));
  try {
    await state.request("initialize", INITIALIZE);
    return await state.request("thread/fork", { threadId, cwd, excludeTurns: true, ...(lastTurnId ? { lastTurnId } : {}) });
  } finally {
    // Marked failed first so the expected exit is not logged as a crash.
    state.failure = state.failure || new Error("closed");
    state.child.stdin.end();
    const killTimer = setTimeout(() => { try { state.child.kill(); } catch { /* process already exited */ } }, 5_000);
    await exited;
    clearTimeout(killTimer);
  }
}
async function interrupt(state, fallbackTurnId = null, expected) {
  await state.ready;
  const turnId = state.activeTurnId || fallbackTurnId;
  if (!turnId || (expected !== undefined && (sessions.get(state.threadId) !== state || expected !== state.runtimeId + ":" + turnId))) {
    throw Object.assign(new Error(expected === undefined ? "No active turn was found" : "This turn is no longer active."), { code: "no_active_turn" });
  }
  return state.request("turn/interrupt", { threadId: state.threadId, turnId });
}
function subscribe(state, listener, afterSeq = 0) {
  cancelIdleShutdown(state);
  if (afterSeq && afterSeq < (state.droppedThrough || 0)) listener({ method: "codex/reset" });
  else for (const event of state.events) if ((event.piSeq || 0) > afterSeq) listener(event);
  state.listeners.add(listener);
  workspaceStatus.notify("codex_runtimes");
  return () => { state.listeners.delete(listener); workspaceStatus.notify("codex_runtimes"); scheduleIdleShutdown(state); };
}
function isClaimed(threadId) { return sessions.has(threadId); }
function get(threadId) { return sessions.get(threadId) ?? null; }
function isAttached(threadId) { return Boolean(sessions.get(threadId)?.listeners.size); }
function snapshot(state) {
  // Approvals have a separate live owner and must survive replay eviction.
  const events = [...state.events];
  for (const request of state.incoming?.values() || []) {
    if (!events.some((event) => event.id != null && String(event.id) === String(request.id))) events.push(request);
  }
  return events;
}
function runtimeForSession(threadId) {
  const state = sessions.get(threadId);
  if (!state) return null;
  const runState = state.incoming.size ? "approval" : state.activeTurnId ? "running" : "idle";
  return { owner: "chat", state: runState, connected: state.listeners.size > 0 };
}
function listRuntimes(options) {
  return [...sessions.entries()].map(([threadId, state]) => ({
    threadId,
    cwd: state.cwd,
    settings: state.settings ?? null,
    projectRoot: state.projectRoot,
    ...runtimeForSession(threadId),
    ...(options?.taskDetails && state.activeTurnId && state.turnStartedAt && { progress: {
      stopToken: state.runtimeId + ":" + state.activeTurnId,
      startedAt: state.turnStartedAt, updatedAt: state.lastEventAt, activity: state.activity,
      title: state.title?.slice(0, 160),
      question: state.incoming.values().next().value?.params?.questions?.[0]?.question?.slice?.(0, 280),
    } }),
    agents: state.agents?.list() ?? [],
  }));
}
async function readModels(cwd) {
  const child = spawn("codex", ["app-server", "--stdio"], { cwd, stdio: ["pipe", "pipe", "pipe"] });
  let nextId = 1;
  let buffer = "";
  let stderrTail = "";
  let failure = null;
  const pending = new Map();
  const fail = (cause) => {
    if (failure) return;
    failure = cause instanceof Error ? cause : new Error(String(cause));
    const detail = stderrTail.trim();
    const error = new Error(detail ? `${failure.message}: ${detail}` : failure.message);
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(error); }
    pending.clear();
  };
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
      try {
        const message = JSON.parse(line);
        if (message.method || message.id == null || !pending.has(message.id)) continue;
        const entry = pending.get(message.id); pending.delete(message.id); clearTimeout(entry.timer);
        if (message.error) entry.reject(new Error(message.error.message || "Codex app-server error"));
        else entry.resolve(message.result);
      } catch { /* ignore non-protocol output */ }
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderrTail = `${stderrTail}${chunk}`.slice(-16_384); });
  child.on("error", (error) => fail(new Error(`Unable to start Codex app-server: ${error.message}`)));
  child.stdin.on("error", (error) => fail(error));
  child.on("exit", () => fail(new Error("Codex app-server exited")));
  const request = (method, params) => new Promise((resolve, reject) => {
    if (failure) return reject(failure);
    const id = nextId++;
    const timer = setTimeout(() => { if (pending.delete(id)) reject(new Error(`${method} timed out`)); }, 30_000);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (error) => { if (error) fail(error); });
  });
  try {
    await request("initialize", { clientInfo: { name: "pi-web", version: "0.8.1" }, capabilities: {} });
    return await request("model/list", { cursor: null, includeHidden: false, limit: 100 });
  } finally {
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    try { child.kill(); } catch { /* process already exited */ }
  }
}
async function listModels(cwd) {
  const now = Date.now();
  const cached = modelCatalogCache.get(cwd);
  if (cached?.value && cached.expiresAt > now) return cached.value;
  if (cached?.promise) return cached.promise;
  const promise = readModels(cwd).then((value) => {
    modelCatalogCache.set(cwd, { value, expiresAt: Date.now() + MODEL_CATALOG_TTL_MS });
    return value;
  }).catch((error) => {
    if (modelCatalogCache.get(cwd)?.promise === promise) modelCatalogCache.delete(cwd);
    throw error;
  });
  modelCatalogCache.set(cwd, { promise, expiresAt: 0 });
  return promise;
}
function position(id, after, authorize) {
  const state = sessions.get(id);
  if (state) authorize(state.cwd);
  return chatPosition(state, after);
}

// Inbox reads must never start a CLI or resurrect an expired request.
function inbox(id, authorize, expected) {
  const state = sessions.get(id);
  if (!state || (expected !== undefined && state.runtimeId !== expected)) {
    throw Object.assign(new Error("This request has expired"), { code: "approval_expired" });
  }
  authorize(state.cwd);
  return state;
}

function launchCommand() {
  return { command: runtimeOptions.command, path: (runtimeOptions.env ?? process.env).PATH ?? "/usr/bin:/bin" };
}

module.exports = { launchCommand, get, inbox, position, configure, withRemovalLock, isRemoving, start, create, stop, stopAndWait, shutdownRuntimes, prompt, steer, readThread, command, respond, fork, interrupt, subscribe, isClaimed, isAttached, snapshot, runtimeForSession, listRuntimes, listModels, handleProtocolMessage, failState };

workspaceStatus.registerProvider("codex_runtimes", (options) => ({ runtimes: listRuntimes(options).filter(item => !require("../bot-session-index.cjs").hidden(item.threadId)) }));
