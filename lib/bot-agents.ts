// Claude and Codex as a Bot's own agent. When one of their processes starts in a Bot's folder it gets the Bot's
// rules, role and state as instructions and its tools over MCP: server/bot-tools-mcp.cjs, which the agent runs,
// passes the calls on to POST /api/bot-tools (server/bot-tools-api.cjs), which ends up in `call` below.
// The runtimes are CJS that the custom server also loads, so all of this hangs on globalThis.
/* eslint-disable @typescript-eslint/no-require-imports */
import { randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { validateToolArguments, type Tool, type ToolCall } from "@earendil-works/pi-ai";
import { sessionSkills } from "./bot-session-skills";
import { stageSkills } from "./bot-skill-stage";
import { BOT_GUIDELINES } from "./bot-context";
import { allBots, botIdOfCwd, getBot, isWorkspaceWorker, readRole, readWorks, requireBot, writeLaunchFile } from "./bot-store";
import { botNote, botTools, type BotCaller } from "./bot-tools";
import { botRunNotice, botsChanged, botWork, noteBotUserAction } from "./bots";
import { conflict, notFound } from "./http-error";
import { ASKING_TOOLS, BOT_WORK_ENDED, type BotDeliveryRequest, type BotEngine, type BotQuestion } from "./bot-types";

export const BOT_MCP_NAME = "tianforge_bot";
type CliEngine = Exclude<BotEngine, "pi">;
/** The part of a runtime's session used here; Codex names a new one only after it has started. */
export type CliState = { sessionId?: string; threadId?: string | null; cwd: string; /** When a run began that no one typed. */ botWake?: number };
export interface BotLaunch {
  /** Rules, role and state. */
  prompt: string;
  effort: string;
  /** Projects it may read, besides its own folder. */
  folders: string[];
  mcp: { name: string; tools: string[]; command: string; args: string[]; env: Record<string, string> };
  /** Claude: `prompt` and `mcp` as private files. */
  files: { prompt: string; mcp: string };
  /** Its process ended: the token and files go. */
  done(): void;
}
type Asked = BotQuestion & { botId: string; answer(option: string | undefined): void };
type Shared = {
  tokens: Map<string, { botId: string; engine: CliEngine; state: CliState }>;
  questions: Map<string, Asked>;
  sessionSkills: typeof sessionSkills;
  stageSkills: typeof stageSkills;
  launch(engine: CliEngine, state: CliState): BotLaunch | null;
  call(token: unknown, method: unknown, params: unknown, signal: AbortSignal): Promise<unknown>;
  /** Whether the end of this run is no news for the user. */
  quiet(state: CliState): boolean;
  /** Whether nobody has to hear that it asks for permission: `what` is Claude's tool or Codex's request. */
  quietAsk(state: CliState & { quiet?: boolean }, what: string | undefined): boolean;
  userAction(id: string, cwd: string, kind: "abort" | "prompt"): void;
};
declare global { var __tianforgeBotAgents: Shared | undefined }

const idOf = (state: CliState) => state.sessionId ?? state.threadId ?? "";
function launch(engine: CliEngine, state: CliState): BotLaunch | null {
  const botId = botIdOfCwd(state.cwd), bot = botId ? getBot(botId) : null;
  if (!bot || isWorkspaceWorker(idOf(state))) return null;
  const { tokens } = shared(), token = randomBytes(24).toString("hex"), name = randomBytes(6).toString("hex");
  tokens.set(token, { botId: bot.id, engine, state });
  const role = readRole(bot.id).trim();
  const prompt = [
      ...BOT_GUIDELINES.map((rule) => `- ${rule}`),
      `- 上面这些 bot_ 开头的工具来自 MCP 服务器 ${BOT_MCP_NAME}。它们需要用户决定时会自己问用户，可能要等很久。项目里的文件只读，不要直接修改。`,
      "- 下面的职责和状态是这个进程启动时的，之后可能变了：派活、汇报或回答进展前用 bot_state 重新读，以它为准。回答约定或偏好前调用 bot_state，query 传问题关键词，以便优先读取相关记忆。",
      ...(role ? ["", "# 你的职责（只有用户能改）", role] : []),
      "", botNote(bot.id,"",idOf(state)),
    ].join("\n");
  const mcp = { name: BOT_MCP_NAME, tools: botTools(callerOf(bot.id, engine, state)).map((tool) => tool.name),
    command: process.execPath, args: [join(process.cwd(), "server", "bot-tools-mcp.cjs")],
    env: { TIANFORGE_BOT_TOOLS_URL: (require("../server/local-url.cjs") as { localUrl(path: string): string }).localUrl("/api/bot-tools"), TIANFORGE_BOT_TOOLS_TOKEN: token } };
  const files = engine === "claude" ? { prompt: writeLaunchFile(bot.id, `${name}.md`, prompt),
    mcp: writeLaunchFile(bot.id, `${name}.json`, JSON.stringify({ mcpServers: { [mcp.name]: { command: mcp.command, args: mcp.args, env: mcp.env } } })) } : { prompt: "", mcp: "" };
  return {
    prompt, mcp, files,
    done() { tokens.delete(token); for (const file of Object.values(files)) if (file) rmSync(file, { force: true }); },
    effort: bot.agent.engine === engine ? bot.agent.effort : "",
    folders: bot.grants.filter((grant) => !grant.machine).map((grant) => grant.projectRoot).filter((folder) => existsSync(folder)),
  };
}

function askBot(botId: string, chatId: string, engine: BotEngine, question: string, detail: string, options: string[], signal?: AbortSignal, approval?: BotQuestion["approval"]) {
  return new Promise<string | undefined>((resolve, reject) => {
    const { questions } = shared(), id = `q-${randomBytes(5).toString("hex")}`;
    const end = () => { questions.delete(id); signal?.removeEventListener("abort", gone); botsChanged(); };
    const gone = () => { end(); reject(new Error("提问已取消")); };
    if (signal?.aborted) return reject(new Error("提问已取消"));
    signal?.addEventListener("abort", gone, { once: true });
    questions.set(id, { id, botId, chatId, engine, approval, question, detail, options, createdAt: Date.now(), answer(option) { end(); resolve(option); } });
    botsChanged();
  });
}

function callerOf(botId: string, engine: CliEngine, state: CliState): BotCaller {
  const ask = (question: string, detail: string, options: string[], signal?: AbortSignal, approval?: BotQuestion["approval"]) =>
    askBot(botId, idOf(state), engine, question, detail, options, signal, approval);
  return { botId, engine, cwd: state.cwd, chatId: () => idOf(state),
    confirm: async (question, detail, signal, approval) => await ask(question, detail, [YES, NO], signal, approval) === YES,
    choose: (question, options, signal, approval) => ask(question, "", options, signal, approval) };
}
const YES = "yes", NO = "no";

async function call(token: unknown, method: unknown, params: unknown, signal: AbortSignal): Promise<unknown> {
  const access = typeof token === "string" ? shared().tokens.get(token) : undefined;
  if (!access) throw notFound("Unknown Bot chat");
  requireBot(access.botId);
  const tools = botTools(callerOf(access.botId, access.engine, access.state));
  if (method === "tools/list") return { tools: tools.map(({ name, description, parameters }) => ({ name, description, inputSchema: parameters })) };
  const { name, arguments: input } = (params ?? {}) as { name?: string; arguments?: unknown };
  const tool = method === "tools/call" ? tools.find((item) => item.name === name) : undefined;
  if (!tool) throw notFound(`Unknown tool ${String(name ?? method)}`);
  const content = (value: string, isError = false) => ({ content: [{ type: "text", text: value }], ...(isError ? { isError } : {}) });
  try {
    // Pi checks the arguments of its tools itself.
    const value = await tool.run(validateToolArguments(tool as unknown as Tool, { type: "toolCall", id: "", name: tool.name, arguments: (input ?? {}) as ToolCall["arguments"] }), signal); return content(typeof value === "string" ? value : JSON.stringify(value)); }
  catch (error) { return content(error instanceof Error ? error.message : String(error), true); }
}

/** What the chats of a Bot ask the user right now, oldest first. */
export const botQuestions = (botId?: string): BotQuestion[] => [...shared().questions.values()].filter((item) => !botId || item.botId === botId)
  .map(({ id, chatId, engine, question, detail, options, createdAt, delivery, approval }) => ({ id, chatId, engine, question, detail, options, createdAt, approval, ...(delivery ? { delivery } : {}) }));
/** Persistent delivery cards are visible in the inbox but never gate a chat's report queue. */
export function botInboxQuestions(botId: string): BotQuestion[] {
  const questions = botQuestions(botId);
  for (const work of readWorks(botId)) {
    const card = work.pendingDelivery;
    if (!card || work.delivery || work.endedAt !== card.endedAt || !BOT_WORK_ENDED.has(work.status)) continue;
    const {id, chatId, engine, delivery, createdAt} = card;
    questions.push({id, chatId, engine, delivery, createdAt, question: work.title, detail: "", options: [delivery.action, "reject"]});
  }
  return questions.sort((a,b) => a.createdAt - b.createdAt);
}

export function answerBotQuestion(botId: string, id: string, option: string, version?: string): void {
  const asked = shared().questions.get(id);
  if (!asked || asked.botId !== botId) throw notFound("This question is no longer open");
  if (!asked.options.includes(option)) throw notFound("Unknown answer");
  if (asked.delivery && option === asked.delivery.action && version !== asked.delivery.version) {
    throw conflict("Refresh the diff and review this request again.");
  }
  asked.answer(option);
}
/** The Bot was deleted: nobody can answer it any more. */
export function withdrawBotQuestions(botId: string): void {
  for (const asked of [...shared().questions.values()]) if (asked.botId === botId) asked.answer(undefined);
}

function shared(): Shared {
  const current = globalThis.__tianforgeBotAgents ??= { tokens: new Map(), questions: new Map() } as unknown as Shared;
  // Again after a hot reload: the runtimes call what is here now.
  if (current.launch !== launch) Object.assign(current, { launch, call, sessionSkills, stageSkills,
    quiet: (state: CliState) => {
      const notice = botRunNotice(idOf(state), state.cwd, state.botWake ?? 0);
      return state.botWake === undefined ? !!botIdOfCwd(state.cwd) && notice === "skip" : notice !== "notify";
    },
    quietAsk: (state: CliState & { quiet?: boolean }, what = "") => {
      const own = botIdOfCwd(state.cwd);
      if (own && !isWorkspaceWorker(idOf(state))) return getBot(own)?.notify.waiting === false;
      if (!state.quiet) return false;
      for (const bot of allBots()) {
        const work = readWorks(bot.id).find((item) => item.sessionId === idOf(state) && !BOT_WORK_ENDED.has(item.status));
        // What the server refuses by itself (lib/bot-engines.ts) is no question.
        if (work) return !bot.notify.waiting || ASKING_TOOLS.has(what) || (work.access === "read" && (work.engine === "claude" || /requestApproval$/.test(what)));
      }
      return false;
    },
    userAction: noteBotUserAction });
  return current;
}
/** Makes the hooks available to the runtimes; called wherever Bots are first needed. */
export const installBotAgents = (): void => { shared(); };

/** During a hot reload older tools expect a boolean. Never let them take a card for consent. */
export async function requestDelivery(caller: BotCaller, request: Omit<BotDeliveryRequest, "version">, signal?: AbortSignal) {
  const manager = botWork();
  if ("version" in request || typeof manager.requestDelivery !== "function")
    throw conflict("The delivery tool changed. Keep the worktree and restart the Bot service before requesting approval again.");
  return manager.requestDelivery(caller.botId, {id: caller.chatId(), engine: caller.engine}, request, signal);
}
