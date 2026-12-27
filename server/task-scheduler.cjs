/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const crypto = require("node:crypto");
const path = require("node:path");
const { execFile } = require("node:child_process");
const store = require("./task-schedules.cjs");
const { nextTime, parts } = require("./task-schedule-time.cjs");
const workspaceStatus = require("./workspace-status.cjs");

const ACTIVE = new Set(["starting", "running"]);
function newRun(job, at, now, status, error) {
  return { id: crypto.randomUUID(), jobId: job.id, scheduledAt: at, createdAt: new Date(now).toISOString(), status, ...(error ? { error } : {}), ...(!ACTIVE.has(status) ? { endedAt: new Date(now).toISOString() } : {}) };
}
async function prepare(job, now) {
  const used = `${job.task.name}\n${job.task.initialPrompt}`;
  let branch = null;
  if (/\{\{\s*branch\s*\}\}/.test(used)) branch = await new Promise((resolve, reject) => execFile("git", ["--no-optional-locks", "symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: job.cwd, timeout: 5000, maxBuffer: 4096, encoding: "utf8" }, (error, output) => error ? reject(new Error("Could not fill {{branch}}: the workspace is not on a Git branch")) : resolve(output.trim())));
  const local = parts(now, job.timing.timeZone);
  const values = { project: path.basename(job.cwd), cwd: job.cwd, branch, file: job.file, date: `${local.year}-${String(local.month).padStart(2, "0")}-${String(local.day).padStart(2, "0")}` };
  const expand = (text) => text.replace(/\{\{\s*(project|cwd|branch|file|date)\s*\}\}/g, (match, name) => { if (!values[name]) throw new Error(`Could not fill {{${name}}}`); return values[name]; });
  return { ...job.task, title: expand(job.task.name), initialPrompt: expand(job.task.initialPrompt) };
}

function createScheduler(deps = {}) {
  const storage = deps.store || store;
  const now = deps.now || Date.now;
  const manager = deps.manager || require("./agents/terminal-manager.cjs");
  const authorize = deps.authorize || require("./agents/terminal-api.cjs").authorizedCwd;
  const prepareTask = deps.prepare || prepare;
  const disabled = deps.disabled ?? process.env.PI_WEB_SCHEDULER_DISABLED === "1";
  const active = new Map();
  let timer = null, releaseLeader = null, stopped = false, starting = true, ticking = false, otherLeader = false;
  let observedRevision = -1, preparing = 0;
  const state = () => ({ running: !!releaseLeader && !stopped && !disabled, available: !disabled && !stopped && (!!releaseLeader || otherLeader), disabled });
  function finish(id, status, error, extra = {}) {
    storage.mutate((data) => {
      const run = data.runs.find((run) => run.id === id);
      if (!run || !ACTIVE.has(run.status)) return;
      Object.assign(run, { status, endedAt: new Date(now()).toISOString(), ...extra, ...(error ? { error: String(error).slice(0, 500) } : {}) });
    });
  }
  function watch(runId, terminalId, timeoutMinutes) {
    const running = { terminalId, deadlineAt: now() + timeoutMinutes * 60000, timedOut: false, timeoutSaved: false };
    const saveTimeout = () => {
      if (running.timeoutSaved) return;
      finish(runId, "timed_out", `Stopped after ${timeoutMinutes} minutes`);
      running.timeoutSaved = true;
    };
    const expire = () => {
      running.timedOut = true;
      // Storage contention must never suppress process termination. Keep both
      // operations retryable until the timeout is durable and the process exits.
      try { saveTimeout(); } catch (error) { console.warn("[task-scheduler] Could not save timeout:", error.message); }
      try { if (manager.getTerminal(terminalId).state === "running") manager.stopTerminal(terminalId); }
      catch (error) { if (error.code !== "not_found") console.warn("[task-scheduler] Could not stop timed-out run:", error.message); }
    };
    const cleanup = () => {
      const current = active.get(runId);
      if (!current) return;
      clearTimeout(current.timer);
      current.unsubscribe();
      active.delete(runId);
    };
    const ended = () => {
      try {
        const terminal = manager.getTerminal(terminalId);
        if (terminal.state === "running" || terminal.endedAt === null) return;
        if (running.timedOut) saveTimeout();
        else finish(runId, terminal.state === "stopped" ? "stopped" : terminal.exitCode === 0 ? "completed" : "failed", terminal.exitCode && terminal.state !== "stopped" ? `CLI exited with code ${terminal.exitCode}` : null, { exitCode: terminal.exitCode });
        cleanup();
      } catch (error) { console.warn("[task-scheduler] Could not settle run:", error.message); }
    };
    const unsubscribe = manager.subscribeTerminal(terminalId, (chunk) => { if (chunk === null) ended(); });
    const deadline = setTimeout(expire, timeoutMinutes * 60000);
    deadline.unref?.();
    Object.assign(running, { timer: deadline, unsubscribe, settle: ended, expire });
    active.set(runId, running);
    ended(); // Handles a process that exited before the subscription was attached.
  }
  async function launch(job, run) {
    try {
      const canonical = authorize(job.cwd);
      if (canonical !== job.cwd) throw new Error("Workspace path changed; edit the schedule before running again");
      const task = await prepareTask(job, now());
      // Bound only the scheduler's own output records, leaving personal terminals intact.
      const activeTerminals = new Set([...active.values()].map((run) => run.terminalId));
      // taskMode is an internal scheduler ownership marker on the terminal itself.
      // Deleted schedules and pruned run histories must not orphan their output.
      const owned = manager.listTerminals()
        .filter((terminal) => terminal.taskMode && !activeTerminals.has(terminal.id) && terminal.state !== "running" && terminal.endedAt !== null)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      for (const terminal of owned.slice(0, Math.max(0, owned.length - Math.max(0, 19 - active.size)))) manager.removeTerminal(terminal.id);
      let terminal;
      try {
        storage.mutate((data) => {
          const saved = data.runs.find((candidate) => candidate.id === run.id);
          const currentJob = data.jobs.find((candidate) => candidate.id === job.id);
          if (!saved || saved.status !== "starting") return;
          if (stopped || !currentJob || currentJob.version !== job.version) {
            Object.assign(saved, { status: "cancelled", error: "Schedule changed before the task started", endedAt: new Date(now()).toISOString() });
            return;
          }
          terminal = manager.createTerminal({ ...task, cwd: canonical, taskMode: true, launchMode: "new", noAltScreen: false, cols: 100, rows: 30 });
          Object.assign(saved, { status: "running", terminalId: terminal.id, startedAt: new Date(now()).toISOString() });
        });
      } catch (cause) {
        if (terminal) manager.stopTerminal(terminal.id);
        throw cause;
      }
      if (terminal) watch(run.id, terminal.id, job.timeoutMinutes);
    } catch (cause) {
      try { finish(run.id, "failed", cause.message || "Could not start task"); }
      catch (error) { console.warn("[task-scheduler] Could not save failed run:", error.message); }
    }
  }
  async function tick() {
    if (disabled || stopped || ticking) return;
    ticking = true;
    try {
      // Enforce and retry deadlines even when storage reads/transactions fail.
      for (const running of active.values()) if (running.timedOut || now() >= running.deadlineAt) running.expire();
      if (!releaseLeader) {
        try { releaseLeader = storage.lock(`${storage.file()}.scheduler`); otherLeader = false; }
        catch (cause) {
          if (cause.code !== "store_busy") throw cause;
          otherLeader = true;
          const revision = storage.load().revision;
          if (observedRevision !== revision) { observedRevision = revision; workspaceStatus.notify("task_schedules"); }
          return;
        }
        workspaceStatus.notify("task_schedules");
      }
      const current = now();
      if (starting) {
        const saved = storage.load();
        if (saved.runs.some((run) => ACTIVE.has(run.status)) || saved.jobs.some((job) => job.manualRun || job.enabled && job.nextRunAt && Date.parse(job.nextRunAt) <= current)) storage.mutate((data) => {
          for (const run of data.runs) if (ACTIVE.has(run.status)) Object.assign(run, { status: "interrupted", error: "Server restarted before the run settled", endedAt: new Date(current).toISOString() });
          for (const job of data.jobs) {
            const due = job.enabled && job.nextRunAt && Date.parse(job.nextRunAt) <= current;
            if (due || job.manualRun) data.runs.push(newRun(job, job.manualRun?.at || job.nextRunAt, current, "skipped", "Missed while the scheduler was offline"));
            if (due) { job.nextRunAt = nextTime(job.timing, current, job.nextRunAt); if (!job.nextRunAt) job.enabled = false; }
            delete job.manualRun;
          }
        });
        starting = false;
      }
      const data = storage.load();
      if (observedRevision !== data.revision) { observedRevision = data.revision; workspaceStatus.notify("task_schedules"); }
      const due = data.jobs.filter((job) => job.manualRun || job.enabled && job.nextRunAt && Date.parse(job.nextRunAt) <= current);
      // Claim one occurrence per schedule. Never replay all missed intervals.
      for (const candidate of due) {
        let claimed = null;
        storage.mutate((latest) => {
          const job = latest.jobs.find((job) => job.id === candidate.id);
          if (!job) return;
          const manual = job.manualRun;
          const at = manual?.at || (job.enabled && job.nextRunAt);
          if (!at || Date.parse(at) > current) return;
          const busy = latest.runs.some((run) => run.jobId === job.id && (ACTIVE.has(run.status) || active.has(run.id)));
          const full = latest.runs.filter((run) => ACTIVE.has(run.status)).length >= 2 || active.size >= 2;
          const late = current - Date.parse(at) > 90000;
          const run = newRun(job, at, current, busy || full || late ? "skipped" : "starting", busy ? "Previous run is still active" : full ? "Scheduler concurrency limit reached" : late ? "Scheduled time was missed" : null);
          latest.runs.push(run);
          if (manual) delete job.manualRun;
          else { job.nextRunAt = nextTime(job.timing, current, job.nextRunAt); if (!job.nextRunAt) job.enabled = false; }
          if (run.status === "starting") claimed = { job: { ...job }, run };
        });
        if (claimed) {
          preparing++;
          void launch(claimed.job, claimed.run).finally(() => { preparing--; });
        }
      }
      // Retry durable settlement if a previous callback briefly met a file lock.
      for (const [id, running] of active) {
        try { if (manager.getTerminal(running.terminalId).state !== "running") running.settle(); }
        catch (cause) {
          if (cause.code !== "not_found") continue;
          // Records can only be removed after exit/Stop. The manager's process-group
          // kill timer survives removal; keep ownership beyond its three-second grace.
          running.missingSince ??= current;
          if (current - running.missingSince < 5000) continue;
          finish(id, "interrupted", "Terminal output was removed before its result could be saved");
          clearTimeout(running.timer); running.unsubscribe(); active.delete(id);
        }
      }
    } catch (cause) { console.warn("[task-scheduler] Tick failed:", cause.message); }
    finally { ticking = false; }
  }
  function start() { if (timer || disabled) return; stopped = false; void tick(); timer = setInterval(() => void tick(), 5000); timer.unref?.(); }
  function stop() {
    stopped = true;
    if (timer) clearInterval(timer);
    timer = null;
    try { if (releaseLeader) storage.mutate((data) => { for (const run of data.runs) if (ACTIVE.has(run.status)) Object.assign(run, { status: "interrupted", error: "Server stopped", endedAt: new Date(now()).toISOString() }); }); } catch { /* Next start reconciles the saved claim. */ }
    for (const run of active.values()) { clearTimeout(run.timer); run.unsubscribe(); }
    active.clear();
    releaseLeader?.(); releaseLeader = null;
  }
  function stopRun(id, cwd) {
    const data = storage.load();
    const run = data.runs.find((run) => run.id === id && data.jobs.some((job) => job.id === run.jobId && job.cwd === cwd));
    if (!run) throw new store.ScheduleError("not_found", "Run not found in this workspace");
    if (!ACTIVE.has(run.status)) return;
    if (run.status === "starting") { finish(id, "cancelled", "Cancelled before starting"); return; }
    if (!active.has(id)) throw new store.ScheduleError("run_active", "This run is owned by another server");
    manager.stopTerminal(run.terminalId);
  }
  return { start, stop, tick, state, stopRun, preparing: () => preparing };
}
function defaultScheduler() {
  if (!global.__piWebTaskScheduler) {
    global.__piWebTaskScheduler = createScheduler();
    workspaceStatus.registerProvider("task_schedules", () => ({ revision: `${store.load().revision}:${global.__piWebTaskScheduler.state().running ? 1 : 0}` }));
  }
  return global.__piWebTaskScheduler;
}
module.exports = { createScheduler, defaultScheduler, prepare };
