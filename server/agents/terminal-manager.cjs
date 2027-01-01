/* eslint-disable @typescript-eslint/no-require-imports */
"use strict"; // PTY manager for optional external agents.

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { ensureNodePtySpawnHelper } = require("./ensure-node-pty-helper.cjs");
const { PERMISSION_MODES, MAX_PROMPT_LENGTH, isValidModel } = require("./launch-options.cjs");
const workspaceStatus = require("../workspace-status.cjs");
const notifications = require("../notifications.cjs");
const { attachProjectRoot } = require("./project-root.cjs");
const { localUrl } = require("../local-url.cjs");
const { noteHere } = require("../sessions-here.cjs");

const MAX_BUFFER_BYTES = 1024 * 1024;
const MAX_RUNNING_TERMINALS = 20;
const MAX_TERMINAL_RECORDS = 100;
const MAX_COMMAND_HISTORY = 50;
const MAX_COMMAND_CHARS = 8_000;
// A CLI (or a child it spawned) that ignores SIGTERM/SIGHUP gets force-killed
// after this grace period, so stopping a terminal can't leave an orphan
// process once its record is gone.
const STOP_SIGKILL_DELAY_MS = 3_000;
const PROVIDERS = new Set(["shell", "codex", "claude"]);
const ACTIVITIES = new Set(["working", "waiting", "approval"]);
const { isServerOnly } = require("../child-environment.cjs");
const HOOK_SCRIPT = path.join(__dirname, "..", "terminal-hook.cjs");
const state = global.__piWebTerminalState || { sessions: new Map() };
global.__piWebTerminalState = state;

class TerminalError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function terminalEnvironment(source = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    // These values authenticate the web server itself and must never become
    // visible to a child shell or an external agent CLI.
    if (key.startsWith("PI_WEB_") || isServerOnly(key)) continue;
    if (value !== undefined) env[key] = value;
  }
  if (!env.TERM) env.TERM = "xterm-256color";
  if (!env.COLORTERM) env.COLORTERM = "truecolor";
  return env;
}

function assertTerminalCapacity() {
  const sessions = [...state.sessions.values()];
  if (sessions.filter((session) => session.state === "running").length >= MAX_RUNNING_TERMINALS) {
    throw new TerminalError("terminal_limit", `At most ${MAX_RUNNING_TERMINALS} terminals can run at once; stop one before starting another`);
  }
  if (sessions.length >= MAX_TERMINAL_RECORDS) {
    throw new TerminalError("terminal_record_limit", `Terminal history contains ${MAX_TERMINAL_RECORDS} records; clear ended terminals before starting another`);
  }
}

