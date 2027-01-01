/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
// Preloaded by `npm test`: code under test that records notifications must
// never write the user's ~/.pi-web/notifications.json, push.json, task-templates.json, task-schedules.json,
// claude-session-meta.json, archive.json, auth-devices.json, revoked-sessions.json or hub-grants.json, and the Claude session catalog must never read
// or delete the user's ~/.claude sessions.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// `node --test` runs each file in a child that inherits this environment and
// preloads this file again; each process gets its own files so parallel test
// files do not see each other's notifications.
const inherited = process.env.PI_WEB_TEST_ENV_PID && process.env.PI_WEB_TEST_ENV_PID !== String(process.pid);
if (inherited) { delete process.env.PI_WEB_NOTIFICATIONS_FILE; delete process.env.PI_WEB_PUSH_FILE; delete process.env.PI_WEB_TASK_TEMPLATES_FILE; delete process.env.PI_WEB_CLAUDE_SESSION_META_FILE; delete process.env.PI_WEB_ARCHIVE_FILE; delete process.env.PI_WEB_AUTH_DEVICES_FILE; delete process.env.PI_WEB_REVOKED_SESSIONS_FILE; delete process.env.CLAUDE_CONFIG_DIR; }
process.env.PI_WEB_TEST_ENV_PID = String(process.pid);

const diagnosticTempDirs = [];
if (inherited) delete process.env.PI_WEB_SUBAGENTS_DIR;
if (!process.env.PI_WEB_SUBAGENTS_DIR) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-test-subagents-"));
  process.env.PI_WEB_SUBAGENTS_DIR = dir;
  diagnosticTempDirs.push(dir);
}
if (inherited) delete process.env.PI_WEB_CHANGE_CHECKPOINTS_DIR;
if (!process.env.PI_WEB_CHANGE_CHECKPOINTS_DIR) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-test-change-checkpoints-"));
  process.env.PI_WEB_CHANGE_CHECKPOINTS_DIR = dir;
  diagnosticTempDirs.push(dir);
}
if (inherited) delete process.env.PI_WEB_REQUEST_DIAGNOSTICS_DIR;
if (!process.env.PI_WEB_REQUEST_DIAGNOSTICS_DIR) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-test-request-diagnostics-"));
  process.env.PI_WEB_REQUEST_DIAGNOSTICS_DIR = dir;
  diagnosticTempDirs.push(dir);
}

if (inherited) delete process.env.PI_WEB_CONTEXT_RECOVERY_STATUS_DIR;
if (!process.env.PI_WEB_CONTEXT_RECOVERY_STATUS_DIR) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-test-recovery-status-"));
  process.env.PI_WEB_CONTEXT_RECOVERY_STATUS_DIR = dir;
  diagnosticTempDirs.push(dir);
}
if (diagnosticTempDirs.length) process.once("exit", () => {
  for (const dir of diagnosticTempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

if (inherited) delete process.env.PI_WEB_SESSION_INFO_FILE;
if (!process.env.PI_WEB_SESSION_INFO_FILE) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-test-session-info-"));
  process.env.PI_WEB_SESSION_INFO_FILE = path.join(dir, "session-info.json");
  process.once("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
}

if (inherited) delete process.env.PI_WEB_PROJECTS_FILE;
if (!process.env.PI_WEB_PROJECTS_FILE) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-test-projects-"));
  process.env.PI_WEB_PROJECTS_FILE = path.join(dir, "projects.json");
  process.once("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
}

if (!process.env.PI_WEB_NOTIFICATIONS_FILE) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-test-notifications-"));
  process.env.PI_WEB_NOTIFICATIONS_FILE = path.join(dir, "notifications.json");
  process.once("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
}

// Push subscriptions and the VAPID key: tests never send to the user's devices.
if (!process.env.PI_WEB_PUSH_FILE) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-test-push-"));
  process.env.PI_WEB_PUSH_FILE = path.join(dir, "push.json");
  process.once("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
}

if (!process.env.PI_WEB_TASK_TEMPLATES_FILE) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-test-templates-"));
  process.env.PI_WEB_TASK_TEMPLATES_FILE = path.join(dir, "task-templates.json");
  process.once("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
}

if (inherited) delete process.env.PI_WEB_DEV_TASKS_WAKES_FILE;
if (!process.env.PI_WEB_DEV_TASKS_WAKES_FILE) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-test-dev-task-wakes-"));
  process.env.PI_WEB_DEV_TASKS_WAKES_FILE = path.join(dir, "dev-tasks-wakes.json");
  diagnosticTempDirs.push(dir);
}

if (inherited) delete process.env.TIANFORGE_BOTS_DIR;
if (!process.env.TIANFORGE_BOTS_DIR) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-test-bots-"));
  process.env.TIANFORGE_BOTS_DIR = dir;
  diagnosticTempDirs.push(dir);
}

if (inherited) delete process.env.PI_WEB_TASK_SCHEDULES_FILE;
if (!process.env.PI_WEB_TASK_SCHEDULES_FILE) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-test-schedules-"));
  process.env.PI_WEB_TASK_SCHEDULES_FILE = path.join(dir, "task-schedules.json");
  diagnosticTempDirs.push(dir);
}

if (inherited) delete process.env.PI_WEB_HUB_GRANTS_FILE;
if (!process.env.PI_WEB_HUB_GRANTS_FILE) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-test-hub-grants-"));
  process.env.PI_WEB_HUB_GRANTS_FILE = path.join(dir, "hub-grants.json");
  diagnosticTempDirs.push(dir);
}

if (inherited) delete process.env.PI_WEB_HUB_DIR;
if (!process.env.PI_WEB_HUB_DIR) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-test-hub-"));
  process.env.PI_WEB_HUB_DIR = dir;
  diagnosticTempDirs.push(dir);
}

// Codex's sessions too: a Codex terminal that ends looks for those it began.
if (inherited) delete process.env.CODEX_HOME;
if (!process.env.CODEX_HOME) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-test-codex-"));
  process.env.CODEX_HOME = dir;
  process.once("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
}

if (!process.env.CLAUDE_CONFIG_DIR) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-test-claude-"));
  process.env.CLAUDE_CONFIG_DIR = dir;
  process.once("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
}

if (!process.env.PI_WEB_CLAUDE_SESSION_META_FILE) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-test-claude-meta-"));
  process.env.PI_WEB_CLAUDE_SESSION_META_FILE = path.join(dir, "claude-session-meta.json");
  process.once("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
}

if (inherited) delete process.env.PI_WEB_SESSIONS_HERE_FILE;
if (!process.env.PI_WEB_SESSIONS_HERE_FILE) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-test-here-"));
  process.env.PI_WEB_SESSIONS_HERE_FILE = path.join(dir, "sessions-here.json");
  process.once("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
}

if (!process.env.PI_WEB_ARCHIVE_FILE) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-test-archive-"));
  process.env.PI_WEB_ARCHIVE_FILE = path.join(dir, "archive.json");
  process.once("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
}

// Signed-in devices and signed-out sessions: sign-ins in tests never reach the user's device list.
if (!process.env.PI_WEB_AUTH_DEVICES_FILE || !process.env.PI_WEB_REVOKED_SESSIONS_FILE) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-test-auth-"));
  process.env.PI_WEB_AUTH_DEVICES_FILE ||= path.join(dir, "auth-devices.json");
  process.env.PI_WEB_REVOKED_SESSIONS_FILE ||= path.join(dir, "revoked-sessions.json");
  process.once("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
}
