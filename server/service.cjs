/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
/** TianForge as a background service of this macOS user: a launchd agent that starts at login and after a crash. */
const fs = require("node:fs");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline/promises");
const { execFileSync, spawnSync } = require("node:child_process");
const { currentBuild, ensureProductionBuild } = require("./production-build.cjs");
const { DEFAULT_PORT, PRODUCT_NAME } = require("./production-launch.cjs");
const { localPassword } = require("./https-setup.cjs");

const COMMANDS = new Set(["install", "start", "status", "logs", "restart", "stop", "uninstall"]);
const MAX_LOG_BYTES = 10 * 1024 * 1024;
const ENV_MARK = "__TIANFORGE_ENV__";
// About the shell that was asked, or this service's own.
const SHELL_ONLY = /^(?:_|SHLVL|PWD|OLDPWD|PORT|XPC_.*|TERM_SESSION_ID)$/;

class ServiceError extends Error {}

function servicePaths(port = process.env.PORT || DEFAULT_PORT, home = os.homedir()) {
  const suffix = port === DEFAULT_PORT ? "" : `.${port}`;
  const label = `com.tianforge.server${suffix}`;
  return { port, label, plist: path.join(home, "Library", "LaunchAgents", `${label}.plist`), log: path.join(home, "Library", "Logs", PRODUCT_NAME, `server${suffix}.log`) };
}

/** What a new terminal window would have. Read at every start and written nowhere, as it holds keys. */
function loginEnvironment({ shell = process.env.SHELL || os.userInfo().shell || "/bin/zsh", node = process.execPath, timeout = 15_000 } = {}) {
  const script = `'${node.replaceAll("'", "'\\''")}' -e 'process.stdout.write("${ENV_MARK}"+JSON.stringify(process.env)+"${ENV_MARK}")'`;
  const { stdout } = spawnSync(shell, ["-ilc", script], { encoding: "utf8", timeout, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 * 1024 * 1024 });
  try { return Object.fromEntries(Object.entries(JSON.parse(stdout.split(ENV_MARK)[1])).filter(([name]) => !SHELL_ONLY.test(name))); } catch {
    console.warn(`The settings of ${shell} could not be read. Commands and keys set there are missing.`);
    return {};
  }
}

/** The path that stays valid when Homebrew updates Node, whose real one names the version. */
function stableNode(execPath = process.execPath, searchPath = process.env.PATH || "") {
  const real = fs.realpathSync(execPath);
  for (const directory of searchPath.split(path.delimiter)) {
    const candidate = path.join(directory, "node");
    try { if (path.isAbsolute(candidate) && fs.realpathSync(candidate) === real) return candidate; } catch { /* not there */ }
  }
  return execPath;
}

const escapeXml = (text) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
function toPlist(value) {
  if (typeof value === "boolean") return value ? "<true/>" : "<false/>";
  if (typeof value === "number") return `<integer>${value}</integer>`;
  if (typeof value === "string") return `<string>${escapeXml(value)}</string>`;
  if (Array.isArray(value)) return `<array>${value.map(toPlist).join("")}</array>`;
  return `<dict>\n${Object.entries(value).map(([key, item]) => `<key>${escapeXml(key)}</key>${toPlist(item)}`).join("\n")}\n</dict>`;
}

