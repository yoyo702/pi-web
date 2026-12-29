// Bots on disk, one folder each under ~/.tianforge/bots (TIANFORGE_BOTS_DIR; tests and e2e always set it):
//   <id>/bot.json     settings and grants
//   <id>/AGENTS.md    the role; Pi reads it for the chats below, as an instruction file of a parent folder
//   <id>/work.json    the ledger of work it handed out
//   <id>/memory/*.md  one fact per file, first line "# title"
//   <id>/workspace/   the folder its chats run in, and the only one their edit tools may write to
// The Bot's own settings lie outside workspace/, so it cannot raise its grants by editing a file.
// Single process: only this server reads and writes these files.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, relative, sep } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { badRequest, conflict, notFound } from "./http-error";
import { BOT_COLORS, BOT_ENGINES, BOT_HANDLE, BOT_LIMITS, BOT_WORK_ENDED, DEFAULT_BOT_LIMITS, DEFAULT_BOT_WORKERS, sameGrant, type Bot, type BotAgent, type BotAvatar, type BotEngine, type BotHandoff, type BotGrant, type BotMachine, type BotMemory, type BotModel, type BotSchedule, type BotServiceConfig, type BotWorker, type BotTiming, type BotView, type BotWork } from "./bot-types";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const scheduleTime = () => require("../server/task-schedule-time.cjs") as { normalizeTiming(input: unknown, now: number): BotTiming; nextTime(timing: BotTiming, after: number, previous?: string | null): string | null };

const BOT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MEMORY_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const botsRoot = (): string => process.env.TIANFORGE_BOTS_DIR || join(homedir(), ".tianforge", "bots");
export const botWakesFile = (): string => join(botsRoot(), "wakes.json");
const botDir = (id: string): string => {
  if (!BOT_ID.test(id)) throw badRequest("Invalid Bot id");
  return join(botsRoot(), id);
};
export const botWorkspace = (id: string): string => join(botDir(id), "workspace");
/** What a running Claude process of the Bot was started with; it holds the token of its tools. */
const launchDir = (id: string) => join(botDir(id), "launch");
export function writeLaunchFile(id: string, name: string, content: string): string {
  mkdirSync(launchDir(id), { recursive: true, mode: 0o700 });
  const file = join(launchDir(id), name);
  writePrivate(file, content);
  return file;
}
/** Left behind when the server was killed. */
export function clearLaunchFiles(): void { for (const { id } of listBots()) rmSync(launchDir(id), { recursive: true, force: true }); }

/** The Bot whose workspace `cwd` is or lies in, by path alone; null for every other folder. */
export function botIdOfCwd(cwd: string | null | undefined): string | null {
  if (!cwd) return null;
  const roots = [normalize(botsRoot())];
  try { roots.push(realpathSync(botsRoot())); } catch { /* No Bot yet. */ }
  for (const root of roots) {
    const [id, folder] = relative(root, normalize(cwd)).split(sep);
    if (id && folder === "workspace" && BOT_ID.test(id)) return id;
  }
  return null;
}

function writePrivate(target: string, text: string): void {
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, text, { mode: 0o600, flag: "wx" });
    renameSync(temp, target);
  } finally { rmSync(temp, { force: true }); }
}

