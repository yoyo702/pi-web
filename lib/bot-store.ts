// Bots on disk, one folder each under ~/.tianforge/bots (TIANFORGE_BOTS_DIR; tests and e2e always set it):
//   <id>/bot.json     settings and grants
//   <id>/AGENTS.md    the role; Pi reads it for the chats below, as an instruction file of a parent folder
//   <id>/work.json    the ledger of work it handed out
//   <id>/memory/*.md  one fact per file, first line "# title"
//   <id>/workspace/   the folder its chats run in, and the only one their edit tools may write to
// The Bot's own settings lie outside workspace/, so it cannot raise its grants by editing a file.
// Single process: only this server reads and writes these files.
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, relative, sep } from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { badRequest, conflict, notFound } from "./http-error";
import { checkTitle, memoryFull, oneLine, validateNote } from "./bot-memory-policy";
import { scheduleEvidenceCleanup } from "./bot-evidence-files";
import { activeReports, visibleWork } from "./bot-triage";
import { workDependencies, BOT_COLORS, BOT_ENGINES, BOT_HANDLE, BOT_LIMITS, BOT_WORK_ENDED, DEFAULT_BOT_LIMITS, DEFAULT_BOT_WORKERS, sameGrant, type Bot, type BotAgent, type BotAvatar, type BotEngine, type BotHandoff, type BotGrant, type BotMachine, type BotMemory, type BotModel, type BotSchedule, type BotScheduleRun, type BotServiceConfig, type BotWorker, type BotTiming, type InterruptedBotRequest, type BotView, type BotWork } from "./bot-types";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const scheduleTime = () => require("../server/task-schedule-time.cjs") as { normalizeTiming(input: unknown, now: number): BotTiming; nextTime(timing: BotTiming, after: number, previous?: string | null): string | null };

