"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */
// Isolated check-command runner. Copied into projects' dev-tasks/tool/, so it may
// only require Node built-ins.
const { spawn, spawnSync } = require("child_process");
const net = require("net");
const fs = require("fs");
const path = require("path");
const os = require("os");

const TAIL_BYTES = 64 * 1024;
const LOG_LIMIT = 8 * 1024 * 1024;
const PORT_BASE = 30200;
const PORT_SPAN = 800;
const KILL_GRACE_MS = 1500;
const E2E_PATTERN = /\b(e2e|playwright)\b/i;
const WINDOWS = process.platform === "win32";
const DIST = ".next-dev-tasks";
// The server's own Next.js/runtime settings must not leak into a check (a dev server it starts
// would otherwise inherit NODE_ENV or Next's internal flags); PI_WEB_E2E_* stay for e2e checks.
const STRIPPED = /^(?:NODE_ENV$|__NEXT_|NEXT_|PI_WEB_RUNTIME_|PI_WEB_INTERNAL_)/;
function childEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !STRIPPED.test(key)));
}

const ports = globalThis.__devTasksPorts || (globalThis.__devTasksPorts = new Map());

function allocatePort(key, skip) {
  const existing = ports.get(key);
  if (existing) return existing;
  const used = new Set([...ports.values()].map((entry) => entry.port));
  for (let offset = 0; offset < PORT_SPAN; offset += 1) {
    const port = PORT_BASE + offset;
    if (used.has(port) || (skip && skip.has(port))) continue;
    // One fixed dist dir per checkout (excluded from Git by the pipeline); ports stay per run.
    const entry = { port, dist: DIST };
    ports.set(key, entry);
    return entry;
  }
  throw new Error("No free dev-tasks port");
}

function releasePort(key) { ports.delete(key); }

function probe(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

async function allocateFreePort(key) {
  const skip = new Set();
  for (;;) {
    const entry = allocatePort(key, skip);
    if (await probe(entry.port)) return entry;
    skip.add(entry.port);
    ports.delete(key);
  }
}

function enqueueE2E(task) {
  const previous = globalThis.__devTasksE2EQueue || Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  globalThis.__devTasksE2EQueue = next.catch(() => {});
  return next;
}

function killGroup(child, signal) {
  try {
    if (WINDOWS) {
      if (signal === "SIGKILL") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      else child.kill(signal);
    } else process.kill(-child.pid, signal);
  } catch { try { child.kill(signal); } catch { /* already gone */ } }
}

function nextLogFile(logDir, kind) {
  fs.mkdirSync(logDir, { recursive: true });
  let highest = 0;
  for (const name of fs.readdirSync(logDir)) {
    const match = /^(\d+)-/.exec(name);
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return path.join(logDir, `${String(highest + 1).padStart(3, "0")}-${kind}.log`);
}

function execute(options, entry) {
  const { cwd, command, kind, taskId, specId, logDir, timeoutSeconds } = options;
  const tmp = path.join(os.tmpdir(), `dev-tasks-${taskId}-${specId}`);
  fs.mkdirSync(tmp, { recursive: true });
  const env = { DEV_TASKS_PORT: String(entry.port), DEV_TASKS_DIST: entry.dist, DEV_TASKS_TMP: tmp };
  const logFile = nextLogFile(logDir, kind);
  const fd = fs.openSync(logFile, "w");
  return new Promise((resolve) => {
    const [file, args] = WINDOWS ? ["cmd", ["/d", "/s", "/c", command]] : ["/bin/sh", ["-c", command]];
    const child = spawn(file, args, {
      cwd, detached: !WINDOWS, stdio: ["ignore", "pipe", "pipe"],
      env: { ...childEnv(process.env), ...env, PI_WEB_E2E_PORT: env.DEV_TASKS_PORT, PI_WEB_E2E_DIST: env.DEV_TASKS_DIST },
    });
    let tail = Buffer.alloc(0);
    let written = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    const onData = (chunk) => {
      tail = Buffer.concat([tail, chunk]);
      if (tail.length > TAIL_BYTES) tail = tail.subarray(tail.length - TAIL_BYTES);
      if (truncated) return;
      const room = LOG_LIMIT - written;
      const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
      try { fs.writeSync(fd, part); } catch { /* log is best effort */ }
      written += part.length;
      if (chunk.length > room) {
        truncated = true;
        try { fs.writeSync(fd, `\n[output truncated at ${LOG_LIMIT} bytes]\n`); } catch { /* ignore */ }
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child, "SIGTERM");
      setTimeout(() => killGroup(child, "SIGKILL"), KILL_GRACE_MS).unref();
    }, Math.max(0.05, Number(timeoutSeconds) || 900) * 1000);
    const finish = (exit, signal, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!WINDOWS && child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch { /* group gone */ } }
      if (error) onData(Buffer.from(`${error.message}\n`));
      try { fs.closeSync(fd); } catch { /* ignore */ }
      resolve({ exit: typeof exit === "number" ? exit : null, signal: signal || null, timedOut, tail: tail.toString("utf8"), logFile, env });
    };
    child.on("error", (error) => finish(null, null, error));
    child.on("close", (exit, signal) => finish(exit, signal));
  });
}

async function runCheck(options) {
  const key = `${options.taskId}:${options.specId}:${options.kind}:${Date.now()}:${Math.random()}`;
  const run = async () => {
    const entry = await allocateFreePort(key);
    try { return await execute(options, entry); } finally { releasePort(key); }
  };
  return E2E_PATTERN.test(options.command) ? enqueueE2E(run) : run();
}

module.exports = { DIST, runCheck, allocatePort, releasePort, allocateFreePort, childEnv };
