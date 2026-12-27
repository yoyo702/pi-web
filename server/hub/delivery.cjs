/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const fs = require("node:fs");
const { createHash, randomUUID } = require("node:crypto");

const day = 86400000;
const delays = [5000, 30000, 120000, 600000];
const device = endpoint => createHash("sha256").update(endpoint).digest("hex");
const pending = row => row.due != null;
function retryDelay(header, now) {
  if (!header) return 0;
  return /^\d+$/.test(header) ? Number(header) * 1000 : Math.max(0, (Date.parse(header) || 0) - now);
}
// A pending reply survives being read. Other approvals must still be active
// when the node supplies a live runtime catalog. Pi has no such catalog.
function approvalPending(note, groups) {
  if (note.replyPending) return true;
  if (note.read || note.event !== "approval") return false;
  if (note.kind === "terminal") {
    const terminals = groups.terminals?.terminals;
    return !Array.isArray(terminals) || terminals.some(t => t.id === note.targetId && t.activity === "approval");
  }
  const runtimes = groups[note.kind + "_runtimes"]?.runtimes;
  return !Array.isArray(runtimes) || runtimes.some(r =>
    (r.threadId || r.sessionId) === note.targetId && r.state === "approval");
}
function unresolved(row, notes, groups) {
  const note = notes.find(n => n.id === row.noteId);
  if (!note) return false;
  if (row.reply) return !!note.replyPending;
  if (note.read) return false;
  if (note.event === "failed") return true;
  return approvalPending(note, groups);
}

