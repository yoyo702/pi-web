// Shell commands a Bot's projects configure: checks, which run after write work and end, and services,
// which stay up for tests across projects. Each runs in a process group of its own, so stopping it also
// stops what it started. Configured by the user, or proposed by the Bot and confirmed by the user.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { get as httpGet } from "node:http";
import { get as httpsGet } from "node:https";
import { conflict } from "./http-error";
import type { BotCheck, BotServiceConfig, BotServiceState, BotServiceView } from "./bot-types";

const CHECK_TIMEOUT = 15 * 60_000;
const READY_TIMEOUT = 3 * 60_000;
const SERVICE_MAX = 6 * 3_600_000;
const LOG_BYTES = 64 * 1024;
const TAIL = 4_000;

/** Colours and cursor movement only cost the reader. */
const plain = (value: string) => value.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r(?!\n)/g, "\n");

function start(command: string, cwd: string): { child: ChildProcess; log(): string; exited: Promise<number | null>; kill(): Promise<void> } {
  const windows = process.platform === "win32";
  const child = spawn(command, { cwd, shell: true, detached: !windows, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1", FORCE_COLOR: "0" } });
  const { runs } = processes();
  runs.add(child);
  let output = "", over = false;
  const add = (chunk: Buffer) => { output = (output + chunk.toString("utf8")).slice(-LOG_BYTES); };
  child.stdout!.on("data", add); child.stderr!.on("data", add);
  const exited = new Promise<number | null>((resolve) => {
    const end = (code: number | null) => { over = true; runs.delete(child); resolve(code); };
    child.once("error", (error) => { add(Buffer.from(`\n${error.message}`)); end(null); });
    child.once("close", end);
    // Something that left the process group can still hold the output, and nothing here ends that.
    child.once("exit", (code) => { setTimeout(() => { if (over) return; child.stdout!.destroy(); child.stderr!.destroy(); end(code); }, 2000).unref(); });
  });
  const signal = (name: NodeJS.Signals) => { try { if (windows || !child.pid) child.kill(name); else process.kill(-child.pid, name); } catch { /* Already gone. */ } };
  // What the command left running keeps its output open, and would keep a check from ever ending.
  child.once("exit", () => { setTimeout(() => { if (!over) signal("SIGKILL"); }, 1000).unref(); });
  return { child, log: () => plain(output), exited, async kill() {
    if (over) return;
    signal("SIGTERM");
    const timer = setTimeout(() => signal("SIGKILL"), 5000);
    await exited;
    clearTimeout(timer);
  } };
}

/** Runs the checks one after another and stops at the first that fails. */
export async function runChecks(commands: string[], cwd: string, signal: AbortSignal, timeoutMs = CHECK_TIMEOUT, output?: (text: string) => void): Promise<BotCheck[]> {
  const results: BotCheck[] = [];
  for (const command of commands) {
    if (signal.aborted) break;
    const began = Date.now(), run = start(command, cwd);
    let ended = "";
    const stop = (why: string) => { ended = why; void run.kill(); };
    const abort = () => stop("已停止"), timer = setTimeout(() => stop(`超过 ${Math.round(timeoutMs / 60_000)} 分钟，已停止`), timeoutMs);
    signal.addEventListener("abort", abort, { once: true });
    const code = await run.exited;
    clearTimeout(timer); signal.removeEventListener("abort", abort);
    const ok = code === 0 && !ended;
    output?.(run.log().trim().slice(-TAIL));
    results.push({ command, ok, seconds: Math.round((Date.now() - began) / 1000), ...(ok ? {} : { output: `${run.log().trim().slice(-TAIL)}${ended ? `\n${ended}` : `\n退出码 ${code ?? "未知"}`}`.trim() }) });
    if (!ok) break;
  }
  return results;
}

type Started = { service: BotServiceView; log: string };
type Service = BotServiceView & { run?: ReturnType<typeof start>; timer?: ReturnType<typeof setTimeout>; started?: Promise<Started> };
declare global { var __tianforgeBotProcesses: { services: Map<string, Service>; /** Checks too, and services that are being stopped. */ runs: Set<ChildProcess> } | undefined }
function processes() {
  if (!globalThis.__tianforgeBotProcesses) {
    const all = globalThis.__tianforgeBotProcesses = { services: new Map(), runs: new Set() };
    // Whatever is left when the server ends would go on without it.
    process.once("exit", () => { for (const { pid } of all.runs) if (pid) try { process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL"); } catch { /* Gone. */ } });
  }
  return globalThis.__tianforgeBotProcesses;
}
const services = () => processes().services;
/** Without the process, timer and promise, which do not serialize. */
const view = (service: Service): BotServiceView => ({ ...service, run: undefined, timer: undefined, started: undefined } as BotServiceView);

/** Whether anything answers at `url`; its status does not matter, only that a server is there. */
export function answers(url: string, timeoutMs = 3000): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const request = (url.startsWith("https:") ? httpsGet : httpGet)(url, { timeout: timeoutMs, ...(url.startsWith("https:") ? { rejectUnauthorized: false } : {}) }, (response) => { response.resume(); resolve((response.statusCode ?? 500) < 500); });
      request.on("timeout", () => request.destroy());
      request.on("error", () => resolve(false));
    } catch { resolve(false); }
  });
}

export const listServices = (botId?: string): BotServiceView[] => [...services().values()].filter((service) => !botId || service.botId === botId).map(view);
export const serviceLog = (id: string): string => services().get(id)?.run?.log().slice(-TAIL * 2) ?? "";

export async function stopService(id: string): Promise<void> {
  const service = services().get(id);
  if (!service) return;
  services().delete(id);
  clearTimeout(service.timer);
  await service.run?.kill();
}
export const stopServices = (keep: (service: BotServiceView) => boolean = () => false): Promise<unknown> =>
  Promise.all([...services().values()].filter((service) => !keep(service)).map(({ id }) => stopService(id)));

/**
 * Starts a service and waits until it answers. One that already answers before is the user's own (or another
 * Bot's): it is used as it is, reported as "external" and never stopped from here.
 */
export async function startService(input: Pick<BotServiceView, "botId" | "projectRoot" | "projectLabel" | "workId"> & { config: BotServiceConfig; cwd: string; changed(): void; readyTimeoutMs?: number }): Promise<Started> {
  const { config } = input;
  const base = { botId: input.botId, projectRoot: input.projectRoot, projectLabel: input.projectLabel, name: config.name, ...(config.url ? { url: config.url } : {}), ...(input.workId ? { workId: input.workId } : {}), startedAt: Date.now() };
  for (const other of services().values()) {
    if (other.projectRoot === input.projectRoot && other.name === config.name && (other.state === "ready" || other.state === "starting")) {
      if (other.workId === input.workId) return other.state === "starting" && other.started ? other.started : { service: view(other), log: serviceLog(other.id) };
      throw conflict(`「${config.name}」已经从另一个目录启动了：先停掉它，再从这里启动`);
    }
  }
  // Listed before anything is awaited, so that a second start at the same time finds it.
  const service: Service = { ...base, id: `s-${randomBytes(3).toString("hex")}`, state: "starting" };
  services().set(service.id, service);
  return service.started = bringUp(service, input).catch((error) => { services().delete(service.id); throw error; });
}

async function bringUp(service: Service, { config, cwd, changed, readyTimeoutMs = READY_TIMEOUT }: { config: BotServiceConfig; cwd: string; changed(): void; readyTimeoutMs?: number }): Promise<Started> {
  if (config.url && await answers(config.url)) { services().delete(service.id); return { service: { ...view(service), id: "external", state: "external" }, log: "" }; }
  if (services().get(service.id) !== service) throw conflict("它在启动前就被停止了");
  const run = service.run = start(config.command, cwd);
  service.timer = setTimeout(() => { void stopService(service.id).then(changed); }, SERVICE_MAX);
  service.timer.unref?.();
  changed();
  const set = (state: BotServiceState) => { if (service.state !== state) { service.state = state; changed(); } };
  let gone = false;
  void run.exited.then(() => { gone = true; set(service.state === "ready" ? "exited" : "failed"); });
  const deadline = Date.now() + readyTimeoutMs;
  // Without an address, a process that is still there after a moment counts as up.
  if (!config.url) await Promise.race([run.exited, new Promise((resolve) => setTimeout(resolve, 3000))]);
  else while (!gone && Date.now() < deadline && !await answers(config.url)) await new Promise((resolve) => setTimeout(resolve, 500));
  if (!gone && (!config.url || Date.now() < deadline)) set("ready");
  else { set("failed"); if (!gone) await run.kill(); }
  return { service: view(service), log: serviceLog(service.id) };
}
