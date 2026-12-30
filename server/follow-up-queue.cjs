/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID, createHash } = require("node:crypto");
const { readBody } = require("./http-body.cjs");
const { writeJson } = require("./auth-http.cjs");

const limit = 12 * 1024 * 1024;
const invalid = message => { throw Object.assign(Error(message), { status: 400 }); };
function identity({ kind, id, cwd }) {
  if (!["pi", "codex", "claude"].includes(kind) || typeof id !== "string" || !/^[\w.-]{1,160}$/.test(id) ||
      typeof cwd !== "string" || !path.isAbsolute(cwd) || cwd.length > 4096 || cwd.includes("\0")) invalid("Invalid conversation");
  return { kind, id, cwd };
}
function message(body) {
  const { text, images = [], options = {} } = body;
  if (typeof text !== "string" || text.length > 200000 || !Array.isArray(images) || images.length > 10 ||
      (!text.trim() && !images.length) || !options || typeof options !== "object") invalid("Invalid message");
  const files = images.map(image => {
    if (typeof image?.data !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data) ||
        !/^image\/(png|jpeg|webp|gif)$/.test(image.mimeType)) invalid("Invalid image");
    return { mimeType: image.mimeType, data: image.data };
  });
  const settings = {};
  for (const key of ["model","permissionMode","approvalPolicy","effort","serviceTier"]) {
    if (options[key] == null || options[key] === "") continue;
    if (typeof options[key] !== "string" || options[key].length > 256) invalid("Invalid settings");
    settings[key] = options[key];
  }
  return { id: randomUUID(), text, images: files, options: settings };
}