function serviceDefinition(root, { label, port, log }, { node = stableNode(), home = os.homedir(), userHome = os.userInfo().homedir } = {}) {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">${toPlist({
    Label: label,
    ProgramArguments: [node, path.join(root, "server", "service-run.cjs")],
    WorkingDirectory: root,
    EnvironmentVariables: { PORT: port, ...(home !== userHome && { HOME: home }) },
    RunAtLoad: true,
    // After a crash or a forced quit, but not after it was asked to end.
    KeepAlive: { SuccessfulExit: false },
    ThrottleInterval: 10,
    ExitTimeOut: 20,
    ProcessType: "Interactive",
    // launchd's default of 256 is too few for file watchers and terminals.
    SoftResourceLimits: { NumberOfFiles: 65536 },
    StandardOutPath: log,
    StandardErrorPath: log,
  })}</plist>\n`;
}

const target = (label) => `gui/${process.getuid()}/${label}`;
const launchctl = (...args) => spawnSync("launchctl", args, { encoding: "utf8" });
const isLoaded = (label) => launchctl("print", target(label)).status === 0;

function serverPid(port) {
  const { stdout } = spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" });
  return Number(stdout?.trim().split("\n")[0]) || null;
}

/** `{ pid, name, parent, elapsed, memoryMb }` of the process at the port, or null. */
function serverProcess(port) {
  const pid = serverPid(port);
  if (!pid) return null;
  const { stdout } = spawnSync("ps", ["-o", "ppid=,etime=,rss=,ucomm=", "-p", String(pid)], { encoding: "utf8" });
  const [parent, elapsed, rss, ...name] = stdout.trim().split(/\s+/);
  return { pid, parent: Number(parent), elapsed, memoryMb: Math.round(Number(rss) / 1024), name: name.join(" ") };
}

function servicePid(label) {
  return Number(/^\s*pid = (\d+)/m.exec(launchctl("print", target(label)).stdout || "")?.[1]) || null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits for the server to answer, and says why if it does not. */
async function waitUntilReady({ port, log }, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await request(port, "GET", "/api/auth/session").then(({ status }) => status === 200, () => false)) return;
    await sleep(300);
  }
  throw new ServiceError(`TianForge did not start within ${timeoutMs / 1000} seconds. See ${log}`);
}

/** Only to this computer, whose own certificate is not checked. */
function request(port, method, route, { body, cookie } = {}) {
  return new Promise((resolve, reject) => {
    const origin = `https://127.0.0.1:${port}`;
    const call = https.request(origin + route, { method, rejectUnauthorized: false, timeout: 5000, headers: { Origin: origin, "Content-Type": "application/json", ...(cookie && { Cookie: cookie }) } }, (response) => {
      let text = "";
      response.setEncoding("utf8").on("data", (chunk) => { text += chunk; }).on("error", reject).on("end", () => resolve({ status: response.statusCode, text, cookie: response.headers["set-cookie"]?.[0].split(";")[0] }));
    });
    call.on("timeout", () => call.destroy(new Error("timeout"))).on("error", reject).end(body && JSON.stringify(body));
  });
}

/** What stopping the server would end, in words. */
function openWork(messages) {
  const byType = Object.fromEntries(messages.map((message) => [message.type, message]));
  const runtimes = [...byType.codex_runtimes?.runtimes ?? [], ...byType.claude_runtimes?.runtimes ?? []];
  const tasks = (byType.running?.runningSessionIds?.length ?? 0) + runtimes.filter(({ state }) => state === "running" || state === "approval").length;
  const terminals = (byType.terminals?.terminals ?? []).filter(({ state }) => state === "running").length;
  return [tasks && `${tasks} running agent ${tasks === 1 ? "task" : "tasks"}`, terminals && `${terminals} open ${terminals === 1 ? "terminal" : "terminals"}`].filter(Boolean).join(" and ");
}

async function findOpenWork(port) {
  let cookie;
  try {
    ({ cookie } = await request(port, "POST", "/api/auth/login", { body: { password: localPassword() } }));
    const { status, text } = await request(port, "GET", "/api/agent/running", { cookie });
    if (status !== 200) throw new Error(`HTTP ${status}`);
    return openWork(JSON.parse(text).messages);
  } catch { return "work that could not be checked"; } finally {
    if (cookie) await request(port, "POST", "/api/auth/logout", { cookie }).catch(() => {});
  }
}

async function confirmStop({ port }, force) {
  if (force || !serverPid(port)) return;
  const work = await findOpenWork(port);
  if (!work) return;
  if (!process.stdin.isTTY) throw new ServiceError(`This would end ${work}. Use --force to do it anyway.`);
  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await prompt.question(`This ends ${work}. Continue? [y/N] `);
  prompt.close();
  if (!/^y(es)?$/i.test(answer.trim())) throw new ServiceError("Nothing was changed.");
}

async function unload({ label, port }) {
  if (!isLoaded(label)) return;
  launchctl("bootout", target(label));
  for (let i = 0; i < 100 && (isLoaded(label) || serverPid(port)); i++) await sleep(250);
  if (isLoaded(label)) throw new ServiceError("TianForge did not stop. Try again in a moment.");
}

async function load(service) {
  let result;
  // launchd refuses for a moment after the service was stopped.
  for (let i = 0; i < 10; i++) {
    result = launchctl("bootstrap", `gui/${process.getuid()}`, service.plist);
    if (result.status === 0 || isLoaded(service.label)) return waitUntilReady(service);
    await sleep(500);
  }
  throw new ServiceError(`launchd did not accept the service: ${result.stderr.trim()}`);
}

