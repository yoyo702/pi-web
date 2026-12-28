/* eslint-disable @typescript-eslint/no-require-imports */
"use strict"; // Optional Codex agent HTTP bridge.

const appServer = require("./codex-app-server.cjs");
const catalog = require("./codex-sessions.cjs");
const terminals = require("./terminal-api.cjs");
const terminalManager = require("./terminal-manager.cjs");
const { readBody } = require("../http-body.cjs");
const { streamEvents } = require("./event-stream.cjs");

const MAX_BODY_BYTES = 20 * 1024 * 1024;
function isPath(pathname) { return pathname === "/api/codex/models" || pathname === "/api/codex/chat" || /^\/api\/codex\/chat\/[0-9a-f-]+(?:\/(?:sync|events|approve|command|interrupt|stop-turn|fork|claim|steer))?$/i.test(pathname); }
function requestError(message, code = "invalid_request") { return Object.assign(new Error(message), { code }); }
async function read(req) {
  let text;
  try { text = await readBody(req, MAX_BODY_BYTES); } catch { throw requestError("request body is too large"); }
  try { return text ? JSON.parse(text) : {}; } catch { throw requestError("invalid request body"); }
}
function send(res, status, body) { res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(status === 204 ? undefined : JSON.stringify(body)); }
function imageInputs(value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 5) throw requestError("images must contain at most 5 items");
  return value.map((url) => {
    if (typeof url !== "string" || !/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(url)) throw requestError("invalid image attachment");
    if (url.length > 8 * 1024 * 1024) throw requestError("an image attachment is too large");
    return url;
  });
}
// Session file paths stay on the server.
function withoutPath(result) {
  if (!result?.thread) return result;
  const thread = { ...result.thread };
  delete thread.path;
  return { ...result, thread };
}
async function sessionFor(id) {
  let session;
  try { session = await catalog.requireSession(id); } catch (error) {
    // A chat just created here may not be in Codex's session files yet.
    const created = error?.code === "not_found" && appServer.listRuntimes().find((runtime) => runtime.threadId === id);
    if (!created) throw error;
    return { id, cwd: terminals.authorizedCwd(created.cwd), archived: false, created: true };
  }
  // Resuming would write to a rollout that archive has moved away (an open
  // chat tab keeps polling after its session is archived elsewhere).
  if (session.archived) throw requestError("This Codex session is archived. Restore it to continue.", "session_archived");
  return { ...session, cwd: terminals.authorizedCwd(session.cwd) };
}
// Reading (history, events, reconcile) never takes a session from a terminal.
function runtime(session, url) {
  if (!appServer.isClaimed(session.id) && terminalManager.runtimeForSession(session.id)) throw requestError("This session is running in a Codex terminal. Stop the terminal to continue here.", "terminal_owns_session");
  const model = url.searchParams.get("model");
  const serviceTier = url.searchParams.get("serviceTier");
  const approvalPolicy = url.searchParams.get("approvalPolicy");
  if (model && !/^[A-Za-z0-9._:/-]+$/.test(model)) throw requestError("invalid model");
  if (serviceTier && !/^[A-Za-z0-9._-]+$/.test(serviceTier)) throw requestError("invalid service tier");
  if (approvalPolicy && !["untrusted", "on-request", "never"].includes(approvalPolicy)) throw requestError("invalid approval policy");
  return appServer.start({ threadId: session.id, cwd: session.cwd, model: model || null, serviceTier: serviceTier || null, approvalPolicy: approvalPolicy || "untrusted" });
}
// Writes take the session. A terminal resuming it is stopped. A Codex terminal
// in the same folder whose session is unknown (`new`, `resume-last`, `fork`)
// may be writing it too: the user decides (`terminals: "stop" | "ignore"`).
async function claim(session, terminalsChoice) {
  if (terminalsChoice !== "stop" && terminalsChoice !== "ignore") {
    const unknown = terminalManager.unknownCodexTerminals(session.cwd);
    if (unknown.length) throw Object.assign(requestError("A Codex terminal is running in this folder and may be writing this session.", "terminal_conflict"), { terminals: unknown.map((terminal) => ({ id: terminal.id, title: terminal.title, launchMode: terminal.launchMode })) });
  }
  const stopped = await terminals.claimCodexSession(session.id, terminalsChoice === "stop" ? { cwd: session.cwd } : undefined);
  // A loaded runtime has not seen turns the terminal added; reload it.
  if (stopped && appServer.runtimeForSession(session.id)?.state === "idle") await appServer.stopAndWait(session.id);
}
function messageInput(body) {
  const images = imageInputs(body.images);
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (body.text != null && typeof body.text !== "string") throw requestError("text must be a string");
  if (!text && !images.length) throw requestError("text or an image is required");
  if (body.clientMessageId != null && (typeof body.clientMessageId !== "string" || !/^[A-Za-z0-9._:-]{1,120}$/.test(body.clientMessageId))) throw requestError("invalid client message id");
  return { text, images, clientMessageId: body.clientMessageId || null };
}
function turnOptions(body) {
  if (body.model != null && (typeof body.model !== "string" || !/^[A-Za-z0-9._:/-]+$/.test(body.model))) throw requestError("invalid model");
  if (body.effort != null && (typeof body.effort !== "string" || !["low", "medium", "high", "xhigh", "max", "ultra"].includes(body.effort))) throw requestError("invalid reasoning effort");
  if (body.serviceTier != null && (typeof body.serviceTier !== "string" || !/^[A-Za-z0-9._-]+$/.test(body.serviceTier))) throw requestError("invalid service tier");
  if (body.approvalPolicy != null && !["untrusted", "on-request", "never"].includes(body.approvalPolicy)) throw requestError("invalid approval policy");
  return { model: body.model || null, effort: body.effort || null, serviceTier: body.serviceTier || null, approvalPolicy: body.approvalPolicy || null };
}
function afterSeq(req, url, thread) {
  // Event ids are "<runtimeId>:<seq>"; a different runtime replays from the start.
  const [runtimeId, seq] = String(req.headers["last-event-id"] || url.searchParams.get("after") || "").split(":");
  const value = Number(seq);
  return runtimeId === thread.runtimeId && Number.isSafeInteger(value) && value > 0 ? value : 0;
}
const STATUS = { invalid_request: 400, invalid_session: 400, invalid_cwd: 400, forbidden_cwd: 403, not_found: 404, session_archived: 409, session_busy: 409, terminal_owns_session: 409, terminal_conflict: 409, writer_conflict: 409, approval_expired: 409, no_active_turn: 409, catalog_unavailable: 503, cli_missing: 503, runtime_unavailable: 503 };
// Codex's own error text is useful to show; anything else stays in the log.
const SHOWN_SERVER_ERRORS = new Set(["rpc_error", "runtime_timeout", "runtime_unavailable"]);
// Codex errors can name rollout files; session paths stay on the server.
function withoutPaths(message) { return String(message).replace(/(^|[\s"'(=:])(?:~|\/)[^\s"'`(),;:]*\/[^\s"'`(),;:]+/g, "$1<path>"); }
function sendError(res, cause) {
  const code = cause?.code;
  const status = STATUS[code] || 500;
  if (status >= 500) console.error("[pi-web] Codex chat request failed:", cause);
  const message = status < 500 ? cause.message : SHOWN_SERVER_ERRORS.has(code) ? withoutPaths(cause.message) : status === 503 ? "Codex app-server is unavailable. Try again shortly." : "Codex chat request failed";
  return send(res, status, { error: message, code, ...(cause?.terminals ? { terminals: cause.terminals } : {}) });
}
async function handle(req, res, url) {
  try {
    if (url.pathname === "/api/codex/models") {
      if (req.method !== "GET") return send(res, 405, { error: "method not allowed" });
      const cwd = terminals.authorizedCwd(url.searchParams.get("cwd"));
      return send(res, 200, { result: await appServer.listModels(cwd) });
    }
    if (url.pathname === "/api/codex/chat") {
      // A new chat: Codex starts a thread and its first turn in one request.
      if (req.method !== "POST") return send(res, 405, { error: "method not allowed" });
      const body = await read(req);
      const cwd = terminals.authorizedCwd(body.cwd);
      const { text, images, clientMessageId } = messageInput(body);
      const options = turnOptions(body);
      const thread = await appServer.create({ cwd, model: options.model, serviceTier: options.serviceTier, approvalPolicy: options.approvalPolicy || "untrusted" });
      let turn;
      // Without a first turn nobody can find this thread again; a retry starts a new one.
      try { turn = await appServer.prompt(thread, text, options.model, options.approvalPolicy, images, clientMessageId, options.effort, options.serviceTier); } catch (error) { appServer.stop(thread.threadId); throw error; }
      global.__tianforgeBotAgents?.userAction(thread.threadId, cwd, "prompt");
      return send(res, 201, { threadId: thread.threadId, turn });
    }
    const [, , , , id, action] = url.pathname.split("/");
    if (!id) return send(res, 404, { error: "not found" });
    // A position check reads only an existing in-memory runtime. Catalog
    // lookups can launch a separate Codex process.
    if (action === "sync") {
      if (req.method !== "GET") return send(res, 405, { error: "method not allowed" });
      if (url.searchParams.get("inbox") === "1") {
        const state = appServer.inbox(id, terminals.authorizedCwd);
        return send(res, 200, { runtimeId: state.runtimeId, requests: [...state.incoming.values()].map(({ id, method, params }) => ({ id: String(id), method, params })) });
      }
      return send(res, 200, appServer.position(id, url.searchParams.get("after"), terminals.authorizedCwd));
    }
    const session = await sessionFor(id);
    if (req.method === "GET") {
      if (action && action !== "events") return send(res, 405, { error: "method not allowed" });
      const thread = runtime(session, url);
      if (!action) return send(res, 200, { thread: withoutPath(await appServer.readThread(thread)), history: session.created ? [] : (await catalog.getSessionPreview(id)).recentMessages, events: appServer.snapshot(thread), runtime: { runtimeId: thread.runtimeId, lastEventSeq: (thread.nextEventSeq || 1) - 1 } });
      // A runtime that cannot resume (e.g. writer_conflict) answers with a JSON
      // error; an opened stream would end and the browser would retry forever.
      await thread.ready;
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      streamEvents(req, res, (listener) => appServer.subscribe(thread, listener, afterSeq(req, url, thread)), {
        runtimeId: thread.runtimeId,
        connected: { method: "codex/connected", params: { syncPosition: true, threadId: id, runtimeId: thread.runtimeId } },
        reset: { method: "codex/reset" },
        isClosed: (event) => event.method === "codex/closed",
      });
      return;
    }
    if (req.method !== "POST") return send(res, 405, { error: "method not allowed" });
    const body = await read(req);
    if (action === "claim") { await claim(session, body.terminals === "stop" ? "stop" : "ignore"); return send(res, 204, {}); }
    if (action === "fork") {
      if (body.lastTurnId !== undefined && (typeof body.lastTurnId !== "string" || !body.lastTurnId)) return send(res, 400, { error: "invalid turn id", code: "invalid_request" });
      // Forking reads the rollout only; it needs no runtime and takes nothing from a terminal.
      return send(res, 200, { result: withoutPath(await appServer.fork({ threadId: session.id, cwd: session.cwd }, body.lastTurnId ?? null)) });
    }
    if (action === "command") {
      if (!["compact", "review", "models"].includes(body.name)) return send(res, 400, { error: "unsupported command", code: "invalid_request" });
      if (body.name !== "models") await claim(session, body.terminals);
      return send(res, 200, { result: await appServer.command(runtime(session, url), body.name) });
    }
    if (action === "stop-turn") {
      const current = appServer.inbox(id, terminals.authorizedCwd);
      global.__tianforgeBotAgents?.userAction(id, session.cwd, "abort");
      return send(res, 200, { result: await appServer.interrupt(current, null, body.stopToken ?? null) });
    }
    if (action === "interrupt") {
      await claim(session, "ignore");
      global.__tianforgeBotAgents?.userAction(id, session.cwd, "abort");
      return send(res, 200, { result: await appServer.interrupt(runtime(session, url), body.recoverStaleApproval === true ? await catalog.latestTurnId(id) : null) });
    }
    if (action === "approve") {
      // The answer's shape depends on the request type; codex-requests validates it.
      if (typeof body.requestId !== "string") return send(res, 400, { error: "invalid approval", code: "invalid_request" });
      if (body.runtimeId !== undefined) {
        appServer.respond(appServer.inbox(id, terminals.authorizedCwd, body.runtimeId), body.requestId, body);
        return send(res, 204, {});
      }
      await claim(session, "ignore");
      appServer.respond(runtime(session, url), body.requestId, body);
      return send(res, 204, {});
    }
    if (!action || action === "steer") {
      const { text, images, clientMessageId } = messageInput(body);
      if (action === "steer") {
        // Only a turn this chat is running can take more input; never start a runtime for it.
        if (!appServer.isClaimed(id)) throw requestError("No active turn to add this message to", "no_active_turn");
        await claim(session, "ignore");
        // The runtime may have closed while claiming; do not start a new one for it.
        if (!appServer.isClaimed(id)) throw requestError("No active turn to add this message to", "no_active_turn");
        const turn = await appServer.steer(runtime(session, url), text, images, clientMessageId);
        global.__tianforgeBotAgents?.userAction(id, session.cwd, "prompt");
        return send(res, 202, { turn });
      }
      const options = turnOptions(body);
      await claim(session, body.terminals);
      const settle = body.resumeToken === undefined ? null : global.__piReserveInterrupted?.("codex", id, body.resumeToken);
      if (body.resumeToken !== undefined && !settle) {
        return send(res, 409, { error: "This interrupted turn is no longer available." });
      }
      let result;
      try { result = await appServer.prompt(runtime(session, url), text, options.model, options.approvalPolicy, images, clientMessageId, options.effort, options.serviceTier); }
      catch (error) { settle?.(false); throw error; }
      settle?.(true);
      global.__tianforgeBotAgents?.userAction(id, session.cwd, "prompt");
      return send(res, 202, { turn: result });
    }
    return send(res, 405, { error: "method not allowed" });
  } catch (error) {
    return sendError(res, error);
  }
}

async function sendQueued(id, cwd, body, allowStart = false) {
  const session = await sessionFor(id);
  const active = appServer.runtimeForSession(id);
  if (session.cwd !== cwd || (active ? active.state !== "idle" : !allowStart) ||
      terminalManager.runtimeForSession(id) || terminalManager.unknownCodexTerminals(cwd).length) {
    throw requestError("Conversation changed");
  }
  const { text, images, clientMessageId } = messageInput(body);
  const options = turnOptions(body);
  const thread = runtime(session, new URL("http://localhost/"));
  if (!images.length && (text === "/compact" || text === "/review")) return appServer.command(thread, text.slice(1));
  const turn = await appServer.prompt(thread, text, options.model, options.approvalPolicy, images, clientMessageId, options.effort, options.serviceTier);
  global.__tianforgeBotAgents?.userAction(id, cwd, "prompt");
  return turn;
}
module.exports = { isPath, handle, sendQueued };