// One writer per node. Persist the in-flight marker before dispatch. After a
// process restart no pending message, including an uncertain head, auto-runs.
function createQueue({ dir, send, state, now = Date.now }) {
  const queues = new Map();
  const boot = randomUUID();
  let stopped = false;
  function save(q, next) {
    const data = { ...next, revision: randomUUID(), boot };
    const json = JSON.stringify(data);
    if (Buffer.byteLength(json) > limit) invalid("Queue too large. Remove a message or attachment.");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!data.items.length) {
      fs.rmSync(q.file, { force: true });
    } else {
      const temp = q.file + "." + randomUUID();
      fs.writeFileSync(temp, json, { mode: 0o600, flag: "wx" });
      fs.renameSync(temp, q.file);
    }
    q.data = data;
    q.undo = null;
  }
  function get(target) {
    const key = createHash("sha256").update(JSON.stringify(target)).digest("hex");
    let q = queues.get(key);
    if (!q) {
      const file = path.join(dir, key + ".json");
      let data = { items: [], revision: "empty" };
      try { data = JSON.parse(fs.readFileSync(file, "utf8")); }
      catch (e) { if (e.code !== "ENOENT") throw e; }
      if (!Array.isArray(data.items) || !data.items.every(m => m?.id && typeof m.text === "string" && Array.isArray(m.images))) throw Error("Invalid queue");
      q = { file, data, target };
      if (data.items.length && data.boot !== boot) {
        save(q, { ...data, paused: true, failed: data.failed || !!data.sending, sending: false });
      }
      queues.set(key, q);
    }
    q.used = now();
    return q;
  }
  function view(q) {
    const { revision, items, paused, failed, sending } = q.data;
    return { revision, paused, failed, sending, undo: !!q.undo && q.undo.until > now(),
      items: items.map(m => ({ id: m.id, text: m.text, images: m.images.length })) };
  }
  function apply(body) {
    if (require("./bot-session-index.cjs").hidden(body.id)) invalid("Open this session from Bot Tasks");
    const q = get(identity(body));
    const current = q.data;
    if (body.action === "list") return body.revision === current.revision ? null : view(q);
    if (body.revision !== current.revision) return { conflict: true, ...view(q) };
    const items = current.items.slice();
    const index = items.findIndex(m => m.id === body.item);
    const first = current.sending ? 1 : 0;
    switch (body.action) {
      case "append":
        if (items.length >= 50) invalid("Queue is full");
        const next = message(body);
        if (body.kind === "pi" && next.images.length) invalid("Pi follow-ups support text only");
        items.push(next);
        break;
      case "pause": case "resume":
        if (!items.length) invalid("Queue is empty");
        save(q, { ...current, paused: body.action === "pause", failed: false });
        q.resumeHead = body.action === "resume" && !current.sending ? items[0].id : null;
        return view(q);
      case "undo":
        if (!q.undo || q.undo.until <= now()) invalid("Undo expired");
        save(q, q.undo.previous);
        return view(q);
      case "clear": items.splice(first); break;
      case "edit": case "move": case "remove":
        if (index < first) invalid("This message is no longer editable");
        if (body.action === "edit") {
          if (typeof body.text !== "string" || body.text.length > 200000 || (!body.text.trim() && !items[index].images.length)) invalid("Invalid message");
          items[index] = { ...items[index], text: body.text };
        } else if (body.action === "move") {
          if (!Number.isInteger(body.to) || body.to < first || body.to >= items.length) invalid("Invalid position");
          items.splice(body.to, 0, ...items.splice(index, 1));
        } else items.splice(index, 1);
        break;
      default: invalid("Unknown queue action");
    }
    save(q, items.length ? { ...current, items } : { items });
    if (body.action !== "append") q.undo = { previous: current, until: now() + 8000 };
    return view(q);
  }
  async function drain(q) {
    const current = q.data;
    if (current.paused || current.failed || current.sending || !current.items.length || stopped) return;
    const status = state(q.target);
    if (status === "busy") return;
    const allowStart = status === "missing" && q.resumeHead === current.items[0].id;
    q.resumeHead = null;
    if (status !== "idle" && !allowStart) return save(q, { ...current, paused: true });
    save(q, { ...current, sending: true });
    let accepted = false;
    try { await send(q.target, current.items[0], allowStart); accepted = true; }
    catch { /* Keep uncertain sends for manual review, never automatically retry. */ }
    const latest = q.data;
    const items = accepted ? latest.items.slice(1) : latest.items;
    save(q, items.length ? { ...latest, items, sending: false, failed: !accepted } : { items });
  }
  async function tick() {
    const batch = [];
    for (const [key, q] of queues) {
      if (q.undo && q.undo.until <= now()) q.undo = null;
      if (now() - q.used > 60000 && !q.data.sending && (!q.data.items.length || q.data.paused || q.data.failed)) {
        queues.delete(key); continue;
      }
      batch.push(drain(q));
    }
    await Promise.all(batch);
  }
  async function handle(req, res) {
    if (req.method !== "POST") return writeJson(res, 405, {});
    if (!req.headers["content-type"]?.startsWith("application/json")) return writeJson(res, 415, {});
    let body;
    try { body = JSON.parse(await readBody(req, limit)); }
    catch { return writeJson(res, 400, { error: "Invalid queue request or attachment too large" }); }
    try {
      const result = apply(body || {});
      return writeJson(res, result?.conflict ? 409 : 200, result || { unchanged: true });
    } catch (error) {
      return writeJson(res, error.status || 500, { error: error.status ? error.message : "Queue storage unavailable" });
    }
  }
  function forget(target) {
    const valid = identity(target);
    const key = createHash("sha256").update(JSON.stringify(valid)).digest("hex");
    const q = queues.get(key);
    if (q) {
      q.undo = null;
      q.resumeHead = null;
      q.data = {items:[],revision:randomUUID()};
    }
    fs.rmSync(path.join(dir, key + ".json"), { force:true });
  }
  return { forget, handle, apply, tick, stop() { stopped = true; },
    pending: () => [...queues.values()].filter(q => q.data.items.length && !q.data.paused && !q.data.failed).length };
}

function runtimeState({ kind, id, cwd }) {
  if (kind === "pi") {
    const s = global.__piSessions?.get(id);
    if (!s?.isAlive() || s.inner.sessionManager.getCwd() !== cwd) return "missing";
    return s.isRunning() || s.activeCommands || s.inner.pendingMessageCount || s.getPendingUiRequests().length ? "busy" : "idle";
  }
  const api = kind === "claude" ? require("./agents/claude-chat-runtime.cjs") : require("./agents/codex-app-server.cjs");
  const runtime = api.runtimeForSession(id);
  return !runtime ? "missing" : runtime.state === "idle" ? "idle" : "busy";
}
async function dispatch(target, item, allowStart) {
  const { kind, id, cwd } = target;
  if (require("./bot-session-index.cjs").hidden(id)) invalid("Session is private");
  if (kind === "pi") {
    const session = global.__piSessions.get(id);
    await new Promise((resolve, reject) => {
      session.send({ type: "prompt", message: item.text, queueAccepted: resolve, queueRejected: reject }).catch(reject);
    });
    return;
  }
  const api = kind === "claude" ? require("./agents/claude-chat-api.cjs") : require("./agents/codex-app-api.cjs");
  await api.sendQueued(id, cwd, { ...item.options, text: item.text, uuid: item.id, clientMessageId: item.id,
    images: item.images.map(image => "data:" + image.mimeType + ";base64," + image.data) }, allowStart);
}
module.exports = { createQueue, runtimeState, dispatch };
