/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const { createHash, randomUUID } = require("node:crypto");

const { approvalPending } = require("./delivery.cjs");
const STALL = 10 * 60_000;
const DAY = 86400_000;
const kinds = new Set(["pi", "codex", "claude", "terminal"]);

// Project and task text is only sent to devices opting into previews.
// The opaque target is resolved only by a signed-in Hub browser.
function createAlerts({ status, ports, push, delivery, forget, now = Date.now }) {
  const machines = new Map(), targets = new Map();
  let stopped = false;
  function emit(machine, event, title, row, batch) {
    const id = randomUUID();
    const target = { machineId: machine.id };
    if (row && kinds.has(row.kind) && typeof row.cwd === "string" && row.cwd &&
        typeof row.targetId === "string" && row.targetId) {
      Object.assign(target, { kind: row.kind, id: row.targetId, cwd: row.cwd,
        projectRoot: row.projectRoot || row.cwd, title: row.title || row.kind, updatedAt: now() });
    }
    targets.set(id, { target, until: now() + DAY });
    if (targets.size > 512) targets.delete(targets.keys().next().value);
    const root = row?.projectRoot || row?.cwd;
    const context = {};
    let project;
    if (typeof root === "string" && root && row.targetId) {
      context.target = JSON.stringify([machine.id, row.kind, row.targetId]);
      context.project = createHash("sha256").update(JSON.stringify([machine.id, root])).digest("hex");
      const label = machine.projects?.find(p => p.projectRoot === root)?.label || root.split(/[\\/]/).filter(Boolean).at(-1);
      const brief = value => typeof value === "string" ? Array.from(value.replace(/\s+/g, " ").trim()).slice(0, 90).join("") : "";
      const summary = [row.elapsedMs != null && Math.round(row.elapsedMs / 1000) + "s",
        Array.isArray(row.editFiles) && row.editFiles.length && row.editFiles.length + " files",
        brief(row.detail)].filter(Boolean).join(" · ");
      project = brief(label);
      context.preview = [title, brief(label), brief(row.title), summary].filter(Boolean).join(" · ");
    }
    const entry = { id, event, hub: true, title: machine.name, detail: title,
      kind: row?.kind || "machine", targetId: machine.id + ":" + (row?.targetId || "status") };
    if (!delivery) return void push.send(entry, context);
    const item = { entry, context, target, project, noteId: row?.id, reply: !!row?.replyPending };
    if (batch) batch.push(item);
    else delivery.enqueue(item);
  }
  function sample(machine, state, data) {
    const sampledAt = Number.isFinite(data.serverNow) ? data.serverNow : now();
    const groups = Object.fromEntries(data.messages.map(m => [m.type, m]));
    const notes = groups.notifications?.notifications;
    if (Array.isArray(notes)) {
      status.setUnread?.(machine.id, notes.filter(note => !note.read).length);
      // Baseline on first connection. Never replay the existing history.
      const ids = new Set(notes.map(n => n.id));
      const batch = [];
      const previous = delivery?.seen(machine.id);
      if (!state.seen && previous) state.seen = new Set(previous);
      if (state.seen) {
        const fresh = notes.filter(n => !state.seen.has(n.id) && kinds.has(n.kind) &&
          (n.event !== "approval" || approvalPending(n, groups)) &&
          ["approval", "failed", "completed"].includes(n.event) && sampledAt - n.createdAt < DAY);
        const priority = n => n.replyPending || n.event === "approval" ? 0 : n.event === "failed" ? 1 : 2;
        for (const n of fresh.reverse().sort((a, b) => priority(a) - priority(b))) {
          const event = n.replyPending ? "approval" : n.event;
          emit(machine, event, n.kind + " · " + ({ approval: "Needs input", completed: "Finished", failed: "Failed" })[event], n, batch);
        }
      }
      if (data.inboxReplies === true) for (const item of batch) if (item.reply) item.canReply = true;
      delivery?.sample(machine.id, notes, groups, batch);
      const removed = groups.notifications.removed;
      if (Array.isArray(removed) && removed.length) {
        const current = new Set();
        for (const entry of removed) {
          if (!["pi","codex","claude"].includes(entry?.kind) || typeof entry.id !== "string" || !entry.id || entry.id.length > 200) continue;
          const key = JSON.stringify([entry.kind, entry.id, entry.at]);
          current.add(key);
          if (state.removed?.has(key)) continue;
          for (const [id, {target}] of targets) {
            if (target.machineId === machine.id && target.kind === entry.kind && target.id === entry.id) targets.delete(id);
          }
          if (!entry.notificationsOnly) forget?.(machine.id, entry.kind, entry.id);
        }
        state.removed = current;
      }
      state.seen = ids;
    }
    const stalled = new Set();
    function check(kind, targetId, progress, row) {
      if (!progress?.updatedAt || !(sampledAt - progress.updatedAt >= STALL)) return;
      const key = JSON.stringify([kind, targetId, progress.startedAt]);
      stalled.add(key);
      if (!state.stalled.has(key)) emit(machine, "stalled", kind + " · No progress for 10 min", { ...row, kind, targetId });
    }
    for (const kind of ["claude", "codex"]) {
      for (const row of groups[kind + "_runtimes"]?.runtimes ?? []) {
        if (row.state === "running") check(kind, row.sessionId || row.threadId, row.progress, row);
      }
    }
    for (const [id, progress] of Object.entries(data.piProgress ?? {})) check("pi", id, progress, progress);
    state.stalled = stalled;
  }
  async function poll(machine) {
    let state = machines.get(machine.id);
    if (!state) {
      state = { stalled: new Set(), up: false, down: false };
      machines.set(machine.id, state);
    }
    if (machine.connection !== "online") {
      if (state.up && !state.down && machine.connection === "offline") {
        emit(machine, "connection", "Machine offline");
        state.down = true;
      }
      return;
    }
    if (state.down) emit(machine, "connection", "Machine back online");
    state.up = true;
    state.down = false;
    if (state.busy) return;
    state.busy = true;
    try {
      const result = await ports.upstream(machine.id).json("GET", "/api/agent/running?tasks=1");
      if (!stopped && machines.get(machine.id) === state && result.status === 200 && Array.isArray(result.body?.messages)) {
        try { sample(machine, state, result.body); } catch { console.warn("Hub notification sample could not be saved. Retrying."); }
      }
    } catch { /* The status stream owns connection errors. Retry on the next sample. */ }
    finally { state.busy = false; }
  }
  async function tick() {
    if (stopped) return;
    for (const [id, item] of targets) if (item.until <= now()) targets.delete(id);
    if (!status.hasViewers?.() && !push.hasSubscribers()) { machines.clear(); return; }
    const list = status.state().machines;
    for (const id of machines.keys()) if (!list.some(m => m.id === id)) machines.delete(id);
    await Promise.all(list.map(poll));
  }
  async function safeTick() {
    try { await tick(); } catch { console.warn("Hub notification poll failed. Retrying on the next sample."); }
  }
  const timer = setInterval(() => void safeTick(), 15000);
  timer.unref();
  return { tick: safeTick, stop() { stopped = true; clearInterval(timer); machines.clear(); targets.clear(); },
    resolve(id) {
      const item = targets.get(id);
      const target = item && item.until > now() ? item.target : delivery?.resolve(id);
      return target && status.state().machines.some(m => m.id === target.machineId) ? target : null;
    } };
}
module.exports = { createAlerts };
