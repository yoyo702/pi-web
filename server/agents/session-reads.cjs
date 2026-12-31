/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

// The HTTP lists and Bot queries read the same CLI catalog pages. Callers supply an
// authorized folder (or the user's global catalog); none of these reads resumes a chat.
const { withBot, hidden } = require("../bot-session-index.cjs");
const { isHere } = require("../sessions-here.cjs");

function runtimeForSession(engine, id) {
  const chat = engine === "claude" ? require("./claude-chat-runtime.cjs") : require("./codex-app-server.cjs");
  const live = chat.runtimeForSession(id);
  // A resident idle chat must not hide a terminal that has taken over writing it.
  if (live && live.state !== "idle") return live;
  return require("./terminal-manager.cjs").runtimeForSession(id) ?? live;
}

function publicSession(engine, session) {
  const result = { ...session, runtime: runtimeForSession(engine, session.id) };
  delete result.path;
  delete result.modifiedAt;
  result.here = isHere(engine, session);
  delete result.entrypoint;
  delete result.originator;
  return withBot(result);
}

async function listSessionPage(engine, options) {
  const catalog = engine === "claude" ? require("./claude-sessions.cjs") : require("./codex-sessions.cjs");
  const { sessions, nextCursor } = await catalog.listSessions(options);
  return { sessions: sessions.filter((s) => !hidden(s.id)).map((session) => publicSession(engine, session)), nextCursor };
}

module.exports = { runtimeForSession, publicSession, listSessionPage };