function readJson(file: string): unknown {
  try { return JSON.parse(readFileSync(file, "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
/** A damaged list starts anew instead of stopping every Bot; the old file stays beside it. */
function readList(file: string): unknown {
  try { return readJson(file); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    const aside = file.replace(/\.json$/, `.damaged-${Date.now()}.json`);
    renameSync(file, aside);
    console.error(`[bots] ${file} was damaged and starts anew; it is kept as ${aside}`);
    return null;
  }
}

const text = (value: unknown, max: number, label: string, required = false): string => {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (required && !trimmed) throw badRequest(`${label} is required`);
  if (trimmed.length > max) throw badRequest(`${label} must be at most ${max} characters`);
  return trimmed;
};
const count = (value: unknown, max: number, label: string): number => {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > max) throw badRequest(`${label} must be between 1 and ${max}`);
  return value as number;
};

function commandsOf(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > BOT_LIMITS.checks) throw badRequest(`A project can have at most ${BOT_LIMITS.checks} checks`);
  return value.map((command) => text(command, BOT_LIMITS.command, "Check command", true));
}

function servicesOf(value: unknown): BotServiceConfig[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > BOT_LIMITS.services) throw badRequest(`A project can have at most ${BOT_LIMITS.services} services`);
  const services = value.map((item: Partial<BotServiceConfig>) => {
    const url = text(item?.url, 500, "Service address");
    if (url && !/^https?:\/\/[^\s]+$/.test(url)) throw badRequest("A service address must start with http:// or https://");
    return { name: text(item?.name, 60, "Service name", true), command: text(item?.command, BOT_LIMITS.command, "Service command", true), ...(url ? { url } : {}) };
  });
  if (new Set(services.map((service) => service.name)).size !== services.length) throw badRequest("Services of a project need different names");
  return services;
}

function schedulesOf(value: unknown, known: BotSchedule[]): BotSchedule[] {
  if (!Array.isArray(value) || value.length > BOT_LIMITS.schedules) throw badRequest(`A Bot can have at most ${BOT_LIMITS.schedules} schedules`);
  const now = Date.now(), { normalizeTiming, nextTime } = scheduleTime();
  return value.map((item: Partial<BotSchedule>) => {
    const before = known.find((schedule) => schedule.id === item?.id), enabled = item?.enabled !== false;
    const past = before?.timing.kind === "once" && JSON.stringify(before.timing) === JSON.stringify(item.timing);
    let timing: BotTiming;
    // A one-time schedule that has run stays as it is.
    try { timing = past ? before!.timing : normalizeTiming(item?.timing, now); } catch (error) { throw badRequest(error instanceof Error ? error.message : String(error)); }
    const same = before && before.enabled && enabled && JSON.stringify(before.timing) === JSON.stringify(timing);
    return { id: before?.id ?? `t-${randomBytes(3).toString("hex")}`, title: text(item?.title, BOT_LIMITS.workTitle, "Schedule title", true), prompt: text(item?.prompt, BOT_LIMITS.prompt, "Schedule message", true),
      timing, enabled, nextAt: same ? before.nextAt : enabled ? nextTime(timing, now) : null, ...(before?.lastAt ? { lastAt: before.lastAt } : {}), ...(before?.lastError ? { lastError: before.lastError } : {}) };
  });
}

export function machineOf(value: unknown): BotMachine {
  const { id, name } = (value ?? {}) as Partial<BotMachine>;
  if (typeof id !== "string" || !/^[\w-]{1,100}$/.test(id)) throw badRequest("Unknown machine");
  return { id, name: text(name, 200, "Name of the machine", true) };
}

function grantsOf(value: unknown): BotGrant[] {
  if (!Array.isArray(value) || value.length > BOT_LIMITS.grants) throw badRequest(`Choose at most ${BOT_LIMITS.grants} projects`);
  const grants = new Map<string, BotGrant>();
  for (const item of value as Partial<BotGrant>[]) {
    const root = typeof item?.projectRoot === "string" ? item.projectRoot : "";
    if (!isAbsolute(root) || root.length > 4096 || root.includes("\0")) throw badRequest("A project needs an absolute path");
    if (item.access !== "read" && item.access !== "write") throw badRequest("Project access must be read or write");
    const machine = item.machine ? machineOf(item.machine) : undefined;
    if (!machine && botIdOfCwd(root)) throw badRequest("A Bot's own folder cannot be one of its projects");
    const projectRoot = normalize(root);
    const checks = commandsOf(item.checks), services = servicesOf(item.services);
    grants.set(`${machine?.id ?? ""} ${projectRoot}`, { ...(machine ? { machine } : {}), projectRoot, label: text(item.label, 200, "Project name") || projectRoot, access: item.access, worktree: item.worktree !== false,
      ...(checks.length ? { checks } : {}), ...(services.length ? { services } : {}) });
  }
  return [...grants.values()];
}

function modelOf(value: unknown): BotModel | null {
  if (value === null || value === undefined) return null;
  const { provider, modelId } = value as Partial<BotModel>;
  return { provider: text(provider, 200, "Model provider", true), modelId: text(modelId, 200, "Model", true) };
}

function agentOf(value: unknown): BotAgent {
  const { engine, model, effort } = (value ?? {}) as Partial<BotAgent>;
  if (!BOT_ENGINES.includes(engine as BotEngine)) throw badRequest("Unknown agent");
  if (effort && !/^[a-z]{2,12}$/.test(effort)) throw badRequest("Unknown effort");
  return { engine: engine!, effort: effort ?? "", model: model && engine !== "pi" ? { provider: "", modelId: text(model.modelId, 200, "Model", true) } : modelOf(model) };
}

function workersOf(value: unknown): BotWorker[] {
  if (!Array.isArray(value) || !value.length || value.length > BOT_LIMITS.workers) throw badRequest(`A Bot needs 1–${BOT_LIMITS.workers} kinds of work`);
  const workers = value.map((item: Partial<BotWorker>): BotWorker => {
    return { ...agentOf(item), id: typeof item.id === "string" && MEMORY_ID.test(item.id) ? item.id : `k-${randomBytes(3).toString("hex")}`, name: text(item.name, BOT_LIMITS.workerName, "Name of the work", true), use: text(item.use, BOT_LIMITS.workerUse, "When to use it") };
  });
  // The Bot picks one by its name.
  if (new Set(workers.map((worker) => worker.name)).size !== workers.length || new Set(workers.map((worker) => worker.id)).size !== workers.length) throw badRequest("Kinds of work need different names");
  return workers;
}

function avatarOf(value: unknown): BotAvatar {
  const { text: letters, color } = (value ?? {}) as Partial<BotAvatar>;
  return { text: [...text(letters, 40, "Avatar")].slice(0, 2).join(""), color: BOT_COLORS.find((item) => item === color) ?? BOT_COLORS[0] };
}

/** Free among the other Bots; a taken or missing one is refused, or counted up when it was only derived from the name. */
function handleOf(value: unknown, own: string, derived = false): string {
  const wanted = text(value, 200, "Handle").toLowerCase().replace(/^@/, ""), taken = new Set(listBots().filter((bot) => bot.id !== own).map((bot) => bot.handle));
  if (derived) {
    const base = wanted.replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+|[-_]+$/g, "").slice(0, 24) || "bot";
    for (let index = 1; ; index++) { const handle = index === 1 ? base : `${base}-${index}`; if (!taken.has(handle)) return handle; }
  }
  if (!BOT_HANDLE.test(wanted)) throw badRequest("A handle has 1–30 lower-case letters, digits, - or _");
  if (taken.has(wanted)) throw conflict(`@${wanted} belongs to another Bot`);
  return wanted;
}