// Only a digest identifies the subscription. Cursor and outbox are committed together.
function createDelivery({ file, push, now = Date.now, paired = () => true }) {
  let store = { cursors: {}, rows: [] };
  try {
    store = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(store.rows) || !store.cursors) throw Error("Invalid notification history");
  } catch (e) { if (e.code !== "ENOENT") throw e; }
  store.notices ??= [];
  if (!Array.isArray(store.notices)) throw Error("Invalid Hub notices");
  const active = new Set(), clients = new Map(), sampled = new Map();
  let closed = false;
  // Only live samples can sound. Keep them separate from visual cards, which
  // may be merged or already marked read by the focused conversation.
  let cues = [];
  function remember(items) {
    cues = cues.concat(items.map(item => ({ ...item, at: now() }))).filter(c => now() - c.at < 12000).slice(-100);
  }
  function tones(endpoint, target) {
    if (!target || typeof target !== "string") return [];
    const sub = endpoint && push.subscriptions().find(s => s.endpoint === endpoint);
    const hash = sub && device(endpoint);
    return cues.filter(c => {
      if (now() - c.at >= 12000 || c.context.target !== target || !paired(c.target.machineId)) return false;
      if (!sub) return true;
      // A later focus change cannot turn an already delivered push into a second tone.
      return push.suppression(sub, c.entry, c.context) === "focused" &&
        store.rows.some(r => r.device === hash && r.entry.id === c.entry.id && r.reason === "focused");
    }).map(c => ({ id: c.entry.id, event: c.entry.event, ...(c.context.project && {project:c.context.project}) }));
  }
  function commit(rows, cursors = store.cursors, notices = store.notices) {
    const keep = rows.filter(r => pending(r) || (r.remind && now() - r.at < day));
    if (keep.length > 5000) throw Error("Hub push queue full");
    const recent = new Set(rows.filter(r => !pending(r) && !r.remind && now() - r.at < 7 * day).slice(-1000));
    const retained = new Set(keep);
    const next = { cursors, notices: notices.filter(n => n.due || now() - n.at < day), rows: rows.filter(r => retained.has(r) || recent.has(r)) };
    const temp = file + "." + process.pid + ".tmp";
    fs.writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
    fs.renameSync(temp, file);
    store = next;
  }
  function change(row, patch) {
    commit(store.rows.map(r => r.id === row.id ? { ...r, ...patch } : r));
  }
  function make(item, sub, reminder = 0) {
    const { entry, context } = item;
    const reason = entry.event === "test" ? null : push.suppression(sub, entry, context);
    const remind = !item.manual && !reminder && sub.preferences?.reminders && item.noteId && ["approval", "failed"].includes(entry.event) && !reason;
    const agent = sub.userAgent || "";
    const label = /iPhone|iPad|Android|Windows|Macintosh|Linux/.exec(agent)?.[0] || "Browser";
    return { ...item, id: randomUUID(), device: device(sub.endpoint), label, at: now(), reminder,
      remind: remind ? 1 : 0, retries: 0, reason, channel: null, due: reason ? null : now(), state: reason ? "skipped" : "queued" };
  }
  function enqueue(items) {
    return items.flatMap(item => push.subscriptions().map(sub => make(item, sub)));
  }
  function mergeNotices(current, items) {
    if (!items.length) return current;
    const future = current.filter(n => n.due);
    const noticeKey = n => JSON.stringify([n.entry.targetId, n.entry.kind, !!n.manual]);
    const recent = new Map(current.filter(n => !n.due).map(n => [noticeKey(n), n]));
    for (const item of items) {
      const key = noticeKey(item);
      recent.delete(key);
      recent.set(key, { ...item, at: now() });
    }
    return [...future, ...Array.from(recent.values()).slice(-100)];
  }
  function notices(body) {
    const ids = Array.isArray(body.ids) ? new Set(body.ids.slice(0, 100)) : new Set();
    const remaining = store.notices.filter(n => !ids.has(n.entry.id));
    const acknowledged = () => store.rows.map(r => ids.has(r.entry.id) ? {
      ...r, remind: 0, ...(pending(r) && { due: null, state: "skipped", reason: "resolved" }),
    } : r);
    if (body.action === "dismiss" && ids.size) {
      commit(acknowledged(), store.cursors, remaining);
      cues = cues.filter(c => !ids.has(c.entry.id));
    } else if (body.action === "schedule") {
      const source = store.notices.find(n => ids.has(n.entry.id));
      const target = source?.target || body.target;
      if (!Number.isSafeInteger(body.due) || body.due <= now() || body.due > now() + 366 * day ||
          !target || !paired(target.machineId) || !["pi","codex","claude","terminal"].includes(target.kind) ||
          ![target.id, target.cwd, target.title, target.machineId].every(v => typeof v === "string" && v && v.length <= 4096)) return null;
      const { machineId, kind, id, cwd, title } = target;
      const root = typeof target.projectRoot === "string" && target.projectRoot || cwd;
      const key = JSON.stringify([machineId, kind, id]);
      const keep = remaining.filter(n => !n.due || n.context.target !== key);
      if (keep.filter(n => n.due).length >= 100) return null;
      const scheduled = { due: body.due, at: now(), manual: true,
        ...(source?.entry.event === "approval" && { noteId: source.noteId, reply: source.reply }),
        target: { machineId, kind, id, cwd, title: title.slice(0,200), projectRoot: root, updatedAt: now() },
        entry: { id: randomUUID(), event: "approval", hub: true, title: source?.entry.title || String(body.machine || "Hub").slice(0,80),
          kind, targetId: machineId + ":" + id, detail: "Session reminder" },
        context: { target: key, preview: title.slice(0,100), project: createHash("sha256").update(JSON.stringify([machineId, root])).digest("hex") } };
      commit(acknowledged(), store.cursors, [...keep, scheduled]);
      cues = cues.filter(c => !ids.has(c.entry.id));
    } else if (body.action !== "list") return null;
    const sub = typeof body.endpoint === "string" && push.subscriptions().find(s => s.endpoint === body.endpoint);
    return store.notices.filter(n => paired(n.target.machineId) && (n.due || (now() - n.at < day &&
      (!sub || !push.suppression(sub, n.entry, n.context))))).map(n => ({
      id: n.entry.id, machine: n.entry.title, target: n.context.target, title: n.target.title, detail: n.entry.detail,
      ...(!n.manual && n.entry.event === "approval" &&
        ((n.target.kind === "pi" && n.reply && n.canReply && n.noteId) || ["codex","claude"].includes(n.target.kind)) &&
        { request: { ...n.target, ...(n.reply && n.target.kind === "pi" && { replyId:n.noteId }) } }),
      event: n.entry.event, due: n.due, at: n.at, project: n.project, manual: n.manual,
    }));
  }
  function sample(machine, notes, groups, items) {
    sampled.set(machine, now());
    const removals = groups.notifications?.removed;
    const removed = new Set(Array.isArray(removals) ? removals
      .filter(r => typeof r?.id === "string" && ["pi","codex","claude"].includes(r.kind))
      .map(r => JSON.stringify([r.kind, r.id])) : []);
    const keep = row => row.target?.machineId !== machine || !removed.has(JSON.stringify([row.target.kind, row.target.id]));
    if (removed.size) {
      const retained = store.rows.filter(keep);
      const notices = store.notices.filter(keep);
      if (retained.length !== store.rows.length || notices.length !== store.notices.length) {
        commit(retained, store.cursors, notices);
      }
      cues = cues.filter(keep);
      items = items.filter(keep);
    }
    const ids = notes.map(n => n.id);
    const fresh = enqueue(items);
    let dirty = fresh.length || JSON.stringify(ids) !== JSON.stringify(store.cursors[machine]);
    const rows = store.rows.map(r => {
      if (r.target?.machineId !== machine) return r;
      if (pending(r) && (!r.manual || r.noteId) && r.entry.event === "approval" && !unresolved(r, notes, groups)) {
        dirty = true;
        return { ...r, remind: 0, due: null, state: "skipped", reason: "resolved" };
      }
      if (!(r.remind || (r.reminder && pending(r)))) return r;
      const sub = push.subscriptions().find(s => device(s.endpoint) === r.device);
      const age = now() - r.at;
      if (!sub?.preferences?.reminders || age > day || !unresolved(r, notes, groups)) {
        dirty = true;
        return { ...r, remind: 0, ...(r.reminder && { due: null, state: "skipped", reason: "resolved" }) };
      }
      if (!r.remind || pending(r) || age < (r.remind === 1 ? 300000 : 900000)) return r;
      dirty = true;
      const step = age >= 900000 ? 2 : 1;
      const { entry, context, target, noteId, reply, project } = r;
      fresh.push(make({ entry, context, target, noteId, reply, project }, sub, step));
      return { ...r, remind: step === 1 ? 2 : 0 };
    });
    const current = store.notices.filter(n => {
      if (n.target.machineId !== machine || !n.noteId) return true;
      const note = notes.find(item => item.id === n.noteId);
      return note && (n.entry.event === "approval" ? unresolved(n, notes, groups) : !note.read);
    });
    const visible = items.filter(item => item.reply || !notes.find(n => n.id === item.noteId)?.read);
    if (dirty || visible.length || current.length !== store.notices.length)
      commit(rows.concat(fresh), { ...store.cursors, [machine]: ids }, mergeNotices(current, visible));
    remember(items);
  }
  function receipt(endpoint, id, state, channel) {
    const row = store.rows.find(r => r.id === id && r.device === device(endpoint));
    if (!row || !["shown", "clicked", "failed", "denied"].includes(state)) return false;
    if (!row.channel) return false;
    if (row.state === "clicked" || (row.state === "shown" && state !== "clicked")) return true;
    if (state === "failed" || state === "denied") {
      if (row.state === "skipped" || row.state === "failed" || (channel && row.channel !== channel)) return true;
      const fallback = state === "failed" && row.channel === "Live";
      if (fallback && row.state === "retry") return true;
      const reason = state === "denied" ? "permission" : "display";
      change(row, { due: fallback ? now() : null, state: fallback ? "retry" : "failed", reason,
        remind: fallback ? row.remind : 0, failures: [...(row.failures || []), { at: now(), reason }] });
      return true;
    }
    change(row, { due: null, state, reason: null, [state + "At"]: now() });
    return true;
  }
  function live(endpoint, res) {
    const key = device(endpoint);
    const listeners = clients.get(key) || new Set();
    clients.set(key, listeners);
    const timeout = setTimeout(() => res.end(), 25000);
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    listeners.add(res);
    res.once("close", () => {
      clearTimeout(timeout);
      listeners.delete(res);
      if (!listeners.size) clients.delete(key);
    });
  }
  async function dispatch(row) {
    const sub = push.subscriptions().find(s => device(s.endpoint) === row.device);
    const test = row.entry.event === "test";
    const entry = { ...row.entry, deliveryId: row.id };
    const reason = !sub ? "unsubscribed" : test ? null :
      !paired(row.target.machineId) ? "removed" : now() - row.at >= day ? "expired" :
      row.reminder && !sub.preferences?.reminders ? "disabled" : push.suppression(sub, entry, row.context);
    if (reason) {
      change(row, { due: null, state: "skipped", reason, remind: 0 });
      return 410;
    }
    const client = !test && !row.channel && [...(clients.get(row.device) || [])].find(c => !c.writableEnded && !c.destroyed);
    if (client) {
      change(row, { channel: "Live", state: "waiting", due: now() + 4000 });
      client.end(JSON.stringify(push.payloadFor(sub, entry, row.context)));
      return;
    }
    change(row, { channel: "Web Push", fallback: row.channel === "Live" || row.fallback, state: "sending" });
    let result;
    try { result = await push.deliver(sub, entry, row.context); }
    catch { result = { status: 0 }; }
    const current = store.rows.find(r => r.id === row.id);
    const code = result.ok ? 204 : [404, 410].includes(result.status) ? 410 : 502;
    if (closed || !current || !pending(current)) return code;
    const retry = !result.ok && row.retries < delays.length &&
      (!result.status || [408, 429].includes(result.status) || result.status >= 500);
    const failures = result.ok ? row.failures : [...(row.failures || []), { at: now(), reason: result.status || "network" }];
    const due = retry ? now() + Math.max(delays[row.retries], retryDelay(result.retryAfter, now())) : null;
    const again = retry && due < row.at + day;
    change(row, { failures, state: result.ok ? "accepted" : again ? "retry" : "failed",
      due: again ? due : null, retries: row.retries + Number(again), reason: result.ok ? null : result.status || "network",
      ...(!again && !result.ok && { remind: 0 }) });
    return code;
  }
  async function run(row) {
    active.add(row.id);
    try { return await dispatch(row); }
    finally { active.delete(row.id); }
  }
  async function pump() {
    if (closed) return;
    // Restored approvals and reminders wait for a fresh node snapshot.
    const due = store.notices.filter(n => n.due && n.due <= now() &&
      (!n.noteId || !paired(n.target.machineId) || now() - (sampled.get(n.target.machineId) ?? -Infinity) <= 20000));
    if (due.length) {
      const items = due.filter(n => paired(n.target.machineId)).map(n => ({ ...n, due: undefined, at: now() }));
      commit(store.rows.concat(enqueue(items)), store.cursors, mergeNotices(store.notices.filter(n => !due.includes(n)), items));
      remember(items);
    }
    const rows = store.rows.filter(r => pending(r) && r.due <= now() && !active.has(r.id) &&
      ((r.manual && !r.noteId) || (!r.reminder && r.entry.event !== "approval") || now() - (sampled.get(r.target.machineId) ?? -Infinity) <= 20000 || now() - r.at >= day || !paired(r.target.machineId)))
      .slice(0, Math.max(0, 6 - active.size));
    await Promise.all(rows.map(run));
  }
  const timer = setInterval(() => void pump().catch(() => console.warn("Hub push queue update failed")), 1000);
  timer.unref();
  return {
    live, receipt, pump, sample, notices, tones,
    seen: machine => store.cursors[machine],
    enqueue(item) { commit(store.rows.concat(enqueue([item])), store.cursors, mergeNotices(store.notices, [item])); remember([item]); },
    async test(sub, entry) {
      const row = make({ entry, context: {} }, sub);
      commit(store.rows.concat(row));
      return run(row);
    },
    resolve(id) { return store.notices.find(n => !n.due && n.entry.id === id && now() - n.at < day)?.target || store.rows.find(r => r.entry.id === id && now() - r.at < day)?.target; },
    devices(endpoint) {
      return push.subscriptions().map(sub => {
        const hash = device(sub.endpoint);
        const rows = store.rows.filter(row => row.device === hash && row.state !== "skipped");
        const row = rows.at(-1);
        let shown, failed;
        const retries = [];
        for (const record of rows) {
          if (record.shownAt && (!shown || record.shownAt > shown)) shown = record.shownAt;
          for (const failure of record.failures || []) {
            if (!failed || failure.at > failed.at) failed = failure;
          }
          if (record.state === "retry" && record.due != null) retries.push(record.due);
        }
        const label = /iPhone|iPad|Android|Windows|Macintosh|Linux/.exec(sub.userAgent)?.[0] || "Browser";
        return { name: label + " · " + hash.slice(0, 6), current: endpoint === sub.endpoint,
          events: sub.events ?? push.EVENTS, since: sub.createdAt, state: row?.state,
          shown, failed, retryCount: retries.length, reason: row?.reason, at: row?.at, due: retries.length ? Math.min(...retries) : undefined };
      });
    },
    history(endpoint) {
      return store.rows.filter(r => now() - r.at < 7 * day).slice(-100).reverse().map(r => ({
        id: r.id, at: r.at, machine: r.entry.title, task: r.target?.title?.slice(0, 90), project: r.project,
        device: r.label + " · " + r.device.slice(0, 6), current: !!endpoint && r.device === device(endpoint),
        event: r.entry.detail, state: r.state, channel: r.channel, fallback: r.fallback, reason: r.reason,
        failures: r.failures, retries: r.retries, due: r.due, reminder: r.reminder, shownAt: r.shownAt, clickedAt: r.clickedAt,
      }));
    },
    close() {
      closed = true;
      clearInterval(timer);
      for (const set of clients.values()) for (const client of set) client.end();
    },
  };
}
module.exports = { createDelivery, approvalPending };
