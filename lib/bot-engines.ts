// One interface over a work session in Pi, Claude or Codex: start or resume it, send a turn, stop it, and
// hear when it is active, asks the user something, or ends its turn. Claude and Codex go through the same
// runtimes as their chats, so the user can open the session and watch or take over.
/* eslint-disable @typescript-eslint/no-require-imports */
import { RELAY_PROVIDER } from "./bot-model-client";
import { HttpError } from "./http-error";
import { workConflict } from "./bot-work-access";
import type { WorkOwner } from "./bot-session-skills";
import { randomUUID } from "node:crypto";
import { DEV_TASK_WAKE } from "./dev-tasks-wake";
import { ASKING_TOOLS, type BotAsk, type BotEngine, type BotWork } from "./bot-types";

type ToolSignal = { id: string; name?: string; state: "running" | "ok" | "failed" | "ended" };
type PiRecord = { type: string; messages?: unknown; errorMessage?: string; toolCallId?: string; toolName?: string; isError?: boolean };

/** Only forward tool names and status codes to the Bot. No command lines, tool inputs or results. */
export function toolSignals(engine: BotEngine, record: PiRecord | ClaudeRecord | CodexMessage): ToolSignal[] {
  if (engine === "pi") {
    const event = record as PiRecord;
    if (event.toolCallId && (event.type === "tool_execution_start" || event.type === "tool_execution_end"))
      return [{ id: event.toolCallId, name: event.toolName, state: event.type === "tool_execution_start" ? "running" : event.isError ? "failed" : "ok" }];
  } else if (engine === "claude") {
    const event = record as ClaudeRecord, content = event.message?.content;
    if (!Array.isArray(content) || event.parentToolUseId) return [];
    const tools: ToolSignal[] = [];
    for (const block of content) {
      if (block?.type === "tool_use" && typeof block.id === "string") tools.push({ id: block.id, name: block.name, state: "running" });
      if (block?.type === "tool_result" && typeof block.tool_use_id === "string") tools.push({ id: block.tool_use_id, state: block.is_error ? "failed" : "ok" });
    }
    return tools;
  } else {
    const { method, params } = record as CodexMessage;
    const item = params?.item;
    if (item?.id && item.type && ["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "webSearch", "collabAgentToolCall"].includes(item.type)
        && (method === "item/started" || method === "item/completed")) {
      const failed = ["failed", "declined", "error"].includes(item.status ?? "") || !!item.exitCode || !!item.error || item.success === false;
      const ok = item.exitCode === 0 || item.status === "completed" || item.success === true;
      return [{ id: item.id, name: item.tool ?? item.type, state: method === "item/started" ? "running" : failed ? "failed" : ok ? "ok" : "ended" }];
    }
  }
  return [];
}

export type WorkerEvent =
  | { type: "childrenIdle" }
  | { type: "activity"; tools?: ToolSignal[] }
  /** Null when nothing is open any more. */
  | { type: "asking"; ask: BotAsk | null }
  | { type: "end"; status: "done" | "failed" | "stopped" | "interrupted"; text?: string; error?: string; issue?: BotWork["issue"] };

export interface WorkerSession {
  id: string;
  model?: BotWork["model"];
  /** Starts a turn; the session must be idle. */
  send(message: string): Promise<void>;
  steer?(message: string): Promise<void>;
  stop(): Promise<void>;
  busy(): boolean;
  background?(): number;
  /** Allows or refuses what the session asked. */
  reply?(askId: string, value: string): Promise<void>;
  answer(askId: string, allow: boolean): Promise<void>;
  watch(listener: (event: WorkerEvent) => void): () => void;
}
/** What decides how a session may work. */
export type WorkerSetup = Pick<BotWork, "engine" | "access" | "model" | "modelSource" | "effort" | "title"> & { owner?: WorkOwner; cwd: string; approvals: "ask" | "auto"; /** Edit tools stay inside it (Pi). */ root?: string };

export const BOT_READ_TOOLS = ["read", "grep", "find", "ls"];
export const BOT_WRITE_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"];
const modelFailure = (message?: string | null) => message ? {error:message} :
  {error:"模型请求失败", issue:{code:"oldModel" as const}};
const closedIssue = {code:"oldSession"} as const;
const CLOSED = "会话在完成前被关闭了；可以用 bot_send_work 让它继续";
const READ_ONLY = "这个活是只读的：不要修改文件，也不要运行会改东西的命令。换一种只读的方式，或把结论写进最后一条回复。";
const NO_USER = "没有人在这个会话里等着回答。把问题和你的建议写进最后一条回复，然后结束这一轮，Bot 会回答你。";

const clip = (value: unknown, max = 600) => { const line = (Array.isArray(value) ? value.join(" ") : String(value ?? "")).trim(); return line.length > max ? `${line.slice(0, max)}…` : line; };
const text = (content: unknown): string => typeof content === "string" ? content.trim()
  : Array.isArray(content) ? content.map((block) => block?.type === "text" ? String(block.text ?? "") : "").join("\n").trim() : "";

// Pi

type PiReply = { content?: unknown; stopReason?: string; errorMessage?: string };
/**
 * How a Pi turn ended. A tool that is cancelled ends the turn with an error rather than as aborted, so a
 * turn the Bot itself stopped (to send a correction) counts as stopped whatever it says.
 */
export function piEnd(last: PiReply | undefined, stopping: boolean): Extract<WorkerEvent, { type: "end" }> {
  if (last?.stopReason === "aborted" || (stopping && (!last || last.stopReason === "error"))) return { type: "end", status: "stopped", text: text(last?.content) };
  if (!last || last.stopReason === "error") return { type: "end", status: "failed", text: text(last?.content), ...modelFailure(last?.errorMessage) };
  return { type: "end", status: "done", text: text(last.content) };
}

type PiWrapper = {
  subagents?: { list(): {status:string}[] };
  sessionId: string; confine(root: string): Promise<void>; isAlive(): boolean; wakeState(): "idle" | "streaming" | "busy";
  send(command: Record<PropertyKey, unknown>): Promise<unknown>;
  getPendingUiRequests(): { id?: string; method?: string; title?: string; message?: string }[];
  onEvent(listener: (event: PiRecord) => void): () => void;
  onDestroy(listener: () => void): () => void;
};
// Loaded on use: rpc-manager imports the Bot extension, which leads back here.
export const piSessions = () => import("./rpc-manager") as unknown as Promise<{
  getRpcSession(id: string): PiWrapper | undefined;
  getOrStartRpcSession(id: string): Promise<PiWrapper>;
  startRpcSession(id: string, file: string, cwd: string, toolNames?: string[], owner?: WorkerSetup["owner"]): Promise<{ session: PiWrapper }>;
  subscribeRunningSessions(listener: () => void): () => void;
}>;

async function piSession(setup: WorkerSetup, id: string | null): Promise<WorkerSession> {
  const toolNames = setup.access === "read" ? BOT_READ_TOOLS : BOT_WRITE_TOOLS;
  let wrapper: PiWrapper;
  if (id) {
    wrapper = await (await piSessions()).getOrStartRpcSession(id);
    if (wrapper.wakeState() !== "idle") throw new Error("会话正在运行");
    // A session opened again starts with every tool.
    await wrapper.send({ type: "set_tools", toolNames });
  } else {
    const owner = setup.owner && { ...setup.owner, piModel: setup.model };
    try {
      wrapper = (await (await piSessions()).startRpcSession(`__bot_work__${randomUUID()}`, "", setup.cwd, toolNames, owner)).session;
    } catch (error) {
      if (error instanceof HttpError && error.details?.code === "worker_relay_unavailable")
        throw workConflict(error.message, { code: "relayUnavailable" });
      if (error instanceof HttpError && error.details?.code === "worker_default_missing")
        throw workConflict(error.message, { code: "modelDefaultMissing" });
      if (error instanceof HttpError && error.details?.code === "worker_model_unavailable")
        throw workConflict(error.message, { code: "modelUnavailable", params: { model: error.details.model ?? setup.model?.modelId ?? "" } });
      throw error;
    }
  }
  let model = setup.model;
  if (setup.owner || model) {
    const state = await wrapper.send({ type: "get_state" }) as { model?: { provider: string; id: string } };
    if (setup.modelSource === "relay" && (state.model?.provider !== RELAY_PROVIDER ||
        state.model.id !== model?.provider + "/" + model?.modelId))
      throw workConflict("Bot model relay unavailable", { code: "relayUnavailable" });
    if (!model && state.model) model = { provider: state.model.provider, modelId: state.model.id };
    if (model && state.model?.provider !== RELAY_PROVIDER && (state.model?.provider !== model.provider || state.model.id !== model.modelId)) {
      await wrapper.send({ type: "set_model", provider: model.provider, modelId: model.modelId, persist: false });
      const actual = await wrapper.send({ type: "get_state" }) as { model?: { provider: string; id: string } };
      if (actual.model?.provider !== model.provider || actual.model.id !== model.modelId)
        throw workConflict("Worker model does not match the planned model", { code: "preflightMismatch" });
    }
    if (model?.thinkingLevel) await wrapper.send({ type: "set_thinking_level", level: model.thinkingLevel });
  }
  if (!id) {
    await wrapper.send({ type: "set_session_name", name: setup.title });
  }
  if (setup.root) await wrapper.confine(setup.root);
  const open = (): BotAsk | null => {
    const [request] = wrapper.getPendingUiRequests();
    return request ? { id: request.id ?? "", text: clip([request.title, request.message].filter(Boolean).join("\n")) || "Question", answerable: request.method === "confirm", ...(request.method === "input" ? { question: true } : {}) } : null;
  };
  // Until the turn that was stopped has ended.
  let stopping = false;
  return {
    id: wrapper.sessionId, model,
    // The symbol keeps it from counting as the user: no reminder is resolved, a plain end is not notified.
    async send(message) { stopping = false; await wrapper.send({ type: "prompt", message, [DEV_TASK_WAKE]: true }); },
    async steer(message) { await wrapper.send({ type: "steer", message, [DEV_TASK_WAKE]: true }); },
    async stop() { stopping = true; await wrapper.send({ type: "abort" }); },
    background: () => wrapper.subagents?.list().filter(a=>a.status==="running").length ?? 0,
    busy: () => wrapper.wakeState() !== "idle",
    async reply(id, value) {
      if (open()?.id !== id || !open()?.question) throw new Error("问题已结束");
      await wrapper.send({ type: "extension_ui_response", id, value });
    },
    async answer(id, allow) { await wrapper.send({ type: "extension_ui_response", id, confirmed: allow }); },
    watch(listener) {
      let messages: unknown;
      const end = () => {
        const last = Array.isArray(messages) ? messages.findLast((message) => message?.role === "assistant") as PiReply | undefined : undefined;
        messages = undefined;
        listener(piEnd(last, stopping));
        stopping = false;
      };
      const offEvent = wrapper.onEvent((event) => {
        if (event.type === "agent_end") messages = event.messages;
        if (event.type === "extension_ui_request" || event.type === "extension_ui_closed") listener({ type: "asking", ask: open() });
        else if (event.type === "prompt_error") { messages = undefined; listener(stopping ? { type: "end", status: "stopped" } : { type: "end", status: "failed", ...modelFailure(event.errorMessage) }); stopping = false; }
        else if ((event.type === "agent_settled" || event.type === "prompt_done") && messages !== undefined && wrapper.wakeState() !== "streaming") end();
        else listener({ type: "activity", tools: toolSignals("pi", event) });
      });
      const offDestroy = wrapper.onDestroy(() => listener({ type: "end", status: "interrupted", error: CLOSED, issue:closedIssue }));
      return () => { offEvent(); offDestroy(); };
    },
  };
}

// Claude

type ClaudeRequest = { tool_name?: string; input?: { command?: unknown; file_path?: unknown; url?: unknown; questions?: { id?: string; question?: string }[] }; description?: string };
type ClaudeRecord = { type: string; subtype?: string; is_error?: boolean; interrupted?: boolean; result?: string; error?: string; request_id?: string; request?: ClaudeRequest; parentToolUseId?: string; message?: { content?: unknown } };
type ClaudeState = { sessionId: string; running: boolean; starting?: boolean; quiet?: boolean; nextEventSeq: number; incoming: Map<string, { request?: ClaudeRequest }>; tasks: Map<string, unknown> };
type ClaudeRuntime = {
  open(id: string, cwd: string, options?: { title?: string }): ClaudeState;
  get(id: string): ClaudeState | null;
  send(state: ClaudeState, input: { text: string; model: string; permissionMode: string; effort?: string }): Promise<unknown>;
  interrupt(state: ClaudeState): Promise<unknown>;
  respond(state: ClaudeState, id: string, answer: { decision: "allow" | "deny"; updatedInput?: object; message?: string }): void;
  subscribe(state: ClaudeState, listener: (record: ClaudeRecord) => void, after: number): () => void;
};
const claude = () => require("../server/agents/claude-chat-runtime.cjs") as ClaudeRuntime;

async function claudeSession(setup: WorkerSetup, id: string | null): Promise<WorkerSession> {
  const runtime = claude();
  if (id) {
    const { requireSession } = require("../server/agents/claude-sessions.cjs") as { requireSession(id: string, cwd: string): unknown };
    const terminals = require("../server/agents/terminal-manager.cjs") as { runtimeForSession(id: string): unknown };
    if (!runtime.get(id)) requireSession(id, setup.cwd);
    if (terminals.runtimeForSession(id)) throw new Error("这个会话正在 Claude 终端里打开：先关掉那个终端");
  }
  const state = runtime.open(id ?? randomUUID(), setup.cwd, { title: setup.title });
  const open = (): BotAsk | null => {
    const [first] = state.incoming;
    if (!first) return null;
    const { tool_name: tool = "Tool", input, description } = first[1].request ?? {};
    if (tool === "AskUserQuestion" && input?.questions?.length === 1 && input.questions[0].question)
      return { id: first[0], text: input.questions[0].question, question: true, answerable: false };
    return { id: first[0], text: `${tool}: ${clip(input?.command ?? input?.file_path ?? input?.url ?? description)}`, answerable: tool !== "AskUserQuestion" };
  };
  // The title of the work instead of the start of its instructions; possible once Claude wrote the session.
  let named = !!id;
  const name = () => {
    if (named) return;
    named = true;
    try { (require("../server/agents/claude-sessions.cjs") as { rename(id: string, cwd: string, name: string): unknown }).rename(state.sessionId, setup.cwd, setup.title); } catch { /* It keeps its own title. */ }
  };
  const permissionMode = setup.access === "read" ? "default" : setup.approvals === "auto" ? "bypassPermissions" : "acceptEdits";
  let stopping = false;
  return {
    id: state.sessionId,
    async send(message) { state.quiet = true; await runtime.send(state, { text: message, model: setup.model?.provider ? "" : setup.model?.modelId ?? "", permissionMode, effort: setup.effort ?? "" }); },
    async stop() {
      if (!state.running && !state.tasks.size) return;
      stopping = true;
      try { await runtime.interrupt(state); } finally { stopping = false; }
    },
    background: () => state.tasks.size,
    busy: () => !!(state.running || state.starting || state.tasks.size),
    async reply(id, value) {
      const ask = open();
      if (!ask?.question || ask.id !== id) throw new Error("问题已结束");
      runtime.respond(state, id, { decision: "allow", updatedInput: { ...state.incoming.get(id)?.request?.input, answers: { [ask.text]: value } } });
    },
    async answer(id, allow) { runtime.respond(state, id, { decision: allow ? "allow" : "deny" }); },
    watch(listener) {
      let reply = "", ended: Extract<WorkerEvent, { type: "end" }> | null = null, timer: ReturnType<typeof setTimeout> | undefined;
      // Background agents outlive the turn that started them, and Claude goes on when they finish.
      const settle = () => {
        clearTimeout(timer);
        if (!ended || state.running || state.tasks.size) return;
        timer = setTimeout(() => { if (ended && !state.running && !state.tasks.size) { const event = ended; ended = null; listener(event); } }, 1500);
      };
      const off = runtime.subscribe(state, (record) => {
        listener({ type: "activity", tools: toolSignals("claude", record) });
        if (record.type === "assistant" && !record.parentToolUseId) reply = text(record.message?.content) || reply;
        else if (record.type === "control_request") {
          const asks = ASKING_TOOLS.has(record.request?.tool_name ?? "");
          if (record.request?.tool_name === "AskUserQuestion" && open()?.question) listener({ type: "asking", ask: open() });
          else if (record.request?.tool_name === "ExitPlanMode") listener({ type: "asking", ask: open() });
          else if (asks || setup.access === "read") runtime.respond(state, String(record.request_id), { decision: "deny", message: asks ? NO_USER : READ_ONLY });
          else listener({ type: "asking", ask: open() });
        } else if (record.type === "pi/resolved") listener({ type: "asking", ask: open() });
        else if (record.type === "result") {
          ended = record.interrupted ? { type: "end", status: "stopped", text: reply } : record.is_error ? { type: "end", status: "failed", text: reply, ...modelFailure(record.result) } : { type: "end", status: "done", text: reply };
          reply = "";
          name();
          settle();
        } else if (record.type === "system" && record.subtype === "task_notification") settle();
        else if (record.type === "pi/closed" || record.type === "pi/stopped") {
          if (ended) { ended = null; clearTimeout(timer); }
          // With only background agents left, stopping them ends the process.
          if (stopping && record.type === "pi/stopped") listener({ type: "end", status: "stopped", text: reply });
          else listener({ type: "end", status: "interrupted", issue:record.error ? {code:"engineClosed",params:{engine:"Claude",reason:record.error}} : closedIssue, error: record.error ? `Claude 退出了：${record.error}` : CLOSED });
        }
      }, state.nextEventSeq - 1);
      return () => { clearTimeout(timer); off(); state.quiet = false; };
    },
  };
}

// Codex

type CodexMessage = { id?: number | string; method: string; params?: { item?: { id?: string; type?: string; text?: string; tool?: string; status?: string; error?: unknown; success?: boolean; exitCode?: number | null; changes?: { path?: string }[] }; turn?: { status?: string; error?: { message?: string } }; error?: string | { message?: string } } };
type CodexRequest = { method: string; params?: { itemId?: string; command?: unknown; reason?: string | null; message?: string; questions?: { id?: string; question?: string }[] } };
type CodexState = { onWorkerChildrenChanged?: () => void; child: import("node:child_process").ChildProcess; agents?: {list(): {status:string}[]}; threadId: string; activeTurnId: string | null; quiet?: boolean; nextEventSeq: number; incoming: Map<string, CodexRequest>; request(method: string, params: object): Promise<unknown> };
type CodexRuntime = {
  start(input: { threadId: string; cwd: string; model: string | null; approvalPolicy: string; sandbox: string }): CodexState & { ready: Promise<unknown> };
  create(input: { botWorker: boolean; owner?: WorkOwner; cwd: string; model: string | null; approvalPolicy: string; sandbox: string }): Promise<CodexState>;
  get(id: string): CodexState | null;
  prompt(state: CodexState, text: string, model: string | null, approvalPolicy: string, images: string[], messageId: null, effort: string | null, serviceTier: null, sandbox: string): Promise<unknown>;
  steer(state: CodexState, message: string): Promise<unknown>;
  stopAndWait(id: string): Promise<boolean>;
  interrupt(state: CodexState): Promise<unknown>;
  respond(state: CodexState, id: string, answer: object): void;
  subscribe(state: CodexState, listener: (message: CodexMessage) => void, after: number): () => void;
};
const codex = () => require("../server/agents/codex-app-server.cjs") as CodexRuntime;

async function codexSession(setup: WorkerSetup, id: string | null): Promise<WorkerSession> {
  const runtime = codex();
  const model = setup.model?.provider ? null : setup.model?.modelId || null;
  // Reading runs freely in a sandbox that cannot write; writing asks only for what lies outside its folder.
  const sandbox = setup.access === "read" ? "read-only" : "workspace-write";
  const approvalPolicy = setup.access === "read" || setup.approvals === "auto" ? "never" : "on-request";
  const files = new Map<string, string>();
  let state: CodexState;
  if (id) {
    const terminals = require("../server/agents/terminal-manager.cjs") as { runtimeForSession(id: string): unknown };
    if (terminals.runtimeForSession(id)) throw new Error("这个会话正在 Codex 终端里打开：先关掉那个终端");
    const started = runtime.start({ threadId: id, cwd: setup.cwd, model, approvalPolicy, sandbox });
    await started.ready;
    state = started;
  } else state = await runtime.create({ botWorker: true, owner: setup.owner, cwd: setup.cwd, model, approvalPolicy, sandbox });
  const open = (): BotAsk | null => {
    const [first] = state.incoming;
    if (!first) return null;
    const [id, { method, params }] = first;
    if (method === "item/tool/requestUserInput" && params?.questions?.length === 1 && params.questions[0].id && params.questions[0].question)
      return { id, text: params.questions[0].question, question: true, answerable: false };
    const what = method.includes("commandExecution") ? `Command: ${clip(params?.command)}` : method.includes("fileChange") ? `Edit files: ${files.get(params?.itemId ?? "") || "see its chat"}` : params?.questions?.[0]?.question ?? params?.message ?? method;
    return { id, text: clip([what, params?.reason].filter(Boolean).join("\n")), answerable: /(?:commandExecution|fileChange)\/requestApproval$/.test(method) };
  };
  let closed = false;
  const background = () => closed ? 0 : state.agents?.list().filter(a => a.status === "running").length ?? 0;
  return {
    id: state.threadId,
    async send(message) {
      state.quiet = true;
      await runtime.prompt(state, message, model, approvalPolicy, [], null, setup.effort || null, null, sandbox);
      if (!id) void state.request("thread/name/set", { threadId: state.threadId, name: setup.title }).catch(() => undefined);
    },
    async steer(message) { await runtime.steer(state, message); },
    async stop() {
      if (state.activeTurnId) await runtime.interrupt(state);
      if (!background()) return;
      // Interrupting the parent alone leaves child threads running. Only stop
      // this task's original app-server, never a replacement for the same ID.
      if (runtime.get(state.threadId) !== state) throw new Error("Codex runtime changed");
      await runtime.stopAndWait(state.threadId);
      if (state.child.exitCode === null && state.child.signalCode === null) throw new Error("Codex is still running");
      closed = true;
    },
    background,
    busy: () => !closed && (!!state.activeTurnId || background() > 0),
    async reply(id, value) {
      const key = state.incoming.get(id)?.params?.questions?.[0]?.id;
      if (!key || open()?.id !== id || !open()?.question) throw new Error("问题已结束");
      runtime.respond(state, id, { answers: { [key]: { answers: [value] } } });
    },
    async answer(id, allow) { runtime.respond(state, id, { decision: allow ? "accept" : "decline" }); },
    watch(listener) {
      let reply = "";
      const changed = () => { if (!background()) listener({ type: "childrenIdle" }); };
      state.onWorkerChildrenChanged = changed;
      const off = runtime.subscribe(state, (message) => {
        listener({ type: "activity", tools: toolSignals("codex", message) });
        if (message.id != null) {
          if (setup.access === "read" && /requestApproval$/.test(message.method)) {
            try { runtime.respond(state, String(message.id), { decision: "decline" }); return; } catch { /* Then the user decides. */ }
          }
          listener({ type: "asking", ask: open() });
        } else if (message.method === "serverRequest/resolved") listener({ type: "asking", ask: open() });
        else if (message.method === "item/started" && message.params?.item?.type === "fileChange") files.set(message.params.item.id ?? "", clip(message.params.item.changes?.map((change) => change.path).join(", ")));
        else if (message.method === "item/completed" && message.params?.item?.type === "agentMessage") reply = message.params.item.text?.trim() || reply;
        else if (message.method === "turn/completed") {
          const turn = message.params?.turn, result = reply;
          reply = "";
          if (turn?.error || turn?.status === "failed") listener({ type: "end", status: "failed", text: result, ...modelFailure(turn?.error?.message) });
          else listener({ type: "end", status: turn?.status === "interrupted" ? "stopped" : "done", text: result });
        } else if (message.method === "codex/closed") {
          closed = true;
          const error = message.params?.error;
          listener({ type: "end", status: "interrupted", issue:{code:"engineClosed",params:{engine:"Codex",reason:typeof error==="string"?error:error?.message??""}}, error: `Codex 退出了：${typeof error === "string" ? error : error?.message ?? "未知原因"}` });
        }
      }, state.nextEventSeq - 1);
      return () => {
        if (state.onWorkerChildrenChanged === changed) delete state.onWorkerChildrenChanged;
        off();
        state.quiet = false;
      };
    },
  };
}

const ENGINES: Record<BotEngine, (setup: WorkerSetup, id: string | null) => Promise<WorkerSession>> = { pi: piSession, claude: claudeSession, codex: codexSession };
/** `id` null starts a new session. */
const opening = new Map<string, Promise<WorkerSession>>();
export function openWorker(setup: WorkerSetup, id: string | null): Promise<WorkerSession> {
  if (!id) return ENGINES[setup.engine](setup, null);
  const key = JSON.stringify([setup.engine, id, setup.cwd, setup.access, setup.approvals, setup.root, setup.model, setup.effort]);
  const pending = opening.get(key);
  if (pending) return pending;
  // The ordinary runtimes own the writer locks. Coalesce Bot setup too, including Pi's tool restore.
  const start = ENGINES[setup.engine](setup, id).finally(() => opening.delete(key));
  opening.set(key, start);
  return start;
}

/** Whether a session is in the middle of something, whoever started it. Starts nothing. */
export function sessionState(engine: BotEngine, id: string, snapshot?: { state: string } | null): "running" | "waiting" | "idle" {
  if (engine === "pi") {
    const wrapper = globalThis.__piSessions?.get(id);
    if (!wrapper?.isAlive()) return "idle";
    // Match the project list. A prompt can be accepted while sub-agents still run.
    return wrapper.getPendingUiRequests().length ? "waiting" : wrapper.isRunning() ? "running" : "idle";
  }
  const { runtimeForSession } = require("../server/agents/session-reads.cjs");
  const state = (snapshot === undefined ? runtimeForSession(engine, id) : snapshot)?.state;
  return state === "approval" ? "waiting" : state === "running" ? "running" : "idle";
}

const UNITS: Record<string, number> = { d: 86_400_000, 天: 86_400_000, h: 3_600_000, 小: 3_600_000, m: 60_000, 分: 60_000, s: 1000, 秒: 1000 };
/** When a refused request may work again, for errors about a usage limit; null for every other error. */
export function limitResetAt(error: string, now = Date.now()): number | null {
  if (!/usage limit|rate.?limit|hit your limit|limit reached|too many requests|\b429\b|quota|insufficient_quota|限额|额度|限流/i.test(error)) return null;
  // A quota that needs money or a new key does not come back by waiting, and neither does a full context.
  if (/billing|insufficient_quota|payment|余额|欠费|充值|context/i.test(error)) return null;
  const epoch = error.match(/\b(1[6-9]\d{8})(\d{3})?\b/);
  if (epoch) { const at = Number(epoch[1]) * 1000; if (at > now) return at + 60_000; }
  // "in 3 days 4 hours", "after 30s", "1 小时 20 分钟后"
  const span = (error.match(/(?:in|after|retry|wait)\D{0,12}((?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])[\s,]*(?:and\s+)?)+)/i) ?? error.match(/((?:\d+\s*(?:天|个?小时|分钟?|秒)\s*)+)[之以]?后/))?.[1];
  if (span) return now + 30_000 + [...span.matchAll(/(\d+(?:\.\d+)?)\s*个?([a-z天小分秒])/gi)].reduce((sum, [, amount, unit]) => sum + Number(amount) * UNITS[unit.toLowerCase()], 0);
  // "try again at Dec 31st, 2026 9:05 AM"
  const dated = error.match(/\bat ([a-z]{3,9} \d{1,2})(?:st|nd|rd|th)?,? (\d{4}),? (\d{1,2}:\d{2}\s*(?:am|pm)?)/i), date = dated ? Date.parse(`${dated[1]}, ${dated[2]} ${dated[3]}`) : NaN;
  if (date > now) return date + 60_000;
  const clock = error.match(/(?:resets?\s*(?:at\s*)?|(?:again|retry)\s+at\s+)(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (clock) {
    const hour = (Number(clock[1]) % 12) + (/pm/i.test(clock[3] ?? "") ? 12 : 0), at = new Date(now);
    at.setHours(clock[3] ? hour : Number(clock[1]), Number(clock[2] ?? 0), 0, 0);
    if (at.getTime() <= now) at.setDate(at.getDate() + 1);
    return at.getTime() + 60_000;
  }
  return /用尽|用完|耗尽/.test(error) ? null : now + 15 * 60_000;
}