export interface BotInput {
  handle?: unknown; avatar?: unknown; agent?: unknown; notify?: unknown;
  name?: unknown; description?: unknown; role?: unknown; grants?: unknown; workers?: unknown; paused?: unknown;
  approvals?: unknown; schedules?: unknown;
  limits?: { maxConcurrent?: unknown; maxRounds?: unknown; maxMinutes?: unknown; quietMinutes?: unknown };
}

function notifyOf(value: unknown): Bot["notify"] {
  const { waiting, done } = (value ?? {}) as Partial<Bot["notify"]>;
  return { waiting: waiting !== false, done: done !== false };
}

function applied(bot: Bot, input: BotInput): Bot {
  return {
    ...bot,
    ...(input.name !== undefined ? { name: text(input.name, BOT_LIMITS.name, "Name", true) } : {}),
    ...(input.description !== undefined ? { description: text(input.description, BOT_LIMITS.description, "Description") } : {}),
    ...(input.grants !== undefined ? { grants: grantsOf(input.grants) } : {}),
    ...(input.handle !== undefined ? { handle: handleOf(input.handle, bot.id) } : {}),
    ...(input.avatar !== undefined ? { avatar: avatarOf(input.avatar) } : {}),
    ...(input.agent !== undefined ? { agent: agentOf(input.agent) } : {}),
    ...(input.notify !== undefined ? { notify: notifyOf(input.notify) } : {}),
    ...(input.workers !== undefined ? { workers: workersOf(input.workers) } : {}),
    ...(typeof input.paused === "boolean" ? { paused: input.paused } : {}),
    ...(input.limits ? { limits: {
      maxConcurrent: count(input.limits.maxConcurrent ?? bot.limits.maxConcurrent, BOT_LIMITS.concurrentMax, "Work at once"),
      maxRounds: count(input.limits.maxRounds ?? bot.limits.maxRounds, BOT_LIMITS.roundsMax, "Reports in a row"),
      maxMinutes: count(input.limits.maxMinutes ?? bot.limits.maxMinutes, BOT_LIMITS.minutesMax, "Minutes per run"),
      quietMinutes: count(input.limits.quietMinutes ?? bot.limits.quietMinutes, BOT_LIMITS.minutesMax, "Silent minutes"),
    } } : {}),
    ...(input.approvals !== undefined ? { approvals: input.approvals === "auto" ? "auto" as const : "ask" as const } : {}),
    ...(input.schedules !== undefined ? { schedules: schedulesOf(input.schedules, bot.schedules) } : {}),
    updatedAt: Date.now(),
    revision: bot.revision + 1,
  };
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const sessionIndex = () => require("../server/bot-session-index.cjs") as { noteBotSessions(bot: Pick<Bot, "id" | "name">, ids: string[]): void; renameBot(bot: Pick<Bot, "id" | "name">): void };
function saveBot(bot: Bot): void { writePrivate(join(botDir(bot.id), "bot.json"), `${JSON.stringify(bot, null, 2)}\n`); sessionIndex().renameBot(bot); }

export function getBot(id: string): Bot | null {
  if (!BOT_ID.test(id)) return null;
  const bot = readJson(join(botDir(id), "bot.json")) as Bot | null;
  if (bot?.version !== 1 || bot.id !== id || !Array.isArray(bot.grants)) return null;
  // Fields that came later.
  return { ...bot, limits: { ...DEFAULT_BOT_LIMITS, ...bot.limits }, approvals: bot.approvals ?? "ask", schedules: bot.schedules ?? [],
    handle: bot.handle ?? id, avatar: avatarOf(bot.avatar), agent: bot.agent ?? { engine: "pi", model: null, effort: "" }, notify: notifyOf(bot.notify), workers: bot.workers?.length ? bot.workers : [...DEFAULT_BOT_WORKERS] };
}

/** What new Pi chats of the Bot whose folder `cwd` is start with; null for every other folder, and for another agent. */
export function botPiAgent(cwd: string): BotAgent | null {
  const id = botIdOfCwd(cwd), agent = id ? getBot(id)?.agent : undefined;
  return agent?.engine === "pi" ? agent : null;
}

export function requireBot(id: string): Bot {
  const bot = getBot(id);
  if (!bot) throw notFound("Bot no longer exists");
  return bot;
}

/** Every Bot, by name. One damaged file never hides the others. */
const orderFile = () => join(botsRoot(), "order.json");
const readOrder = (): string[] => { const value = readList(orderFile()); return Array.isArray(value) ? value.filter((id) => typeof id === "string") : []; };
/** Puts a Bot beside another one in every list. */
export function moveBot(id: string, targetId: string, position: "before" | "after"): void {
  requireBot(id); requireBot(targetId);
  if (id === targetId) return;
  const order = listBots().map((bot) => bot.id).filter((item) => item !== id);
  order.splice(order.indexOf(targetId) + (position === "after" ? 1 : 0), 0, id);
  writePrivate(orderFile(), JSON.stringify(order));
}

/** The user's own Bots, as they ordered them; new ones follow by name. */
export const listBots = (): Bot[] => allBots().filter((bot) => !bot.guest);

/** Also those that stand in for Bots of other machines. */
export function allBots(): Bot[] {
  let names: string[] = [];
  try { names = readdirSync(botsRoot()); } catch { return []; }
  const bots: Bot[] = [];
  for (const name of names) {
    try { const bot = getBot(name); if (bot) bots.push(bot); }
    catch (error) { console.warn(`[bots] cannot read ${name}: ${error instanceof Error ? error.message : String(error)}`); }
  }
  const order = readOrder(), place = (bot: Bot) => { const index = order.indexOf(bot.id); return index < 0 ? order.length : index; };
  return bots.sort((left, right) => place(left) - place(right) || left.name.localeCompare(right.name));
}

export function readRole(id: string): string {
  try { return readFileSync(join(botDir(id), "AGENTS.md"), "utf8"); } catch { return ""; }
}

export function createBot(input: BotInput): Bot {
  const now = Date.now();
  const role = text(input.role, BOT_LIMITS.role, "Role");
  const slug = String(input.name ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30);
  const blank: Bot = { version: 1, id: `${slug || "bot"}-${randomBytes(3).toString("hex")}`, name: "", handle: "", avatar: avatarOf(null), description: "", paused: false,
    grants: [], limits: { ...DEFAULT_BOT_LIMITS }, agent: { engine: "pi", model: null, effort: "" }, notify: notifyOf(null), workers: [...DEFAULT_BOT_WORKERS], approvals: "ask", schedules: [], createdAt: now, updatedAt: now, revision: 0 };
  const bot = applied(blank, { ...input, name: input.name ?? "", handle: input.handle || handleOf(slug, blank.id, true) });
  mkdirSync(botsRoot(), { recursive: true, mode: 0o700 });
  mkdirSync(botDir(bot.id), { mode: 0o700 });
  for (const folder of ["workspace", "memory"]) mkdirSync(join(botDir(bot.id), folder), { mode: 0o700 });
  writePrivate(join(botDir(bot.id), "AGENTS.md"), role ? `${role}\n` : "");
  saveBot(bot);
  return bot;
}

const guestId = (botId: string) => `guest-${botId}`.slice(0, 64);
/** The stand-in for a Bot of another machine, with the settings that count for its work here. */
export function saveGuest(botId: string, machine: BotMachine, input: Pick<BotInput, "name" | "approvals" | "limits" | "notify" | "paused">, grant?: BotGrant): Bot {
  if (!BOT_ID.test(botId)) throw badRequest("Invalid Bot id");
  const id = guestId(botId), now = Date.now(), known = getBot(id);
  const blank: Bot = known ?? { version: 1, id, name: "", handle: id, avatar: avatarOf(null), description: "", paused: false, grants: [], limits: { ...DEFAULT_BOT_LIMITS },
    agent: { engine: "pi", model: null, effort: "" }, notify: notifyOf(null), workers: [...DEFAULT_BOT_WORKERS], approvals: "ask", schedules: [], createdAt: now, updatedAt: now, revision: 0 };
  const grants = grant ? [...blank.grants.filter((item) => item.projectRoot !== grant.projectRoot), grant].slice(-BOT_LIMITS.grants) : blank.grants;
  const bot: Bot = { ...applied(blank, { name: input.name, approvals: input.approvals, limits: input.limits, notify: input.notify, paused: input.paused, grants }), guest: { botId, machine } };
  mkdirSync(botDir(id), { recursive: true, mode: 0o700 });
  saveBot(bot);
  return bot;
}
export const getGuest = (botId: string): Bot | null => getBot(guestId(botId));

/** `revision` is the one the editor loaded; null for changes that cannot overwrite an edit. */
export function updateBot(id: string, revision: number | null, input: BotInput): Bot {
  const bot = requireBot(id);
  if (revision !== null && bot.revision !== revision) throw conflict("This Bot changed on another page. Close the editor and open it again.");
  const next = applied(bot, input);
  if (input.role !== undefined) {
    const role = text(input.role, BOT_LIMITS.role, "Role");
    if (role !== readRole(id).trim()) writePrivate(join(botDir(id), "AGENTS.md"), role ? `${role}\n` : "");
  }
  saveBot(next);
  return next;
}

/** Adds a project the user allowed from a dialog, or raises its access; its commands and other settings stay. */
export function addGrant(id: string, grant: BotGrant): Bot {
  const { grants } = requireBot(id), known = grants.some((item) => sameGrant(item, grant));
  return updateBot(id, null, { grants: known ? grants.map((item) => sameGrant(item, grant) && grant.access === "write" ? { ...item, access: "write" as const } : item) : [...grants, grant] });
}

/** Notes that a schedule ran (or could not) and when it runs next; leaves the revision alone, so an open editor still saves. */
export function markSchedule(id: string, scheduleId: string, result: { error?: string; skipped?: boolean }): void {
  const bot = getBot(id), schedule = bot?.schedules.find((item) => item.id === scheduleId);
  if (!bot || !schedule) return;
  const now = Date.now();
  if (!result.skipped) schedule.lastAt = new Date(now).toISOString();
  if (result.error) schedule.lastError = result.error.slice(0, 300); else delete schedule.lastError;
  schedule.nextAt = schedule.enabled ? scheduleTime().nextTime(schedule.timing, now, schedule.nextAt) : null;
  if (!schedule.nextAt) schedule.enabled = false;
  saveBot(bot);
}

export function deleteBot(id: string): void {
  requireBot(id);
  if (readWorks(id).some((work) => !BOT_WORK_ENDED.has(work.status))) throw conflict("Stop this Bot's work before deleting it");
  rmSync(botDir(id), { recursive: true, force: true });
}

// Ledger. `rounds` counts the reports in a row that woke a chat, by chat.

interface Ledger { works: BotWork[]; rounds: Record<string, number> }
const ledgerFile = (id: string) => join(botDir(id), "work.json");

function readLedger(id: string): Ledger {
  const value = readList(ledgerFile(id)) as Partial<Ledger> | null;
  return { works: Array.isArray(value?.works) ? value.works : [], rounds: value?.rounds && typeof value.rounds === "object" ? value.rounds : {} };
}

function saveLedger(id: string, ledger: Ledger): void {
  // Open work, unmerged changes and unsent reports always stay; the oldest of the rest go first.
  const keep = (work: BotWork) => !BOT_WORK_ENDED.has(work.status) || work.reportPending || (!!work.worktree && !work.delivery);
  let surplus = ledger.works.length - BOT_LIMITS.works;
  const works = surplus > 0 ? ledger.works.filter((work) => keep(work) || surplus-- <= 0) : ledger.works;
  writePrivate(ledgerFile(id), JSON.stringify({ works, rounds: ledger.rounds }));
}

// Read for every event of a running session, so it is parsed again only when the file changed. Shared: never change an entry.
const parsed = new Map<string, { version: string; works: BotWork[] }>();
/** In the order they were handed out. */
export function readWorks(id: string): BotWork[] {
  const file = ledgerFile(id), stat = statSync(file, { throwIfNoEntry: false });
  if (!stat) { parsed.delete(file); return []; }
  const version = `${stat.ino} ${stat.mtimeMs} ${stat.size}`, known = parsed.get(file);
  if (known?.version === version) return [...known.works];
  const works = readLedger(id).works.map((work) => work.engine ? work : { ...work, engine: "pi" as const });
  parsed.set(file, { version, works });
  return [...works];
}

export function addWork(work: BotWork): void {
  const ledger = readLedger(work.botId);
  ledger.works.push(work);
  saveLedger(work.botId, ledger);
}

/** Changes one entry; a field set to undefined is removed. Null when it is gone. */
/** The sessions its work runs in here and that it started itself. */
export function noteWorkSessions(bot: Bot, works: BotWork[] = readWorks(bot.id)): void {
  sessionIndex().noteBotSessions(bot, works.flatMap((work) => work.sessionId && !work.adopted && !work.machine ? [work.sessionId] : []));
}

export function patchWork(botId: string, workId: string, patch: Partial<BotWork>): BotWork | null {
  const bot = getBot(botId);
  if (!bot) return null;
  const ledger = readLedger(botId);
  const work = ledger.works.find((item) => item.id === workId);
  if (!work) return null;
  Object.assign(work, patch);
  saveLedger(botId, ledger);
  if (patch.sessionId) noteWorkSessions(bot, [work]);
  return work;
}

// Handoffs from other chats, newest last; ended ones that were cleared away go first.

const HANDOFFS = 50;
const handoffFile = (id: string) => join(botDir(id), "handoffs.json");
export function readHandoffs(id: string): BotHandoff[] {
  const value = readList(handoffFile(id));
  return Array.isArray(value) ? value as BotHandoff[] : [];
}
export function saveHandoff(handoff: BotHandoff): void {
  const all = [...readHandoffs(handoff.botId).filter((item) => item.id !== handoff.id), handoff].sort((a, b) => a.createdAt - b.createdAt);
  let surplus = all.length - HANDOFFS;
  writePrivate(handoffFile(handoff.botId), JSON.stringify(all.filter((item) => item.status === "running" || surplus-- <= 0)));
}

export const roundsOf = (botId: string, chatId: string): number => readLedger(botId).rounds[chatId] ?? 0;
export function setRounds(botId: string, chatId: string, rounds: number): void {
  const ledger = readLedger(botId);
  if ((ledger.rounds[chatId] ?? 0) === rounds) return;
  if (rounds) ledger.rounds[chatId] = rounds; else delete ledger.rounds[chatId];
  saveLedger(botId, ledger);
}

// Memory.

const memoryDir = (id: string) => join(botDir(id), "memory");

/** Newest first. */
export function listMemories(id: string): BotMemory[] {
  let names: string[] = [];
  try { names = readdirSync(memoryDir(id)); } catch { return []; }
  return names.flatMap((name) => {
    const memoryId = name.replace(/\.md$/, "");
    if (!name.endsWith(".md") || !MEMORY_ID.test(memoryId)) return [];
    try {
      const file = join(memoryDir(id), name);
      const [first = "", ...rest] = readFileSync(file, "utf8").split("\n");
      return [{ id: memoryId, title: first.replace(/^#\s*/, "").trim() || memoryId, body: rest.join("\n").trim(), updatedAt: statSync(file).mtimeMs }];
    } catch { return []; }
  }).sort((left, right) => right.updatedAt - left.updatedAt);
}

/** Saves a new memory, or replaces `memoryId`. */
export function saveMemory(id: string, input: { id?: string; title: string; body?: string }): BotMemory {
  requireBot(id);
  const title = text(input.title, BOT_LIMITS.memoryTitle, "Memory title", true).replace(/\s+/g, " ");
  const body = text(input.body, BOT_LIMITS.memoryBody, "Memory text");
  const known = listMemories(id);
  if (input.id && !known.some((memory) => memory.id === input.id)) throw notFound(`Memory ${input.id} does not exist`);
  if (!input.id && known.length >= BOT_LIMITS.memories) throw conflict(`This Bot already keeps ${BOT_LIMITS.memories} memories: replace or delete old ones first`);
  const memoryId = input.id ?? `m-${randomBytes(4).toString("hex")}`;
  mkdirSync(memoryDir(id), { recursive: true, mode: 0o700 });
  writePrivate(join(memoryDir(id), `${memoryId}.md`), `# ${title}\n\n${body}\n`);
  return { id: memoryId, title, body, updatedAt: Date.now() };
}

export function deleteMemory(id: string, memoryId: string): void {
  if (!MEMORY_ID.test(memoryId) || !existsSync(join(memoryDir(id), `${memoryId}.md`))) throw notFound("Memory no longer exists");
  rmSync(join(memoryDir(id), `${memoryId}.md`));
}

export function botView(bot: Bot): BotView {
  return { ...bot, workspace: botWorkspace(bot.id), role: readRole(bot.id).trim(), memories: listMemories(bot.id), works: readWorks(bot.id).reverse() };
}

/** Makes sure the folder of a Bot's chats exists with private permissions. */
export function ensureWorkspace(id: string): string {
  const folder = botWorkspace(requireBot(id).id);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o700);
  return folder;
}