function getPty() {
  try {
    ensureNodePtySpawnHelper();
    return require("node-pty");
  } catch (error) {
    throw new TerminalError("runtime_unavailable", `Terminal runtime unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function executableFor(provider) {
  if (!PROVIDERS.has(provider)) throw new TerminalError("invalid_provider", "provider must be shell, codex, or claude");
  if (provider === "shell") return process.platform === "win32" ? process.env.COMSPEC || "cmd.exe" : process.env.SHELL || "/bin/bash";
  return process.platform === "win32" ? `${provider}.cmd` : provider;
}

function resolveExecutable(executable, provider) {
  if (path.isAbsolute(executable) || executable.includes(path.sep)) return executable;
  for (const directory of (process.env.PATH || "").split(path.delimiter)) {
    const candidate = path.join(directory, executable);
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new TerminalError("cli_missing", `${provider} CLI was not found on PATH`);
}

// `--help` probing blocks the server's main thread (up to 5 s), so remember
// the answer per executable until the binary itself changes (e.g. upgrade).
const helpTextCache = global.__piWebCliHelpCache || new Map();
global.__piWebCliHelpCache = helpTextCache;
function cliHelpText(provider, executable) {
  let signature = null;
  try { const stat = fs.statSync(executable); signature = `${stat.mtimeMs}:${stat.size}`; } catch { /* resolved via PATH or missing */ }
  const cached = helpTextCache.get(executable);
  if (signature && cached?.signature === signature) return cached.help;
  const result = spawnSync(executable, ["--help"], { encoding: "utf8", timeout: 5000, windowsHide: true });
  if (result.error && result.error.code === "ENOENT") {
    throw new TerminalError("cli_missing", `${provider} CLI was not found on PATH`);
  }
  const help = `${result.stdout || ""}\n${result.stderr || ""}`;
  if (signature && !result.error) helpTextCache.set(executable, { signature, help });
  return help;
}

// "Safe" (confirm) asks before untrusted commands. Codex 0.155 dropped the
// `untrusted` policy (the flag and the config value are both refused), so
// newer CLIs get `on-request`, the most cautious policy they still accept.
function codexConfirmPolicy(help) {
  return /\buntrusted\b/.test(help) ? "untrusted" : "on-request";
}

function assertSkipPermissionsSupported(provider, executable) {
  const flag = provider === "claude" ? "--dangerously-skip-permissions" : "--dangerously-bypass-approvals-and-sandbox";
  const help = cliHelpText(provider, executable);
  if (!help.includes(flag)) {
    throw new TerminalError("permission_mode_unsupported", `${provider} does not support ${flag}; update the CLI or use interactive permission confirmation`);
  }
  return flag;
}

/**
 * What a Claude or Codex terminal is doing: "working" on a turn, "waiting" for
 * the next message, or waiting for an "approval". Null when unknown (shells,
 * or a CLI that has not reported yet). Entering "approval", and finishing a
 * turn, add a notification; `quiet` skips it (the user interrupted the turn).
 */
function setActivity(session, next, { detail, quiet = false } = {}) {
  if (session.state !== "running" || !ACTIVITIES.has(next) || session.activity === next) return;
  const previous = session.activity;
  session.activity = next;
  workspaceStatus.notify("terminals");
  if (quiet) return;
  const base = { kind: "terminal", targetId: session.id, cwd: session.cwd, title: session.title, projectRoot: session.projectRoot };
  if (next === "approval") notifications.add({ ...base, event: "approval", detail: detail || "Waiting for your approval" });
  else if (next === "waiting" && (previous === "working" || previous === "approval")) notifications.add({ ...base, event: "completed", detail: detail || "Waiting for your next message" });
}

// Codex has no hook we can add without replacing the user's own `notify`
// setting, but it keeps the terminal title (OSC 0/2) current: a braille
// spinner prefix while working, "Action Required" while an approval waits.
const TITLE_SEQUENCE = /\x1b\][02];([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
function codexActivity(title) {
  if (/Action Required/i.test(title)) return "approval";
  return /^[\u2800-\u28ff]/.test(title.trim()) ? "working" : "waiting";
}
function trackCodexTitle(session, chunk) {
  // A title can be split across PTY chunks: keep an unfinished sequence.
  const text = (session.titleTail || "") + chunk.toString("utf8");
  let title = null;
  let end = 0;
  TITLE_SEQUENCE.lastIndex = 0;
  for (let match; (match = TITLE_SEQUENCE.exec(text));) { title = match[1]; end = TITLE_SEQUENCE.lastIndex; }
  const rest = text.slice(end);
  const open = rest.lastIndexOf("\x1b]");
  session.titleTail = open >= 0 && rest.length - open <= 1024 ? rest.slice(open) : rest.endsWith("\x1b") ? "\x1b" : "";
  if (title !== null) setActivity(session, codexActivity(title));
}

// Claude has no such title, but reports its turns through hooks added at
// launch (claudeHookSettings); they run server/terminal-hook.cjs, which posts
// here with the terminal's own token.
function reportHookActivity({ token, activity, detail, sessionId } = {}) {
  if (typeof token !== "string" || !token || !(ACTIVITIES.has(activity) || activity === "idle")) return false;
  const given = Buffer.from(token);
  const session = [...state.sessions.values()].find((candidate) => {
    if (!candidate.hookToken) return false;
    const expected = Buffer.from(candidate.hookToken);
    return expected.length === given.length && crypto.timingSafeEqual(expected, given);
  });
  if (!session) return false;
  if (typeof sessionId === "string" && CLAUDE_SESSION_ID.test(sessionId)) noteHere(sessionId);
  // "idle": Claude has sat at its prompt for a while, e.g. after a rejected
  // approval or a local command that never reaches Stop. Settle quietly.
  if (activity === "idle") setActivity(session, "waiting", { quiet: true });
  else setActivity(session, activity, { detail: typeof detail === "string" ? detail : undefined });
  return true;
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function claudeHookSettings() {
  const hook = (activity, matcher) => [{ ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command: `${shellQuote(process.execPath)} ${shellQuote(HOOK_SCRIPT)} ${activity}`, timeout: 10 }] }];
  return JSON.stringify({ hooks: { UserPromptSubmit: hook("working"), Stop: hook("waiting"), Notification: [...hook("approval", "permission_prompt|elicitation_dialog"), ...hook("idle", "idle_prompt")] } });
}

// Escape or Ctrl-C interrupts a Claude or Codex turn (or rejects its
// approval): settle to "waiting" without a notification. For Claude, Enter or
// a numbered choice answers an approval prompt. Codex titles then catch up.
function trackAgentInput(session, value) {
  if (value === "\x1b" || value === "\x03") {
    if (session.activity === "working" || session.activity === "approval") setActivity(session, "waiting", { quiet: true });
  } else if (session.provider === "claude" && session.activity === "approval" && (value.includes("\r") || /^[0-9]$/.test(value))) {
    setActivity(session, "working");
  }
}

function appendOutput(session, data) {
  const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (session.provider === "codex") trackCodexTitle(session, chunk);
  session.chunks.push(chunk);
  session.bufferBytes += chunk.length;
  while (session.bufferBytes > MAX_BUFFER_BYTES && session.chunks.length > 1) {
    session.bufferBytes -= session.chunks.shift().length;
    session.truncated = true;
  }
  for (const subscriber of session.subscribers) {
    try { subscriber(chunk); } catch { /* disconnected subscriber */ }
  }
  workspaceStatus.notify("terminals", { throttled: true });
}

function recordTerminalInput(session, data) {
  session.history ||= [];
  session.pendingInput ||= "";
  if (data.startsWith("\x1b")) return;
  for (const character of data) {
    if (character === "\r" || character === "\n") {
      const command = session.pendingInput.trim();
      if (command) {
        session.history = [command, ...session.history.filter((item) => item !== command)].slice(0, MAX_COMMAND_HISTORY);
        workspaceStatus.notify("terminals", { throttled: true });
      }
      session.pendingInput = "";
    } else if (character === "\x7f" || character === "\b") {
      session.pendingInput = session.pendingInput.slice(0, -1);
    } else if (character === "\x03" || character === "\x15") {
      session.pendingInput = "";
    } else if (character >= " ") {
      session.pendingInput = (session.pendingInput + character).slice(-MAX_COMMAND_CHARS);
    }
  }
}

function publicSession(session) {
  return {
    id: session.id,
    provider: session.provider,
    title: session.title || (session.provider === "shell" ? "Terminal" : `${session.provider} terminal`),
    cwd: session.cwd,
    pid: session.pid,
    permissionMode: session.permissionMode,
    launchMode: session.launchMode,
    noAltScreen: session.noAltScreen,
    sourceSessionId: session.sourceSessionId || null,
    chatMode: session.chatMode === true,
    model: session.model || null,
    webSearch: session.webSearch === true,
    initialPrompt: session.initialPrompt || null,
    ...(session.taskMode ? { taskMode: true } : {}),
    cols: session.cols,
    rows: session.rows,
    state: session.state,
    createdAt: session.createdAt,
    endedAt: session.endedAt || null,
    exitCode: session.exitCode ?? null,
    signal: session.signal ?? null,
    bufferBytes: session.bufferBytes,
    bufferTruncated: session.truncated,
    history: [...(session.history || [])],
    activity: session.activity ?? null,
    projectRoot: session.projectRoot,
  };
}

const CLAUDE_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function buildLaunchArgs(provider, executable, permissionMode, launchMode, noAltScreen, sourceSessionId, model, webSearch, initialPrompt, taskMode = false) {
  if (taskMode && (launchMode !== "new" || provider === "shell" || typeof initialPrompt !== "string" || !initialPrompt.trim())) throw new TerminalError("invalid_launch_mode", "Scheduled tasks require a new AI run with an initial prompt");
  if (provider === "shell") return process.platform === "win32" ? [] : ["-l"];
  if (!["new", "resume-last", "resume", "fork"].includes(launchMode)) {
    throw new TerminalError("invalid_launch_mode", "launchMode is invalid");
  }
  if (provider === "claude") {
    if (launchMode === "resume-last") throw new TerminalError("unsupported_launch_mode", "Claude terminals resume a chosen session");
    if (!PERMISSION_MODES.claude.includes(permissionMode)) throw new TerminalError("invalid_permission_mode", "Claude supports confirm, plan, accept-edits or bypass permission mode");
    if (launchMode !== "new" && (typeof sourceSessionId !== "string" || !CLAUDE_SESSION_ID.test(sourceSessionId))) {
      throw new TerminalError("invalid_session", "A Claude session id is required for this launch mode");
    }
    // `--fork-session` copies the history into a new session id.
    const args = launchMode === "resume" ? ["--resume", sourceSessionId] : launchMode === "fork" ? ["--resume", sourceSessionId, "--fork-session"] : [];
    if (permissionMode === "bypass") args.push(assertSkipPermissionsSupported(provider, executable));
    else if (permissionMode !== "confirm") args.push("--permission-mode", permissionMode === "plan" ? "plan" : "acceptEdits");
    if (taskMode) args.push("--print");
    pushModel(args, model);
    pushPrompt(args, initialPrompt);
    return args;
  }

  if (!PERMISSION_MODES.codex.includes(permissionMode)) {
    throw new TerminalError("invalid_permission_mode", "Codex permission mode is invalid");
  }
  if ((launchMode === "resume" || launchMode === "fork") && (typeof sourceSessionId !== "string" || !/^[0-9a-f-]{16,}$/i.test(sourceSessionId))) {
    throw new TerminalError("invalid_session", "A Codex session id is required for this launch mode");
  }
  const args = launchMode === "resume-last" ? ["resume", "--last"]
    : launchMode === "resume" ? ["resume", sourceSessionId]
    : launchMode === "fork" ? ["fork", sourceSessionId]
    : [];
  pushModel(args, model);
  if (webSearch === true) args.push("--search");
  if (noAltScreen && !taskMode) args.push("--no-alt-screen");
  if (permissionMode === "bypass") {
    args.push(assertSkipPermissionsSupported(provider, executable));
  } else {
    const approval = permissionMode === "confirm" ? codexConfirmPolicy(cliHelpText(provider, executable)) : permissionMode;
    args.push("--sandbox", "workspace-write", "--ask-for-approval", approval);
  }
  if (taskMode) args.push("exec", "--color", "never", "--skip-git-repo-check");
  pushPrompt(args, initialPrompt);
  return args;
}

// `--model` and a first message (always the last argument), the same for
// Codex and Claude.
function pushModel(args, model) {
  if (typeof model === "string" && model.trim()) {
    if (!isValidModel(model)) throw new TerminalError("invalid_model", "Model name contains unsupported characters");
    args.push("--model", model.trim());
  }
}
function pushPrompt(args, initialPrompt) {
  if (typeof initialPrompt === "string" && initialPrompt.trim()) {
    if (initialPrompt.length > MAX_PROMPT_LENGTH) throw new TerminalError("invalid_prompt", `Initial prompt must be at most ${MAX_PROMPT_LENGTH} characters`);
    // A prompt starting with "-" would otherwise be parsed as a CLI option
    // (e.g. Codex `-c key=value` config overrides).
    if (initialPrompt.trim().startsWith("-")) args.push("--");
    args.push(initialPrompt.trim());
  }
}

function createTerminal({ provider, cwd, title, cols = 100, rows = 30, permissionMode = "confirm", launchMode = "new", noAltScreen = provider === "codex", sourceSessionId, model, webSearch = false, initialPrompt, chatMode = false, taskMode = false }) {
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2 || cols > 500 || rows > 300) {
    throw new TerminalError("invalid_size", "terminal cols and rows must be between 2 and 500/300");
  }
  assertTerminalCapacity();
  const executable = resolveExecutable(executableFor(provider), provider);
  const args = buildLaunchArgs(provider, executable, permissionMode, launchMode, noAltScreen, sourceSessionId, model, webSearch, initialPrompt, taskMode);
  const pty = getPty();
  const env = terminalEnvironment();
  // Hook commands are run by a POSIX shell; on Windows the state stays unknown.
  const hookToken = provider === "claude" && process.platform !== "win32" ? crypto.randomBytes(24).toString("base64url") : null;
  if (hookToken) {
    args.unshift("--settings", claudeHookSettings());
    env.PI_WEB_TERMINAL_HOOK_URL = localUrl("/api/terminal-hook");
    env.PI_WEB_TERMINAL_HOOK_TOKEN = hookToken;
  }

  let terminal;
  try {
    terminal = pty.spawn(executable, args, { name: "xterm-256color", cols, rows, cwd, env });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/ENOENT|not found/i.test(message)) throw new TerminalError("cli_missing", `${provider} CLI was not found on PATH`);
    throw new TerminalError("spawn_failed", `Unable to start ${provider}: ${message}`);
  }

  const defaultTitle = provider === "shell" ? `Terminal ${[...state.sessions.values()].filter((item) => item.provider === "shell" && item.cwd === cwd).length + 1}` : `${provider} terminal`;
  const session = {
    id: crypto.randomUUID(), provider, title: typeof title === "string" && title.trim() ? title.trim().slice(0, 80) : defaultTitle, cwd, pid: terminal.pid, permissionMode, launchMode, noAltScreen, sourceSessionId, model, webSearch, initialPrompt, chatMode, taskMode, cols, rows,
    state: "running", createdAt: new Date().toISOString(), endedAt: null, exitCode: null, signal: null,
    terminal, chunks: [], bufferBytes: 0, truncated: false, subscribers: new Set(), history: [], pendingInput: "",
    // A new Claude waits for its first message unless it was given one; Codex reports through its title.
    activity: hookToken ? (typeof initialPrompt === "string" && initialPrompt.trim() ? "working" : "waiting") : null, hookToken, titleTail: "",
  };
  state.sessions.set(session.id, session);
  if (launchMode === "resume") noteHere(sourceSessionId);
  attachProjectRoot(session, cwd);
  workspaceStatus.notify("terminals");
  terminal.onData((data) => appendOutput(session, data));
  terminal.onExit(({ exitCode, signal }) => {
    // What it wrote is the user's, also after a restart, when no terminal is left to ask.
    if (provider === "codex" && launchMode !== "resume") {
      try { for (const id of require("./codex-sessions.cjs").threadsStartedIn(cwd, Date.parse(session.createdAt), Date.now())) noteHere(id); }
      catch (error) { console.warn(`[pi-web] Codex sessions of a terminal could not be noted: ${error.message}`); }
    }
    if (session.stopKillTimer) {
      // The pty's main process exited, but a child it spawned can still be
      // holding the process group open. Probe the group before canceling the
      // force-kill timer: only ESRCH (nothing left at all) cancels it, so a
      // surviving group still gets SIGKILL'd once the grace period elapses.
      let groupGone = true;
      if (session.state === "stopped" && session.pid > 0) {
        try { process.kill(-session.pid, 0); groupGone = false; } catch (error) { if (error?.code !== "ESRCH") groupGone = false; }
      }
      if (groupGone) {
        clearTimeout(session.stopKillTimer);
        session.stopKillTimer = null;
      }
    }
    session.state = session.state === "stopped" ? "stopped" : "ended";
    session.exitCode = exitCode;
    session.signal = signal;
    session.endedAt = new Date().toISOString();
    session.terminal = null;
    const lastActivity = session.activity;
    session.activity = null;
    session.hookToken = null;
    for (const subscriber of session.subscribers) {
      try { subscriber(null); } catch { /* ignore */ }
    }
    workspaceStatus.notify("terminals");
    recordExit(session, lastActivity);
  });
  return publicSession(session);
}

// A terminal the user stopped, or a shell they exited normally, needs no
// notice; a project task ("Task: <script>") that finished does. A Claude or
// Codex CLI quit from its prompt has either reported its last turn already or
// never ran one.
function recordExit(session, lastActivity) {
  if (session.state === "stopped") return;
  const failed = (session.exitCode ?? 0) !== 0 || Boolean(session.signal);
  if (!failed && session.provider === "shell" && !session.title?.startsWith("Task: ")) return;
  if (!failed && lastActivity === "waiting") return;
  notifications.add({
    kind: "terminal",
    event: failed ? "failed" : "completed",
    targetId: session.id,
    cwd: session.cwd,
    title: session.title,
    projectRoot: session.projectRoot,
    ...(failed ? { detail: session.signal && !session.exitCode ? `Killed by signal ${session.signal}` : `Exited with code ${session.exitCode}` } : {}),
  });
}

function lookup(id) {
  const session = state.sessions.get(id);
  if (!session) throw new TerminalError("not_found", "terminal session not found");
  return session;
}

function listTerminals(cwd) {
  return [...state.sessions.values()]
    .filter((session) => !cwd || session.cwd === cwd)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map(publicSession);
}

function terminalStats(cwd) {
  const all = [...state.sessions.values()];
  const workspace = cwd ? all.filter((session) => session.cwd === cwd) : all;
  const summarize = (sessions) => ({
    running: sessions.filter((session) => session.state === "running").length,
    records: sessions.length,
    bufferBytes: sessions.reduce((total, session) => total + (session.bufferBytes || 0), 0),
  });
  return { global: summarize(all), workspace: summarize(workspace), limits: { running: MAX_RUNNING_TERMINALS, records: MAX_TERMINAL_RECORDS } };
}

function getTerminal(id) { return publicSession(lookup(id)); }
function renameTerminal(id, title) { const session = lookup(id); if (typeof title !== "string" || !title.trim()) throw new TerminalError("invalid_title", "terminal title is required"); session.title = title.trim().slice(0, 80); workspaceStatus.notify("terminals"); return publicSession(session); }
function getBuffer(id) { const session = lookup(id); return { data: Buffer.concat(session.chunks), truncated: session.truncated, state: session.state }; }
// A `resume` terminal writes to its source session; a `fork` terminal writes
// to a new session and only reads the source. Codex and Claude session ids are
// both UUIDs, so one lookup serves both catalogs.
function writesSession(session, sessionId) {
  return (session.provider === "codex" || session.provider === "claude") && session.state === "running" && session.launchMode === "resume" && session.sourceSessionId === sessionId;
}
function runtimeForSession(sourceSessionId) {
  const session = [...state.sessions.values()].find((candidate) => writesSession(candidate, sourceSessionId));
  return session ? { owner: "terminal", state: "running", terminalId: session.id } : null;
}

function inputTerminal(id, data) {
  const session = lookup(id);
  if (session.state !== "running" || !session.terminal) throw new TerminalError("not_running", "terminal session has ended");
  const value = Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
  if (Buffer.byteLength(value) > 64 * 1024) throw new TerminalError("input_too_large", "terminal input is limited to 64 KiB");
  recordTerminalInput(session, value);
  if (session.provider === "claude" || session.provider === "codex") trackAgentInput(session, value);
  session.terminal.write(value);
}

function resizeTerminal(id, cols, rows) {
  const session = lookup(id);
  if (session.state !== "running" || !session.terminal) throw new TerminalError("not_running", "terminal session has ended");
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2 || cols > 500 || rows > 300) {
    throw new TerminalError("invalid_size", "terminal cols and rows must be between 2 and 500/300");
  }
  session.cols = cols;
  session.rows = rows;
  session.terminal.resize(cols, rows);
  workspaceStatus.notify("terminals", { throttled: true });
}

function stopTerminal(id) {
  const session = lookup(id);
  if (session.state !== "running" || !session.terminal) return publicSession(session);
  session.state = "stopped";
  workspaceStatus.notify("terminals");
  const pid = session.pid;
  try {
    if (process.platform !== "win32" && pid > 0) process.kill(-pid, "SIGTERM");
  } catch { /* pty.kill is the portable fallback */ }
  try { session.terminal.kill(); } catch { /* process already exited */ }
  // Some CLIs (or a shell child they spawn) ignore SIGTERM/SIGHUP; force the
  // process group if it's still alive after a grace period, so it can't
  // outlive its terminal record. `onExit` only clears `stopKillTimer` once a
  // probe confirms the whole group is gone (ESRCH), so a lingering child
  // still gets SIGKILL'd here even after the main pty process (and possibly
  // the terminal record itself) is gone.
  if (process.platform !== "win32" && pid > 0) {
    session.stopKillTimer = setTimeout(() => {
      session.stopKillTimer = null;
      try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
    }, STOP_SIGKILL_DELAY_MS);
    session.stopKillTimer.unref?.();
  }
  return publicSession(session);
}

function removeTerminal(id) {
  const session = lookup(id);
  if (session.state === "running") throw new TerminalError("still_running", "stop the terminal before removing its record");
  session.subscribers.clear();
  state.sessions.delete(id);
  workspaceStatus.notify("terminals");
  return publicSession(session);
}

function clearEndedTerminals({ cwd, provider } = {}) {
  const removedIds = [];
  for (const [id, session] of state.sessions) {
    if (session.state === "running" || (cwd && session.cwd !== cwd) || (provider && session.provider !== provider)) continue;
    session.subscribers.clear();
    state.sessions.delete(id);
    removedIds.push(id);
  }
  if (removedIds.length > 0) workspaceStatus.notify("terminals");
  return removedIds;
}

function stopTerminalsForSession(sourceSessionId) {
  for (const session of state.sessions.values()) {
    if (writesSession(session, sourceSessionId)) {
      stopTerminal(session.id);
    }
  }
}

// Codex terminals whose session is unknown (`new`, `resume-last`, `fork`)
// may be writing any session in their directory.
function isUnknownCodexWriter(session, cwd) {
  return session.provider === "codex" && session.state === "running" && session.launchMode !== "resume" && session.cwd === cwd;
}
function unknownCodexTerminals(cwd) {
  return [...state.sessions.values()].filter((session) => isUnknownCodexWriter(session, cwd)).map(publicSession);
}
/** Whether a Codex ran in a terminal of this folder at that time; which session it wrote, it does not say. */
function codexTerminalAt(cwd, time) {
  return [...state.sessions.values()].some((session) => session.provider === "codex" && session.cwd === cwd
    && Date.parse(session.createdAt) <= time && (!session.endedAt || time <= Date.parse(session.endedAt)));
}
async function interruptAndStopTerminalsForSession(sourceSessionId, { cwd } = {}) {
  const matching = [...state.sessions.values()].filter((session) => writesSession(session, sourceSessionId) || (cwd && isUnknownCodexWriter(session, cwd)));
  if (!matching.length) return false;
  // Let Codex cancel and persist an approval/current turn before termination.
  for (const session of matching) {
    try { session.terminal?.write("\x03"); } catch { /* terminal may already be exiting */ }
  }
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  for (const session of matching) {
    try { stopTerminal(session.id); } catch { /* best-effort takeover */ }
  }
  return true;
}

function subscribeTerminal(id, callback) {
  const session = lookup(id);
  session.subscribers.add(callback);
  return () => session.subscribers.delete(callback);
}

function snapshotAndSubscribeTerminal(id, callback) {
  const session = lookup(id);
  // Register first. JavaScript cannot interleave a PTY callback between this
  // subscription and the synchronous snapshot below, so every byte is either
  // present in the snapshot or delivered to the subscriber.
  session.subscribers.add(callback);
  return {
    snapshot: { data: Buffer.concat(session.chunks), truncated: session.truncated, state: session.state },
    unsubscribe: () => session.subscribers.delete(callback),
  };
}

// Stops every running terminal and returns a Promise that resolves once each
// stopped terminal's process group is confirmed gone, or after
// STOP_SIGKILL_DELAY_MS — at which point any survivor is force-killed here
// too, so the server process doesn't exit while an orphan is still starting
// up its own grace period.
function shutdownTerminals() {
  const pending = [];
  for (const session of state.sessions.values()) {
    const wasRunning = session.state === "running" && Boolean(session.terminal);
    try { stopTerminal(session.id); } catch { /* best effort */ }
    if (!wasRunning) continue;
    const pid = session.pid;
    pending.push(new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe();
        resolve();
      };
      const unsubscribe = subscribeTerminal(session.id, (chunk) => {
        // Only settle here if the exit handler's own probe already confirmed
        // the process group is gone; otherwise the backstop below waits for
        // it (and force-kills it) before resolving.
        if (chunk === null && !session.stopKillTimer) finish();
      });
      // Not unref'd: once the server closes, a surviving process group holds
      // no Node handle, so an unref'd timer would let the process exit before
      // the SIGKILL. The server's own forced-exit timer caps the wait.
      const timer = setTimeout(() => {
        if (process.platform !== "win32" && pid > 0) {
          try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
        }
        finish();
      }, STOP_SIGKILL_DELAY_MS);
    }));
  }
  return Promise.all(pending).then(() => {});
}

module.exports = { TerminalError, terminalEnvironment, createTerminal, listTerminals, terminalStats, getTerminal, renameTerminal, getBuffer, runtimeForSession, inputTerminal, resizeTerminal, stopTerminal, removeTerminal, clearEndedTerminals, stopTerminalsForSession, interruptAndStopTerminalsForSession, unknownCodexTerminals, codexTerminalAt, reportHookActivity, subscribeTerminal, snapshotAndSubscribeTerminal, shutdownTerminals, STOP_SIGKILL_DELAY_MS };

workspaceStatus.registerProvider("terminals", () => ({ terminals: listTerminals(), limits: terminalStats().limits }));