const BOT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MEMORY_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const botsRoot = (): string => process.env.TIANFORGE_BOTS_DIR || join(homedir(), ".tianforge", "bots");
export const botWakesFile = (): string => join(botsRoot(), "wakes.json");
export const botDir = (id: string): string => {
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

export function writePrivate(target: string, text: string): void {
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

export function grantsOf(value: unknown): BotGrant[] {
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
    if (item.autoMerge !== undefined && item.autoMerge !== "checks" && item.autoMerge !== "review")
      throw badRequest("Unknown merge policy");
    const autoMerge = item.access === "write" && item.worktree !== false && checks.length ? item.autoMerge : undefined;
    grants.set(`${machine?.id ?? ""} ${projectRoot}`, { ...(machine ? { machine } : {}), projectRoot, label: text(item.label, 200, "Project name") || projectRoot, access: item.access, worktree: item.worktree !== false,
      ...(autoMerge ? { autoMerge } : {}), ...(checks.length ? { checks } : {}), ...(services.length ? { services } : {}) });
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
    const overrides = item.engine === "pi" ? item.machineModels ?? [] : [];
    if (!Array.isArray(overrides) || overrides.length > BOT_LIMITS.grants ||
        overrides.some(o => !o || typeof o.machineId !== "string" || !/^[\w-]{1,100}$/.test(o.machineId) || o.model === undefined || (o.viaBot !== undefined && (o.viaBot !== true || !o.model))) ||
        new Set(overrides.map(o => o.machineId)).size !== overrides.length)
      throw badRequest("Invalid machine model selection");
    const machineModels = overrides.map(o => ({ machineId: o.machineId, model: modelOf(o.model), ...(o.viaBot ? {viaBot: true as const} : {}) }));
    return { ...agentOf(item), ...(machineModels.length ? { machineModels } : {}), id: typeof item.id === "string" && MEMORY_ID.test(item.id) ? item.id : `k-${randomBytes(3).toString("hex")}`, name: text(item.name, BOT_LIMITS.workerName, "Name of the work", true), use: text(item.use, BOT_LIMITS.workerUse, "When to use it") };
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
  group?:string; pinned?:boolean; archived?:boolean;
  skills?: unknown; skillRefs?: unknown; mcp?: unknown; disabledTools?: unknown;
  handle?: unknown; avatar?: unknown; agent?: unknown; notify?: unknown;
  name?: unknown; description?: unknown; role?: unknown; grants?: unknown; workers?: unknown; paused?: unknown;
  approvals?: unknown; schedules?: unknown;
  limits?: { maxConcurrent?: unknown; maxRounds?: unknown; maxMinutes?: unknown; quietMinutes?: unknown; reviewMinutes?: unknown };
}

function notifyOf(value: unknown): Bot["notify"] {
  const { waiting, done } = (value ?? {}) as Partial<Bot["notify"]>;
  return { waiting: waiting !== false, done: done !== false };
}

function selection(input: unknown) {
  if (!Array.isArray(input) || input.length > 500 || input.some(n => typeof n !== "string" || n.length > 200)) throw badRequest("Invalid capability list");
  return [...new Set<string>(input)];
}

function skillSelection(bot: Bot, input: BotInput) {
  if (input.skills === undefined) return {};
  if (input.skills === null) return { skills: undefined, skillRefs: undefined };
  const skills = selection(input.skills);
  // Older clients know only names. Never downgrade an existing binding by accident.
  const refs = input.skillRefs ?? bot.skillRefs?.filter(ref => skills.includes(ref.name));
  if (refs !== undefined && (!Array.isArray(refs) || refs.length > skills.length ||
    refs.some(ref => !ref || !skills.includes(ref.name) || typeof ref.id !== "string" || !/^[a-f0-9]{64}$/.test(ref.id)) ||
    new Set(refs.map(ref => ref.name)).size !== refs.length)) throw badRequest("Invalid skill references");
  return { skills, skillRefs: refs?.map(({name, id}) => ({name, id})) };
}

function applied(bot: Bot, input: BotInput): Bot {
  if (input.pinned === true && input.archived === true) throw badRequest("A Bot is pinned or archived, not both");
  const grants = input.grants === undefined ? bot.grants : grantsOf(input.grants).map(grant => {
    if (!grant.autoMerge) return grant;
    const prior = bot.grants.find(g => sameGrant(g, grant));
    // Never accept a revision from a settings payload, including restored settings.
    if (prior?.autoMerge === grant.autoMerge && prior.access === grant.access &&
        prior.worktree === grant.worktree && JSON.stringify(prior.checks) === JSON.stringify(grant.checks))
      return { ...grant, autoMergeRevision: prior.autoMergeRevision };
    return { ...grant, autoMergeRevision: randomUUID() };
  });
  const workers = input.workers === undefined ? bot.workers : workersOf(input.workers);
  const machines = new Set(grants.map(g => g.machine?.id));
  return {
    ...bot,
    ...skillSelection(bot, input),
    ...(input.group!==undefined && {group:text(input.group,48,"Group").replace(/\s+/g," ") || undefined}),
    ...(input.pinned!==undefined && {pinned:input.pinned===true}),
    ...(input.archived!==undefined && {archived:input.archived===true}),
    // Pinned on top or archived away, never both: the latest choice wins.
    ...(input.pinned===true && {archived:false}), ...(input.archived===true && {pinned:false}),
    ...(input.mcp !== undefined ? { mcp: selection(input.mcp) } : {}),
    ...(input.disabledTools !== undefined ? { disabledTools: selection(input.disabledTools) } : {}),
    ...(input.name !== undefined ? { name: text(input.name, BOT_LIMITS.name, "Name", true) } : {}),
    ...(input.description !== undefined ? { description: text(input.description, BOT_LIMITS.description, "Description") } : {}),
    grants,
    ...(input.handle !== undefined ? { handle: handleOf(input.handle, bot.id) } : {}),
    ...(input.avatar !== undefined ? { avatar: avatarOf(input.avatar) } : {}),
    ...(input.agent !== undefined ? { agent: agentOf(input.agent) } : {}),
    ...(input.notify !== undefined ? { notify: notifyOf(input.notify) } : {}),
    workers: workers.map(w => w.machineModels ? { ...w, machineModels: w.machineModels.filter(o => machines.has(o.machineId)) } : w),
    ...(typeof input.paused === "boolean" ? { paused: input.paused } : {}),
    ...(input.limits ? { limits: {
      maxConcurrent: count(input.limits.maxConcurrent ?? bot.limits.maxConcurrent, BOT_LIMITS.concurrentMax, "Work at once"),
      maxRounds: count(input.limits.maxRounds ?? bot.limits.maxRounds, BOT_LIMITS.roundsMax, "Reports in a row"),
      maxMinutes: count(input.limits.maxMinutes ?? bot.limits.maxMinutes, BOT_LIMITS.minutesMax, "Minutes per run"),
      reviewMinutes: count(input.limits.reviewMinutes ?? bot.limits.reviewMinutes, BOT_LIMITS.minutesMax, "Progress review interval"),
      quietMinutes: count(input.limits.quietMinutes ?? bot.limits.quietMinutes, BOT_LIMITS.minutesMax, "Silent minutes"),
    } } : {}),
    ...(input.approvals !== undefined ? { approvals: input.approvals === "auto" ? "auto" as const : "ask" as const } : {}),
    ...(input.schedules !== undefined ? { schedules: schedulesOf(input.schedules, bot.schedules) } : {}),
    updatedAt: Date.now(),
    revision: bot.revision + 1,
  };
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
export const sessionIndex = () => require("../server/bot-session-index.cjs") as { withBot(session: { id: string }): { bot?: { id: string } }; hidden(id: string): boolean; taken(id: string): boolean; visibility(id: string, mode: "private" | "project" | "user"): void; isWorkspaceWorker(id: string): boolean; noteBotSessions(bot: Pick<Bot, "id" | "name">, ids: string[], workspaceIds: string[]): void; renameBot(bot: Pick<Bot, "id" | "name">): void };
export const isWorkspaceWorker = (id: string): boolean => !!id && sessionIndex().isWorkspaceWorker(id);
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

export function createBot(input: BotInput, prepare?: (bot:Bot, note:(memory:{title:string;body:string;summary?:string})=>void)=>void): Bot {
  const now = Date.now();
  const role = text(input.role, BOT_LIMITS.role, "Role");
  const slug = String(input.name ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30);
  const blank: Bot = { version: 1, id: `${slug || "bot"}-${randomBytes(3).toString("hex")}`, name: "", handle: "", avatar: avatarOf(null), description: "", paused: false,
    grants: [], limits: { ...DEFAULT_BOT_LIMITS }, agent: { engine: "pi", model: null, effort: "" }, notify: notifyOf(null), workers: [...DEFAULT_BOT_WORKERS], approvals: "ask", schedules: [], createdAt: now, updatedAt: now, revision: 0 };
  const bot = applied(blank, { ...input, name: input.name ?? "", handle: input.handle || handleOf(slug, blank.id, true) });
  mkdirSync(botsRoot(), { recursive: true, mode: 0o700 });
  mkdirSync(botDir(bot.id), { mode: 0o700 });
  mkdirSync(memoryDir(bot.id), { mode: 0o700 });
  prepareWorkspace(bot.id);
  writePrivate(join(botDir(bot.id), "AGENTS.md"), role ? `${role}\n` : "");
  // During import publish bot.json last. An interrupted folder without it is invisible.
  try {
    prepare?.(bot, memory=>{ writeMemory(bot.id,memory); });
    saveBot(bot);
    return bot;
  } catch (error) {
    rmSync(botDir(bot.id),{recursive:true,force:true});
    throw error;
  }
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
  if (bot.trustedMcp) next.trustedMcp = next.disabledTools?.includes("bot_mcp") ? [] :
    bot.trustedMcp.filter(grant=>next.mcp?.includes(grant.key));
  if (input.role !== undefined) {
    const role = text(input.role, BOT_LIMITS.role, "Role");
    if (role !== readRole(id).trim()) writePrivate(join(botDir(id), "AGENTS.md"), role ? `${role}\n` : "");
  }
  saveBot(next);
  return next;
}

/** A separate user action. Generic Bot patches and imports cannot grant unattended tool use. */
export function setTrustedTool(bot:Bot, key:string, version:string, trust:boolean) {
  const current = requireBot(bot.id);
  if (current.revision !== bot.revision) throw conflict("MCP selection changed");
  const next = applied(current,{});
  next.trustedMcp = (current.trustedMcp ?? []).filter(item=>item.key!==key);
  if (trust) next.trustedMcp.push({key,version});
  saveBot(next);
}

/** Bind the fresh installation in the same private write as its allow-list entry. */
export function setSkillLinks(bot: Bot, links: NonNullable<Bot["skillLinks"]>, add?: {name:string; id:string}, remove?: string) {
  const current = requireBot(bot.id);
  if (current.revision !== bot.revision || links.length > 200) throw conflict("Skill selection changed");
  const skills = current.skills?.filter(name=>name !== remove);
  const next = applied(current,skills ? {skills:add ? [...skills,add.name] : skills,
    skillRefs:[...(current.skillRefs ?? []).filter(ref=>ref.name !== remove && ref.name !== add?.name),...(add ? [add] : [])]} : {});
  next.skillLinks = links;
  saveBot(next);
}

export function allowRemoteSkill(bot: Bot, machine:string, id:string, version:string, allow:boolean) {
  if (!/^[a-z0-9_-]{1,100}$/i.test(machine)) throw badRequest("Invalid machine");
  const current = requireBot(bot.id);
  if (current.revision !== bot.revision) throw conflict("Skill selection changed");
  const next = applied(current,{});
  next.remoteSkills = (current.remoteSkills ?? []).filter(r=>r.machine!==machine || r.id!==id);
  if (allow) next.remoteSkills.push({machine,id,version});
  saveBot(next);
}

export function recordBotSkill(bot: Bot, name: string, source?: string) {
  const current = requireBot(bot.id);
  if (bot.revision !== current.revision) throw conflict("Bot settings changed");
  const ref = { name, id: randomBytes(32).toString("hex") };
  const next = applied(current, current.skills ? {
    skills: [...current.skills, name],
    skillRefs: [...(current.skillRefs ?? []).filter(s => s.name !== name), ref],
  } : {});
  next.skillPackages = [...(current.skillPackages ?? []).filter(s => s.name !== name), { ...ref, source }];
  saveBot(next);
}

/** Adds a project the user allowed from a dialog, or raises its access; its commands and other settings stay. */
export function addGrant(id: string, grant: BotGrant): Bot {
  const { grants } = requireBot(id), known = grants.some((item) => sameGrant(item, grant));
  return updateBot(id, null, { grants: known ? grants.map((item) => sameGrant(item, grant) && grant.access === "write" ? { ...item, access: "write" as const } : item) : [...grants, grant] });
}

// The schedule history is bounded. Keep the origin for the lifetime of the chat,
// including for older sessions still present when the server is upgraded.
const scheduleFile = (id: string, session: string) =>
  join(botDir(id), "scheduled", createHash("sha256").update(session).digest("hex"));
function markScheduled(id: string, session: string, engine: BotEngine) {
  mkdirSync(join(botDir(id), "scheduled"), { recursive: true, mode: 0o700 });
  writePrivate(scheduleFile(id, session), JSON.stringify({engine}));
}
export function isScheduledChat(bot: Bot, session: string) {
  if (bot.scheduleRuns?.some(run => run.session === session)) return true;
  try { return readJson(scheduleFile(bot.id, session)) !== null; }
  catch { return true; } // Unreadable provenance cannot confer a standing approval.
}

// Claim and advance the clock in one rename BEFORE any prompt. On restart an
// uncertain launch is retained for inspection, never automatically replayed.
export function claimSchedule(id: string, input: BotSchedule, retryOf?: string, skip?: string) {
  const bot = requireBot(id), schedule = bot.schedules.find(s => s.id === input.id);
  if (!schedule || !retryOf && (!schedule.enabled || !schedule.nextAt || schedule.nextAt !== input.nextAt)) return null;
  const runs = bot.scheduleRuns ?? [];
  const previous = runs.find(run=>run.key === retryOf && run.schedule === input.id);
  if (retryOf && (!previous || !["failed","skipped"].includes(previous.state) || runs.some(run=>run.retryOf === retryOf) || bot.paused))
    throw conflict("Schedule run cannot be retried");
  const run: BotScheduleRun = { revision:bot.revision, key: randomUUID(), schedule: schedule.id, title: schedule.title, at: Date.now(),
    engine: bot.agent.engine, plannedAt: previous?.plannedAt ?? schedule.nextAt!, state: skip ? "skipped" : "starting", error: skip, retryOf };
  if (!retryOf) {
    schedule.nextAt = scheduleTime().nextTime(schedule.timing,run.at,schedule.nextAt);
    if (!schedule.nextAt) schedule.enabled = false;
  }
  schedule.lastError = skip;
  // Keep the last launched chat of each schedule even after a long series of skipped ticks.
  const retained = new Set(bot.schedules.flatMap(s => {
    const latest = runs.find(r => r.schedule === s.id && r.session && (r.state === "started" || r.state === "uncertain"));
    return latest ? [latest.key] : [];
  }));
  let slots = Math.max(0,99-retained.size);
  bot.scheduleRuns = [run,...runs.filter(r => retained.has(r.key) || slots-- > 0)];
  for (const old of runs) {
    if (old.session && !bot.scheduleRuns.includes(old) && !existsSync(scheduleFile(id,old.session)))
      markScheduled(id,old.session,old.engine);
  }
  saveBot(bot);
  return run;
}

export function recordSchedule(id: string, key: string, patch: Partial<Pick<BotScheduleRun,"session"|"state"|"error">>) {
  const bot = requireBot(id), run = bot.scheduleRuns?.find(r => r.key === key);
  if (!run || run.state !== "starting") throw conflict("Schedule claim expired");
  const schedule = bot.schedules.find(s=>s.id === run.schedule);
  if (patch.session && (!schedule || bot.paused || run.revision!==bot.revision)) throw conflict("Schedule cancelled");
  if (patch.session) markScheduled(id,patch.session,run.engine);
  Object.assign(run,patch);
  if (schedule && patch.state && bot.scheduleRuns?.find(r=>r.schedule===schedule.id)?.key === key) {
    schedule.lastAt = new Date(run.at).toISOString();
    schedule.lastError = patch.error;
  }
  saveBot(bot);
}

export function recoverSchedules() {
  for (const bot of listBots()) {
    const pending = bot.scheduleRuns?.filter(run=>run.state==="starting");
    if (!pending?.length) continue;
    for (const run of pending) run.state = "uncertain";
    saveBot(bot);
  }
}

export function deleteBot(id: string): void {
  requireBot(id);
  if (readWorks(id).some((work) => !BOT_WORK_ENDED.has(work.status))) throw conflict("Stop this Bot's work before deleting it");
  for (const work of readWorks(id)) if (work.privateChat && work.sessionId) sessionIndex().visibility(work.sessionId, "project");
  rmSync(botDir(id), { recursive: true, force: true });
}

// Ledger. `rounds` counts the reports in a row that woke a chat, by chat.

interface Ledger { works: BotWork[]; rounds: Record<string, number> }
const ledgerFile = (id: string) => join(botDir(id), "work.json");

function readLedger(id: string): Ledger {
  const value = readList(ledgerFile(id)) as Partial<Ledger> | null;
  return { works: Array.isArray(value?.works) ? value.works : [], rounds: value?.rounds && typeof value.rounds === "object" ? value.rounds : {} };
}

export const memoryReviewFile = (id: string) => join(botDir(id), "memory-review.json");
export function pendingMemories(id: string): import("./bot-memory").MemoryProposal[] {
  const items = readJson(memoryReviewFile(id)) ?? [];
  if (!Array.isArray(items) || items.some(item => !item || typeof item !== "object"))
    throw conflict("Unreadable memory review queue");
  return items;
}

function saveLedger(id: string, ledger: Ledger): void {
  // Open work, unmerged changes and unsent reports always stay; the oldest of the rest go first.
  const dependencies = new Set(ledger.works.filter(work => work.status === "queued").flatMap(workDependencies));
  if (ledger.works.length > BOT_LIMITS.works) {
    // Pruning a dissenting verdict must never turn a round into an approval.
    const rounds = new Map<string, string | undefined>();
    for (const w of ledger.works) {
      if (w.autoMerge === "review" && !w.delivery) rounds.set(w.id, undefined);
      if (w.of && rounds.has(w.of)) rounds.set(w.of, w.reviewRound);
    }
    for (const w of ledger.works)
      if (w.of && rounds.has(w.of) && rounds.get(w.of) === w.reviewRound) dependencies.add(w.id);
    try {
      for (const item of pendingMemories(id)) if (item.workId) dependencies.add(item.workId);
    } catch {
      // Never lose evidence (or a task update) because the review file needs repair.
      writePrivate(ledgerFile(id), JSON.stringify(ledger));
      return;
    }
  }
  const keep = (work: BotWork) => dependencies.has(work.id) || work.privateChat || work.memoryRetry || !BOT_WORK_ENDED.has(work.status) || work.reportPending || (!!work.worktree && !work.delivery);
  let surplus = ledger.works.length - BOT_LIMITS.works;
  const works = surplus > 0 ? ledger.works.filter((work) => keep(work) || surplus-- <= 0) : ledger.works;
  writePrivate(ledgerFile(id), JSON.stringify({ works, rounds: ledger.rounds }));
  if (works.length < ledger.works.length) scheduleEvidenceCleanup(botDir(id));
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
  const local = works.filter((work) => work.sessionId && !work.adopted && !work.machine);
  sessionIndex().noteBotSessions(bot, local.map((work) => work.sessionId!), local.filter((work) => work.workspace).map((work) => work.sessionId!));
}

export function patchWork(botId: string, workId: string, patch: Partial<BotWork>): BotWork | null {
  const bot = getBot(botId);
  if (!bot) return null;
  const ledger = readLedger(botId);
  const work = ledger.works.find((item) => item.id === workId);
  if (!work) return null;
  if (patch.chatId && patch.chatId !== work.chatId &&
      (hasIncomingSource(botId,work.chatId) || hasIncomingSource(botId,patch.chatId))) work.incomingSource = true;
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
// Keep the source restriction even after the bounded handoff history rolls over.
const incomingFile = (bot:string,chat:string) => join(botDir(bot),"incoming",createHash("sha256").update(chat).digest("hex"));
function accessStamp(bot:Bot) {
  const {grants, approvals, disabledTools, mcp, skills, skillRefs, skillLinks, skillPackages, paused} = bot;
  return createHash("sha256").update(JSON.stringify({grants,approvals,disabledTools,mcp,skills,skillRefs,skillLinks,skillPackages,paused})).digest("hex");
}
type Incoming = { target:string; owner?:string; source?:string; parentChat?:string; selection?:string };
export function incomingAccess(bot:Bot,chat:string,depth=0): Incoming | null {
  if (!chat) return null;
  const saved = readJson(incomingFile(bot.id,chat)) as Incoming | null | 1;
  if (saved===null || saved===1) return null;
  const owner = saved.owner && getBot(saved.owner);
  if (saved.parentChat && (depth >= 4 || !owner || !incomingAccess(owner,saved.parentChat,depth+1)?.owner))
    throw conflict("Delegation ancestry unavailable");
  if (saved.target!==accessStamp(bot) || (saved.owner && (!owner || saved.source!==accessStamp(owner))))
    throw conflict("Delegation permissions changed. Review and send a new request.");
  return saved;
}
export function markIncoming(bot:string,chat:string,owner?:string,selection?:string,parentChat?:string) {
  if (!chat) throw badRequest("Missing incoming session");
  mkdirSync(join(botDir(bot),"incoming"),{recursive:true,mode:0o700});
  const record:Incoming = {target:accessStamp(requireBot(bot)), owner, source:owner ? accessStamp(requireBot(owner)) : undefined,selection,parentChat};
  writePrivate(incomingFile(bot,chat),JSON.stringify(record));
}
/** Applies what the user allowed in this chat. The chat keeps its access under the new settings; one whose
 * permissions had changed before stays refused, and the change is not made. */
export function allowedInChat<T>(botId: string, chat: string, change: () => T): T {
  const receipt = incomingAccess(requireBot(botId), chat), result = change();
  if (receipt) writePrivate(incomingFile(botId, chat), JSON.stringify({ ...receipt, target: accessStamp(requireBot(botId)) }));
  return result;
}
/** Incoming restrictions survive rotation of the handoff history. */
export function isDelegatedChat(botId: string, chatId: string): boolean {
  return existsSync(incomingFile(botId,chatId)) || readHandoffs(botId).some(h => h.chatId === chatId && (h.delegatedBy || h.from.cwd.startsWith("webhook/")));
}
const markedIncoming = (work?: BotWork) => !!(work?.incomingSource || work?.memoryRequiresReview);
/** A report can carry incoming text into an owner chat. Propagate that restriction
 * to work started or messaged during the report, even if the chat does not change. */
export function hasIncomingSource(botId:string, chat:string, work?:BotWork): boolean {
  if (!chat || markedIncoming(work) || isDelegatedChat(botId,chat)) return true;
  const reports = activeReports(chat);
  return !!reports.length && readWorks(botId).some(w=>reports.some(r=>r.taskId===w.id) &&
    (markedIncoming(w) || isDelegatedChat(botId,w.chatId)));
}

export function requiresMemoryReview(botId:string, chat:string, work?:BotWork): boolean {
  return hasIncomingSource(botId,chat,work);
}
// Receipts outlive the bounded chat history. Save the private result before
// evicting its only copy, including jobs completed before an upgrade.
export const inboxFile = (bot: string, hub: boolean) => join(botDir(bot), hub ? "hub-inbox.json" : "webhook.json");
function retainInboxResult(job: BotHandoff) {
  if (job.status !== "done" || !job.result || !job.from.cwd.startsWith("webhook/")) return;
  for (const hub of [false, true]) {
    const file = inboxFile(job.botId, hub);
    const data = readJson(file) as import("./bot-webhook").Channel | null;
    const receipt = data?.receipts.find(row => row.status === "started" && (!row.job || row.job === job.id)
      && job.from.cwd === `webhook/${data.generation}/${row.id}`);
    if (!receipt) continue;
    receipt.job = job.id;
    receipt.pendingResult = job.result;
    writePrivate(file, JSON.stringify(data));
    return;
  }
}
// Only live local handoffs may ask the user to delegate further. Never infer a
// parent from the prompt. Check the grant receipts back to the initiating chat.
export function delegationParent(botId:string, chat:string): BotHandoff | undefined {
  if (!isDelegatedChat(botId,chat)) return;
  let id=botId, session=chat, expected:string|undefined;
  const seen=new Set<string>();
  let parent:BotHandoff|undefined;
  for (let hop=0;hop<4;hop++) {
    const job=readHandoffs(id).find(h=>h.chatId===session && h.status==="running" && !h.remote);
    const owner=incomingAccess(requireBot(id),session)?.owner;
    if (!job || !owner || job.delegatedBy!==owner || seen.has(id) || (expected && job.id!==expected) ||
        !job.trail?.length || job.trail.at(-1)!==id || botIdOfCwd(job.from.cwd)!==owner)
      throw conflict("Delegation unavailable");
    seen.add(id);
    parent ??= job;
    if (!job.parentId) {
      if (isDelegatedChat(owner,job.from.sessionId) || seen.has(owner)) throw conflict("Invalid delegation origin");
      return {...parent,originBot:owner};
    }
    expected=job.parentId;
    session=job.from.sessionId;
    id=owner;
  }
  throw conflict("Delegation hop limit reached");
}
export function nestedHandoffs(job:BotHandoff) {
  if (!job.chatId || !job.delegatedBy) return [];
  return listBots().flatMap(b=>readHandoffs(b.id).filter(h=>h.parentId===job.id && h.delegatedBy===job.botId &&
    h.from.sessionId===job.chatId && h.from.engine===job.engine));
}
export function saveHandoff(handoff: BotHandoff): void {
  const all = [...readHandoffs(handoff.botId).filter((item) => item.id !== handoff.id), handoff].sort((a, b) => a.createdAt - b.createdAt);
  let surplus = all.length - HANDOFFS;
  const kept = all.filter(item => {
    if (item.status === "running" || (item.parentId && item.delegatedBy &&
        readHandoffs(item.delegatedBy).some(p=>p.id===item.parentId && p.status==="running")) || surplus-- <= 0) return true;
    retainInboxResult(item);
    return false;
  });
  writePrivate(handoffFile(handoff.botId), JSON.stringify(kept));
}

export const roundsOf = (botId: string, chatId: string): number => readLedger(botId).rounds[chatId] ?? 0;
export function setRounds(botId: string, chatId: string, rounds: number): void {
  const ledger = readLedger(botId);
  if ((ledger.rounds[chatId] ?? 0) === rounds) return;
  if (rounds) ledger.rounds[chatId] = rounds; else delete ledger.rounds[chatId];
  saveLedger(botId, ledger);
}

// Memory.

// A restart loses the promise behind an approval. Keep a reminder only, never
// the arguments, permission token, answer options or a replayable operation.
type PendingRequest = InterruptedBotRequest & { instance: string };
declare global { var __botRequestInstance: string | undefined }
const requestInstance = () => globalThis.__botRequestInstance ??= randomUUID();
const requestsFile = (id: string) => join(botDir(id), "pending-requests.json");
function pendingRequests(id: string): PendingRequest[] {
  const value = readList(requestsFile(id));
  return Array.isArray(value) ? value.filter(r => r && typeof r.id === "string" && typeof r.chatId === "string" &&
    typeof r.subject === "string" && typeof r.instance === "string" && BOT_ENGINES.includes(r.engine) &&
    Number.isFinite(r.createdAt)) : [];
}
export function interruptedRequests(id: string): InterruptedBotRequest[] {
  return pendingRequests(id).filter(r => r.instance !== requestInstance())
    .map(({id,chatId,engine,kind,subject,createdAt}) => ({id,chatId,engine,kind,subject,createdAt}));
}
function forgetRequest(bot: string, id: string, interrupted: boolean) {
  const all = pendingRequests(bot);
  if (all.some(r => r.id === id && (r.instance !== requestInstance()) === interrupted))
    writePrivate(requestsFile(bot), JSON.stringify(all.filter(r => r.id !== id)));
}
export function dismissInterruptedRequest(bot: string, id: string) {
  forgetRequest(bot,id,true);
}
export async function trackBotRequest<T>(caller: {botId:string; engine:BotEngine; chatId():string},
  kind: InterruptedBotRequest["kind"], subject: string, ask: () => Promise<T>): Promise<T> {
  const {botId,engine} = caller, chatId = caller.chatId();
  if (!chatId || !getBot(botId)) return ask();
  const all = pendingRequests(botId);
  const live = all.filter(r => r.instance === requestInstance());
  const previous = all.filter(r => r.instance !== requestInstance()).slice(0,100);
  const request = {id:randomUUID(), instance:requestInstance(), chatId, engine, kind,
    subject:oneLine(subject).slice(0,180), createdAt:Date.now()};
  writePrivate(requestsFile(botId),JSON.stringify([request,...live,...previous]));
  try { return await ask(); }
  finally { forgetRequest(botId,request.id,false); }
}

const memoryDir = (id: string) => join(botDir(id), "memory");
const checksFile = (id: string) => join(botDir(id), "memory-checks.json");

// Verification must not rewrite the note, invalidate its undo key or bump it to the top.
function noteVersion(note: BotMemory) {
  return createHash("sha256").update(JSON.stringify([note.id, note.updatedAt, note.title, note.summary, note.body])).digest("hex");
}

export function memoryCheckVersion(note: BotMemory) {
  return createHash("sha256").update(JSON.stringify([noteVersion(note), note.check])).digest("hex");
}

type MemoryCheck = NonNullable<BotMemory["check"]>;
function readChecks(id: string): Record<string, MemoryCheck> | null {
  const file = checksFile(id);
  try {
    const records: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (records && typeof records === "object" && !Array.isArray(records) && Object.values(records).every(c =>
      c && (c.state === "verified" || c.state === "stale") && Number.isFinite(c.at) &&
      typeof c.session === "string" && typeof c.evidence === "string" && BOT_ENGINES.includes(c.engine))) {
      return records as Record<string, MemoryCheck>;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    // Keep the damaged file and suppress untrusted notes until repaired.
  }
  return null;
}

export function assertMemoryChecksAvailable(id: string) {
  if (readChecks(id) === null) throw conflict("Verification history unavailable");
}

function writeMemoryFile(file: string, content: string | null) {
  if (content === null) rmSync(file);
  else writePrivate(file, content);
}
export type MemoryWriter = typeof writeMemoryFile;

/** Synchronous, single-owner edit. Atomic replacement leaves the original inode
 * intact so rollback also restores the exact timestamps used by noteVersion. */
export function editMemoryFiles<T>(id: string, edit: (write: MemoryWriter) => T): T {
  const originals = new Map<string, string | null>();
  const write: MemoryWriter = (file, content) => {
    if (!originals.has(file)) {
      const backup = join(botDir(id), `.memory-${randomUUID()}.bak`);
      const exists = lstatSync(file, { throwIfNoEntry: false });
      if (exists) linkSync(file, backup);
      originals.set(file, exists ? backup : null);
    }
    writeMemoryFile(file, content);
  };
  try {
    return edit(write);
  } catch (error) {
    const failures = [error];
    for (const [file, backup] of [...originals].reverse()) {
      try {
        if (backup) renameSync(backup, file);
        else rmSync(file, { force: true });
      } catch (restoreError) {
        originals.delete(file); // Preserve this backup for recovery.
        failures.push(restoreError);
      }
    }
    if (failures.length > 1) throw new AggregateError(failures, "Memory rollback incomplete");
    throw error;
  } finally {
    for (const backup of originals.values()) if (backup) rmSync(backup, { force: true });
  }
}

export function recordMemoryCheck(id: string, memoryId: string, version: string, check: Omit<MemoryCheck, "at">, write = writeMemoryFile) {
  const bot = requireBot(id);
  if (!check.session || bot.paused || bot.guest || bot.disabledTools?.includes("bot_memory") ||
      isDelegatedChat(id, check.session)) throw conflict("Only an active owner chat can verify memory");
  if (!["verified","stale"].includes(check.state) || typeof check.evidence !== "string" ||
      !check.evidence.trim() || check.evidence.length > 500) throw badRequest("Provide a verdict and concise evidence");
  validateNote("Evidence", check.evidence);
  const notes = listMemories(id);
  const note = notes.find(n => n.id === memoryId);
  if (!note || note.checkUnavailable || memoryCheckVersion(note) !== version) throw conflict("Memory changed. Read the entry again.");
  const result = { ...check, evidence: oneLine(check.evidence), at: Date.now() };
  replaceCheck(id, notes, note, result, write);
  return result;
}

function replaceCheck(id:string, notes:BotMemory[], note:BotMemory, check:MemoryCheck | undefined, write:MemoryWriter) {
  const records: Record<string, MemoryCheck> = {};
  for (const item of notes) if (item.check && item.id!==note.id) records[noteVersion(item)] = item.check;
  if (check) records[noteVersion(note)] = check;
  write(checksFile(id), JSON.stringify(records));
}

/** Undo only the verification that the user actually saw and accepted. */
export function restoreMemoryCheck(id:string, after:BotMemory, previous?:MemoryCheck, write = writeMemoryFile) {
  const notes=listMemories(id), note=notes.find(n=>n.id===after.id);
  if (!note || note.checkUnavailable || memoryCheckVersion(note)!==memoryCheckVersion(after))
    throw conflict("Memory changed since verification");
  replaceCheck(id,notes,note,previous,write);
}

/** Newest first. */
export function listMemories(id: string): BotMemory[] {
  let names: string[] = [];
  try { names = readdirSync(memoryDir(id)); } catch { return []; }
  const checks = readChecks(id);
  return names.flatMap((name) => {
    const memoryId = name.replace(/\.md$/, "");
    if (!name.endsWith(".md") || !MEMORY_ID.test(memoryId)) return [];
    try {
      const file = join(memoryDir(id), name);
      const [first = "", ...rest] = readFileSync(file, "utf8").split("\n");
      // The optional second line keeps metadata and text in one atomic write.
      const marker = /^<!-- tianforge-memory ([A-Za-z0-9+/=]+) -->$/.exec(rest[0] ?? "");
      const meta: Pick<BotMemory, "summary" | "createdAt" | "source"> = {};
      if (marker) {
        try {
          const data = JSON.parse(Buffer.from(marker[1], "base64").toString());
          if (typeof data.summary === "string") meta.summary = data.summary;
          if (Number.isFinite(data.createdAt)) meta.createdAt = data.createdAt;
          if (typeof data.source?.session === "string") meta.source = data.source;
          rest.shift();
        } catch { /* Keep malformed hand-edited notes readable. */ }
      }
      const note: BotMemory = { ...meta, id: memoryId, title: first.replace(/^#\s*/, "").trim() || memoryId, body: rest.join("\n").trim(), updatedAt: statSync(file).mtimeMs };
      if (!checks) note.checkUnavailable = true;
      const check = checks?.[noteVersion(note)];
      if (check) note.check = check;
      return [note];
    } catch { return []; }
  }).sort((left, right) => right.updatedAt - left.updatedAt);
}

/** Saves a new memory, or replaces `memoryId`. */
type MemoryInput = Partial<BotMemory> & { title: string };
export function saveMemory(id: string, input: MemoryInput, write = writeMemoryFile): BotMemory {
  requireBot(id);
  return writeMemory(id,input,write);
}
function writeMemory(id:string,input:MemoryInput,write = writeMemoryFile) {
  const title = text(input.title, BOT_LIMITS.memoryTitle, "Memory title", true).replace(/\s+/g, " ");
  const body = text(input.body, BOT_LIMITS.memoryBody, "Memory text");
  const known = listMemories(id);
  if (input.id && !known.some((memory) => memory.id === input.id)) throw notFound(`Memory ${input.id} does not exist`);
  const previous = known.find(n => n.id === input.id);
  const summary = input.summary === undefined ? previous?.summary : input.summary;
  validateNote(title, body, summary);
  checkTitle(known, title, input.id);
  if (!input.id && known.length >= BOT_LIMITS.memories) throw memoryFull(BOT_LIMITS.memories);
  const memoryId = input.id ?? `m-${randomBytes(4).toString("hex")}`;
  mkdirSync(memoryDir(id), { recursive: true, mode: 0o700 });
  const file = join(memoryDir(id), memoryId + ".md");
  const meta = { summary:summary ? oneLine(summary) : undefined, source:input.source,
    createdAt:previous?.createdAt ?? input.createdAt ?? previous?.updatedAt ?? Date.now() };
  const marker = Buffer.from(JSON.stringify(meta)).toString("base64");
  write(file, "# " + title + "\n<!-- tianforge-memory " + marker + " -->\n\n" + body + "\n");
  return { ...meta, id: memoryId, title, body, updatedAt: statSync(file).mtimeMs };
}

export function deleteMemory(id: string, memoryId: string, write = writeMemoryFile): void {
  if (!MEMORY_ID.test(memoryId) || !existsSync(join(memoryDir(id), `${memoryId}.md`))) throw notFound("Memory no longer exists");
  write(join(memoryDir(id), `${memoryId}.md`), null);
}

/** Tasks can change their report destination, never their original merge grant. */
export function autoMergeGrant(bot: Bot, work: BotWork) {
  const auth = work.mergeAuthorization;
  if (!auth || !work.autoMerge || auth.chatId !== work.chatId || auth.engine !== (work.chatEngine ?? "pi") ||
      markedIncoming(work) || bot.guest) return;
  return bot.grants.find(g => sameGrant(g, work) && g.access === "write" && g.worktree &&
    g.autoMerge === work.autoMerge && (g.autoMergeRevision ?? "legacy") === auth.revision);
}

export function botView(bot: Bot): BotView {
  // Do not offer a resume button after a grant was revoked and later recreated.
  const works = visibleWork(readWorks(bot.id).reverse(), bot.paused).map(work =>
    work.autoMerge && !work.delivery && !autoMergeGrant(bot, work) ? { ...work, autoMerge: undefined } : work);
  return { ...bot, workspace: botWorkspace(bot.id), role: readRole(bot.id).trim(), interruptedRequests: interruptedRequests(bot.id), memories: listMemories(bot.id), works };
}

/** Makes sure the folder of a Bot's chats exists with private permissions. */
export function ensureWorkspace(id: string): string {
  return prepareWorkspace(requireBot(id).id);
}

function prepareWorkspace(id: string): string {
  const folder = botWorkspace(id);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (!lstatSync(folder).isDirectory()) throw badRequest("Bot workspace must be a directory");
  chmodSync(folder, 0o700);
  for (const name of ["notes", "inbox", "tmp"]) {
    // Leave existing files, links and directories as the user arranged them.
    try { mkdirSync(join(folder, name), { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  return folder;
}
