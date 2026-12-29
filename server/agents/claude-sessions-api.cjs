/* eslint-disable @typescript-eslint/no-require-imports */
"use strict"; // Optional Claude Code session API.

const { withBot } = require("../bot-session-index.cjs");
const catalog = require("./claude-sessions.cjs");
const terminalApi = require("./terminal-api.cjs");
const terminalManager = require("./terminal-manager.cjs");
const claudeChat = require("./claude-chat-runtime.cjs");
const externalClaude = require("./claude-external.cjs");
const projectRoot = require("./project-root.cjs");
const { readBody } = require("../http-body.cjs");

// Session file paths stay on the server. The runtime is the terminal resuming
// the session or the Claude Chat process writing it.
function runtimeFor(id) { return terminalManager.runtimeForSession(id) ?? claudeChat.runtimeForSession(id); }
function withRuntime(session) {
  const result = { ...session, runtime: runtimeFor(session.id) };
  delete result.path;
  delete result.modifiedAt;
  return withBot(result);
}

const STATUS = { invalid_session: 400, invalid_cwd: 400, invalid_body: 400, invalid_name: 400, forbidden_cwd: 403, not_found: 404, session_busy: 409 };
function json(res, status, body) { res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(body)); }
async function readJson(req) {
  let text;
  try { text = await readBody(req, 16 * 1024); } catch (cause) { throw Object.assign(cause, { code: "invalid_body" }); }
  try { return text ? JSON.parse(text) : {}; } catch { throw Object.assign(new Error("invalid request body"), { code: "invalid_body" }); }
}
function requireCwd(cwd) {
  if (typeof cwd !== "string" || !cwd) throw Object.assign(new Error("cwd is required"), { code: "invalid_cwd" });
  return terminalApi.authorizedCwd(cwd);
}
// Deleting a file a Claude process still writes would leave it recreating a
// broken session. A `resume` terminal writes its source session. Any Claude
// terminal can also write sessions pi-web does not know: a `new` or `fork`
// terminal's own, or one reached with /clear or /resume inside it. So any
// session in its folder that changed after it started counts as possibly in use.
function assertNotBusy(session, cwd) {
  if (terminalManager.runtimeForSession(session.id)) {
    throw Object.assign(new Error("This Claude session is open in a terminal. Stop the terminal first."), { code: "session_busy" });
  }
  if (claudeChat.runtimeForSession(session.id) || claudeChat.isBusySession(session.id)) {
    throw Object.assign(new Error("This Claude session is open in Claude Chat. Close the chat first."), { code: "session_busy" });
  }
  const writer = terminalManager.listTerminals(cwd).find((terminal) => terminal.provider === "claude" && terminal.state === "running" && terminal.createdAt <= session.modifiedAt);
  if (writer) throw Object.assign(new Error("A running Claude terminal in this workspace may be writing this session. Stop it first."), { code: "session_busy" });
}

const ACTION = /^\/api\/claude\/sessions\/[^/]+\/(delete|rename|archive|unarchive)$/;
function isPath(pathname) { return pathname === "/api/claude/sessions" || ACTION.test(pathname); }
async function handle(req, res, url) {
  try {
    if (url.pathname === "/api/claude/sessions") {
      if (req.method !== "GET") return json(res, 405, { error: "method not allowed" });
      // `all=true`: the newest sessions of every folder with their project root, for the activity center.
      if (url.searchParams.get("all") === "true") {
        const { sessions } = catalog.listRecentSessions({ limit: url.searchParams.get("limit") || 20 });
        const roots = new Map(await Promise.all([...new Set(sessions.map((session) => session.cwd))]
          .map(async (cwd) => [cwd, await projectRoot.resolveProjectRoot(cwd)])));
        return json(res, 200, { sessions: sessions.map((session) => ({ ...withRuntime(session), projectRoot: roots.get(session.cwd) })), nextCursor: null });
      }
      const { sessions, nextCursor } = catalog.listSessions({
        cwd: requireCwd(url.searchParams.get("cwd")),
        query: url.searchParams.get("q") || "",
        archived: url.searchParams.get("archived") === "true",
        cursor: url.searchParams.get("cursor") || undefined,
        limit: url.searchParams.get("limit") || 50,
      });
      return json(res, 200, { sessions: sessions.map(withRuntime), nextCursor });
    }
    if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
    const [id, action] = url.pathname.split("/").slice(4);
    const body = await readJson(req);
    const cwd = requireCwd(body.cwd);
    if (action === "rename") return json(res, 200, { session: withRuntime(catalog.rename(id, cwd, body.name)) });
    if (action === "archive" || action === "unarchive") return json(res, 200, { session: withRuntime(catalog.setArchived(id, cwd, action === "archive")) });
    // Recheck local writers after the asynchronous external-process probe.
    // Rename/archive above skip this check:
    // they only touch the sidecar overlay, never Claude's own session file,
    // so they're safe even while a terminal or Claude Chat is writing it.
    const session = catalog.requireSession(id, cwd);
    assertNotBusy(session, cwd);
    if ((await externalClaude.processesForSession(id)).length) {
      throw Object.assign(new Error("This session is open in Claude on this computer. Close it before deleting the session."), { code: "session_busy" });
    }
    assertNotBusy(catalog.requireSession(id, cwd), cwd);
    const removed = catalog.remove(id, cwd);
    require("../notifications.cjs").removeTarget("claude", id, cwd);
    return json(res, 200, { session: withRuntime(removed) });
  } catch (cause) {
    const code = cause?.code;
    const status = STATUS[code] || 500;
    if (status >= 500) console.error("[pi-web] Claude session request failed:", cause);
    return json(res, status, { error: status === 500 ? "Claude session request failed" : cause?.message, code });
  }
}
module.exports = { isPath, handle };
