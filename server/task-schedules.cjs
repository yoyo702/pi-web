/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const templates = require("./task-templates.cjs");
const { normalizeTiming, nextTime } = require("./task-schedule-time.cjs");
const status = require("./workspace-status.cjs");

const MAX_JOBS = 100, MAX_RUNS = 200;
class ScheduleError extends Error { constructor(code, message) { super(message); this.code = code; } }
function file() { return process.env.PI_WEB_TASK_SCHEDULES_FILE || path.join(os.homedir(), ".pi-web", "task-schedules.json"); }
function load() {
  try {
    if (fs.statSync(file()).size > 4 * 1024 * 1024) throw new Error("Schedule storage exceeds its size limit");
    const data = JSON.parse(fs.readFileSync(file(), "utf8"));
    if (data.version !== 1 || !Array.isArray(data.jobs) || !Array.isArray(data.runs) || !Number.isSafeInteger(data.revision)) throw new Error("Invalid schedule storage");
    return data;
  } catch (cause) {
    if (cause.code === "ENOENT") return { version: 1, revision: 0, jobs: [], runs: [] };
    throw new ScheduleError("storage_unavailable", "Could not read schedule storage");
  }
}
function lock(target) {
  const lockFile = `${target}.lock`;
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockFile, "wx", 0o600);
      fs.writeFileSync(fd, String(process.pid));
      fs.closeSync(fd);
      return () => fs.rmSync(lockFile, { force: true });
    } catch (cause) {
      if (cause.code !== "EEXIST") throw cause;
      try {
        const pid = Number(fs.readFileSync(lockFile, "utf8"));
        if (!Number.isSafeInteger(pid) || pid <= 0) {
          if (Date.now() - fs.statSync(lockFile).mtimeMs > 30000) { fs.rmSync(lockFile, { force: true }); continue; }
          throw new ScheduleError("store_busy", "Schedule storage is busy; retry shortly");
        }
        try { process.kill(pid, 0); } catch (error) { if (error.code === "ESRCH") { fs.rmSync(lockFile, { force: true }); continue; } throw error; }
      } catch (error) { if (error.code === "ENOENT") continue; throw error; }
      throw new ScheduleError("store_busy", "Schedule storage is busy; retry shortly");
    }
  }
  throw new ScheduleError("store_busy", "Schedule storage is busy; retry shortly");
}
/** Synchronous transaction: claims are durable before starting any process. */
function mutate(change) {
  const target = file(), release = lock(target);
  let temp;
  try {
    const data = load();
    const result = change(data);
    data.revision++;
    // Retain every active run, plus the most recent bounded terminal history.
    const active = data.runs.filter((run) => run.status === "starting" || run.status === "running");
    const ended = data.runs.filter((run) => run.status !== "starting" && run.status !== "running").slice(-MAX_RUNS);
    data.runs = [...ended, ...active].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    temp = `${target}.${crypto.randomUUID()}.tmp`;
    const body = JSON.stringify(data);
    if (Buffer.byteLength(body) > 4 * 1024 * 1024) throw new ScheduleError("too_many_schedules", "Schedule storage reached its size limit");
    fs.writeFileSync(temp, body, { mode: 0o600 });
    fs.renameSync(temp, target);
    status.notify("task_schedules");
    return result;
  } finally { if (temp) fs.rmSync(temp, { force: true }); release(); }
}
function normalize(input, cwd, now) {
  if (!input || typeof input !== "object") throw new ScheduleError("invalid_schedule", "Schedule must be an object");
  const template = templates.get(input.templateId, cwd);
  if (!template.initialPrompt) throw new ScheduleError("invalid_schedule", "Scheduled templates need an initial prompt");
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || name.length > 80) throw new ScheduleError("invalid_schedule", "Name must be 1–80 characters");
  if (typeof input.enabled !== "boolean") throw new ScheduleError("invalid_schedule", "enabled must be a boolean");
  const timeoutMinutes = input.timeoutMinutes ?? 60;
  if (!Number.isInteger(timeoutMinutes) || timeoutMinutes < 1 || timeoutMinutes > 360) throw new ScheduleError("invalid_schedule", "Timeout must be 1–360 minutes");
  const fileValue = typeof input.file === "string" ? input.file.trim() : "";
  if (fileValue.length > 4096 || (fileValue && (path.isAbsolute(fileValue) || fileValue.split(/[\\/]/).includes("..")))) throw new ScheduleError("invalid_schedule", "The template file must be relative to this workspace");
  if (/\{\{\s*file\s*\}\}/.test(`${template.name}\n${template.initialPrompt}`) && !fileValue) throw new ScheduleError("invalid_schedule", "Choose a fixed file for {{file}}; schedules do not use a browser's recent file");
  let timing;
  try { timing = normalizeTiming(input.timing, now); } catch (cause) { throw new ScheduleError("invalid_schedule", cause.message); }
  const { provider, permissionMode, model, initialPrompt, webSearch, name: taskName } = template;
  return { name, templateId: template.id, cwd, task: { name: taskName, provider, permissionMode, model, initialPrompt, webSearch }, timing, file: fileValue || null, timeoutMinutes, enabled: input.enabled, nextRunAt: input.enabled ? nextTime(timing, now) : null };
}
function list(cwd) {
  const data = load();
  const jobs = data.jobs.filter((job) => !cwd || job.cwd === cwd);
  const ids = new Set(jobs.map((job) => job.id));
  return { revision: data.revision, jobs, runs: data.runs.filter((run) => ids.has(run.jobId)).slice().reverse() };
}
function create(input, cwd, now = Date.now()) {
  const value = normalize(input, cwd, now);
  return mutate((data) => {
    if (data.jobs.length >= MAX_JOBS) throw new ScheduleError("too_many_schedules", `At most ${MAX_JOBS} schedules can be saved`);
    const time = new Date(now).toISOString();
    const job = { ...value, id: crypto.randomUUID(), version: 1, createdAt: time, updatedAt: time };
    data.jobs.push(job);
    return job;
  });
}
function update(id, input, cwd, now = Date.now()) {
  if (!input || typeof input !== "object" || input.action && !["pause", "resume"].includes(input.action)) throw new ScheduleError("invalid_schedule", "Invalid schedule update");
  return mutate((data) => {
    const index = data.jobs.findIndex((job) => job.id === id && job.cwd === cwd);
    if (index < 0) throw new ScheduleError("not_found", "Schedule not found in this workspace");
    const current = data.jobs[index];
    if (input.version !== current.version) throw new ScheduleError("conflict", "This schedule changed elsewhere. Reload before saving.");
    const value = input.action === "pause" || input.action === "resume" ? { ...current, enabled: input.action === "resume", nextRunAt: input.action === "resume" ? nextTime(current.timing, now) : null } : normalize(input, cwd, now);
    if (value.enabled && !value.nextRunAt) throw new ScheduleError("invalid_schedule", "Choose a new future time for this one-time schedule");
    const job = { ...current, ...value, version: current.version + 1, updatedAt: new Date(now).toISOString() };
    if (input.action === "pause" && job.manualRun) {
      const time = new Date(now).toISOString();
      data.runs.push({ id: crypto.randomUUID(), jobId: job.id, scheduledAt: job.manualRun.at, createdAt: time, endedAt: time, status: "cancelled", error: "Paused before the queued run started" });
      delete job.manualRun;
    }
    data.jobs[index] = job;
    return job;
  });
}
function remove(id, cwd, version) {
  return mutate((data) => {
    const job = data.jobs.find((job) => job.id === id && job.cwd === cwd);
    if (!job) throw new ScheduleError("not_found", "Schedule not found in this workspace");
    if (version !== job.version) throw new ScheduleError("conflict", "This schedule changed elsewhere. Reload before deleting.");
    if (data.runs.some((run) => run.jobId === id && ["starting", "running"].includes(run.status))) throw new ScheduleError("run_active", "Stop the active run before deleting its schedule");
    data.jobs = data.jobs.filter((candidate) => candidate.id !== id);
    data.runs = data.runs.filter((run) => run.jobId !== id);
  });
}
function requestRun(id, cwd, version, now = Date.now()) {
  return mutate((data) => {
    const job = data.jobs.find((job) => job.id === id && job.cwd === cwd);
    if (!job) throw new ScheduleError("not_found", "Schedule not found in this workspace");
    if (job.version !== version) throw new ScheduleError("conflict", "This schedule changed elsewhere. Reload before running.");
    if (job.manualRun || data.runs.some((run) => run.jobId === id && ["starting", "running"].includes(run.status))) throw new ScheduleError("run_active", "This schedule already has an active or queued run");
    job.manualRun = { id: crypto.randomUUID(), at: new Date(now).toISOString() };
    return job;
  });
}
module.exports = { ScheduleError, file, load, mutate, normalize, list, create, update, remove, requestRun, lock };