function assertPortIsOurs({ label, port }) {
  const running = serverProcess(port);
  if (running && running.parent !== servicePid(label)) throw new ServiceError(`Port ${port} is used by another process (${running.name}, PID ${running.pid}). If it is TianForge or pi-web started in a terminal, stop it there with Ctrl+C first.`);
}

function writeDefinition(root, service) {
  fs.mkdirSync(path.dirname(service.plist), { recursive: true });
  fs.mkdirSync(path.dirname(service.log), { recursive: true });
  fs.writeFileSync(service.plist, serviceDefinition(root, service), { mode: 0o644 });
}

/** Puts `tianforge` where the user's shell finds it. */
function linkCommand(root, home = os.homedir(), searchPath = process.env.PATH || "") {
  const directory = path.join(home, ".local", "bin");
  const link = path.join(directory, "tianforge");
  const command = path.join(root, "bin", "tianforge.js");
  if (!searchPath.split(path.delimiter).includes(directory)) return null;
  const existing = fs.lstatSync(link, { throwIfNoEntry: false });
  if (existing && !(existing.isSymbolicLink() && fs.readlinkSync(link).endsWith("/bin/tianforge.js"))) return null;
  fs.mkdirSync(directory, { recursive: true });
  fs.rmSync(link, { force: true });
  fs.symlinkSync(command, link);
  return link;
}

function printStatus(service) {
  const { label, port, log, plist } = service;
  const running = serverProcess(port);
  const isOurs = Boolean(running) && running.parent === servicePid(label);
  console.log(`${PRODUCT_NAME}      ${isOurs ? "running" : running ? "not running as a service" : isLoaded(label) ? "not running, see the log" : "stopped"}`);
  if (running) console.log(`Process        ${running.name}, PID ${running.pid}\nMemory         ${running.memoryMb} MB\nRunning for    ${running.elapsed}\nAddress        https://127.0.0.1:${port}`);
  if (running && !isOurs) console.log("               started by hand, not by the service");
  console.log(`At login       ${fs.existsSync(plist) ? "starts by itself" : "does not start"}\nLog            ${log}`);
}

async function runService(command, args, root) {
  if (process.platform !== "darwin") throw new ServiceError("The background service is only available on macOS. Use `npm run start:https`, or a systemd unit on Linux.");
  const service = servicePaths();
  const force = args.includes("--force");
  const isInstalled = fs.existsSync(service.plist);
  if (!isInstalled && ["start", "restart", "stop"].includes(command)) throw new ServiceError("The service is not installed. Run `tianforge install`.");
  switch (command) {
    case "install":
    case "start":
    case "restart": {
      assertPortIsOurs(service);
      if (command === "start" && serverPid(service.port)) break;
      // Asked before the build: a new one that is not started would leave the next build no free place.
      await confirmStop(service, force);
      if (command !== "start" || !currentBuild(root)) ensureProductionBuild(root);
      await unload(service);
      writeDefinition(root, service);
      if (command === "install") {
        const link = linkCommand(root);
        console.log(link ? `The command tianforge is at ${link}` : "Use `npm run service <command>`: ~/.local/bin is not in your PATH, or has another tianforge.");
      }
      await load(service);
      break;
    }
    case "stop":
      await confirmStop(service, force);
      await unload(service);
      console.log("TianForge is stopped until the next login or `tianforge start`.");
      return;
    case "uninstall": {
      if (servicePid(service.label)) await confirmStop(service, force);
      await unload(service);
      fs.rmSync(service.plist, { force: true });
      console.log("TianForge no longer starts at login. Your data was not changed.");
      return;
    }
    case "logs":
      if (!fs.existsSync(service.log)) throw new ServiceError("There is no log yet.");
      execFileSync("tail", ["-n", "100", "-F", service.log], { stdio: "inherit" });
      return;
  }
  printStatus(service);
}

/** Keeps one former log. launchd appends, so the file can be emptied in place. */
function trimLog(log, limit = MAX_LOG_BYTES) {
  if ((fs.statSync(log, { throwIfNoEntry: false })?.size ?? 0) <= limit) return;
  fs.copyFileSync(log, `${log}.1`);
  fs.truncateSync(log);
}

module.exports = { COMMANDS, ServiceError, linkCommand, loginEnvironment, openWork, runService, serviceDefinition, servicePaths, stableNode, trimLog };
