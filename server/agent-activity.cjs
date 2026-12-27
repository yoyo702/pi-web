/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const bus = require("./workspace-status.cjs");

function activity() {
  const tasks = [];
  let pending = (global.__piWebTaskScheduler?.preparing?.() || 0) + (global.__piStartLocks?.size || 0) + (global.__piStopLocks?.size || 0);
  for (const [key, session] of global.__piSessions ?? []) {
    if (session.isRunning()) tasks.push({ kind: "pi", id: session.sessionId || key, progress: session.taskProgress?.() });
    else if (session.activeCommands || session.inner?.pendingMessageCount || session.getPendingUiRequests?.().length) pending++;
  }
  for (const kind of ["codex", "claude"]) {
    for (const row of bus.snapshot(kind + "_runtimes", { taskDetails: true }).runtimes) {
      if (row.state === "running" || row.state === "approval" || row.agents?.some(a => a.status === "running")) {
        tasks.push({ kind, id: row.threadId || row.sessionId, progress: row.progress, approval: row.state === "approval" });
      }
    }
  }
  const terminals = bus.snapshot("terminals").terminals.filter(t => t.state === "running").length;
  return { tasks, pending, terminals };
}

module.exports = { activity };
