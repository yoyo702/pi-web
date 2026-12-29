import type { RecordedFileChange } from "../turn-changes";
import type { SubAgentModelInfo } from "../sub-agent-model";
/** Adapts Codex app-server events into renderable agent conversation items (Claude Chat uses the same items). */
export type CodexConversationItem =
  // `turnId`: the Codex turn a user message started (forking from the message keeps the turns before it).
  | { id: string; kind: "message"; role: "user" | "assistant"; text: string; /** When it was said, in ms. */ at?: number; streaming?: boolean; pending?: boolean; turnId?: string }
  | { id: string; kind: "reasoning"; summary: string; content: string }
  | { id: string; kind: "command"; command: string; cwd?: string; output?: string; exitCode?: number | null; durationMs?: number | null; status?: string; done: boolean }
  | { id: string; kind: "fileChange"; files: string[]; diff?: string; done: boolean; isError?: boolean; changes?: RecordedFileChange[] }
  | { id: string; kind: "plan"; text: string; streaming?: boolean }
  | { id: string; kind: "review"; text: string; done: boolean }
  // A tool call shown with its input and result; `diff` is a unified diff of the edit.
  | { id: string; kind: "toolCall"; toolName: string; input: Record<string, unknown>; output?: string; isError?: boolean; diff?: string; done: boolean; resultConfirmed?: boolean; recordedChange?: RecordedFileChange }
  | { id: string; kind: "notice"; text: string; tone?: "error" }
  // The agent's task list; each update replaces it and moves it to the latest position.
  | { id: string; kind: "todo"; explanation?: string; steps: TodoStep[] }
  // A call to Codex's sub-agent tools (spawn, wait, close…) and the agents it names.
  | { id: string; kind: "agents"; tool: string; task?: string; agents: SubAgentState[]; done: boolean; failed?: boolean };

export type TodoStep = { text: string; status: "pending" | "inProgress" | "completed" };
/** `status`: Codex's (`pendingInit`, `running`, `completed`, `errored`, `interrupted`, `shutdown`, `notFound`); `message`: its latest or final message. */
export type SubAgentState = SubAgentModelInfo & { id: string; name?: string; status?: string; message?: string };
type FileChange = { path?: string; kind?: { type?: string; move_path?: string | null }; diff?: string };

type AppItem = { server?: string; arguments?: unknown; result?: { content?: unknown[] } | null; error?: { message?: string } | null; contentItems?: unknown[] | null; success?: boolean | null; query?: string; id?: string; clientId?: string; type?: string; model?: string | null; reasoningEffort?: string | null; text?: string; tool?: string; prompt?: string | null; receiverThreadIds?: string[]; agentsStates?: Record<string, { status?: string; message?: string | null } | undefined>; kind?: string; agentThreadId?: string; agentPath?: string; command?: string; cwd?: string; aggregatedOutput?: string | null; exitCode?: number | null; durationMs?: number | null; status?: string; changes?: FileChange[]; summary?: string[]; content?: (string | { type?: string; text?: string })[] };
type AppEvent = { method?: string; params?: { startedAtMs?: number; completedAtMs?: number; item?: AppItem; itemId?: string; delta?: string; turnId?: string; text?: string; explanation?: string | null; plan?: { step?: string; status?: string }[] } };

/** What was run, without the shell that Codex starts for it: `zsh -lc` and one word, quoted in pieces. */
export function shellCommand(command: string): string {
  const word = /^(?:\S*\/)?(?:ba|z)?sh -l?c ([\s\S]+)$/.exec(command.trim())?.[1];
  if (!word) return command;
  let inner = "", quote = "";
  for (let at = 0; at < word.length; at++) {
    const char = word[at], next = word[at + 1];
    if (char === quote) quote = "";
    else if (!quote && (char === "'" || char === '"')) quote = char;
    else if (char === "\\" && next !== undefined && (!quote || (quote === '"' && '"\\$`'.includes(next)))) { inner += next; at++; }
    else if (!quote && /\s/.test(char)) return command;
    else inner += char;
  }
  return quote ? command : inner;
}

function upsert(items: CodexConversationItem[], item: CodexConversationItem) {
  const index = items.findIndex((candidate) => candidate.id === item.id);
  return index < 0 ? [...items, item] : items.map((candidate, candidateIndex) => candidateIndex === index ? item : candidate);
}

/** Moves the item to the end, where the latest update is. */
export function upsertLast(items: CodexConversationItem[], item: CodexConversationItem) {
  return [...items.filter((candidate) => candidate.id !== item.id), item];
}

function contentLines(text: string, prefix: string) { return text ? text.replace(/\n$/, "").split("\n").map((line) => `${prefix}${line}`) : []; }
/**
 * A unified diff for Codex file changes. Codex gives an update as hunks without
 * file headers, and an added or deleted file as its whole content.
 */
export function codexFileDiff(changes: FileChange[]): string | undefined {
  const parts = changes.flatMap((change) => {
    const path = change.path ?? "file";
    const diff = change.diff ?? "";
    if (change.kind?.type === "add") { const lines = contentLines(diff, "+"); return [`--- /dev/null`, `+++ b/${path}`, `@@ -0,0 +1,${lines.length} @@`, ...lines]; }
    if (change.kind?.type === "delete") { const lines = contentLines(diff, "-"); return [`--- a/${path}`, `+++ /dev/null`, `@@ -1,${lines.length} +0,0 @@`, ...lines]; }
    if (!diff) return [];
    return diff.startsWith("--- ") ? [diff.replace(/\n$/, "")] : [`--- a/${path}`, `+++ b/${change.kind?.move_path || path}`, diff.replace(/\n$/, "")];
  });
  return parts.length ? parts.join("\n") : undefined;
}

const TODO_STATUS: Record<string, TodoStep["status"]> = { pending: "pending", inProgress: "inProgress", in_progress: "inProgress", completed: "completed" };
export function todoStatus(status: unknown): TodoStep["status"] { return TODO_STATUS[String(status)] ?? "pending"; }

const AGENTS_CALL_TITLE: Record<string, [running: string, done: string]> = {
  spawnAgent: ["Starting a sub-agent", "Started a sub-agent"],
  wait: ["Waiting for sub-agents", "Waited for sub-agents"],
  sendInput: ["Messaging a sub-agent", "Messaged a sub-agent"],
  sendMessage: ["Messaging a sub-agent", "Messaged a sub-agent"],
  followupTask: ["Giving a sub-agent a follow-up task", "Gave a sub-agent a follow-up task"],
  resumeAgent: ["Resuming a sub-agent", "Resumed a sub-agent"],
  interruptAgent: ["Interrupting a sub-agent", "Interrupted a sub-agent"],
  closeAgent: ["Closing a sub-agent", "Closed a sub-agent"],
  listAgents: ["Listing sub-agents", "Listed sub-agents"],
};
export function agentsCallTitle(item: Pick<Extract<CodexConversationItem, { kind: "agents" }>, "tool" | "done" | "failed">): string {
  const [running, done] = AGENTS_CALL_TITLE[item.tool] ?? ["Using sub-agents", "Used sub-agents"];
  return item.failed ? `${running} failed` : item.done ? done : `${running}…`;
}
const SUB_AGENT_STATE_LABEL: Record<string, string> = { pendingInit: "Starting", running: "Running", completed: "Done", errored: "Failed", interrupted: "Stopped", shutdown: "Closed", notFound: "Not found" };
export function subAgentStateLabel(status: string | undefined): string { return status ? SUB_AGENT_STATE_LABEL[status] ?? status : ""; }

// spawn_agent prompts can come back encrypted; those are not shown.
const encryptedPrompt = (text: string) => /^gAAAA[\w-]{40,}={0,2}$/.test(text.trim());
const agentPathName = (path: string | undefined) => path?.split("/").filter(Boolean).at(-1);
/** A sub-agent's name from the latest card that knows it: calls after the spawn name agents by thread id only. */
function knownAgent(items: CodexConversationItem[], id: string): SubAgentState | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    const agent = item.kind === "agents" ? item.agents.find((agent) => agent.id === id) : undefined;
    if (agent) return agent;
  }
  return undefined;
}

export function reduceCodexEvent(items: CodexConversationItem[], event: AppEvent): CodexConversationItem[] {
  const item = event.params?.item;
  if (event.method === "item/commandExecution/outputDelta" && event.params?.itemId && event.params.delta) {
    const previous = items.find((candidate) => candidate.id === event.params?.itemId);
    if (previous?.kind !== "command") return items;
    return upsert(items, { ...previous, output: `${previous.output ?? ""}${event.params.delta}` });
  }
  if (event.method === "item/reasoning/summaryTextDelta" && event.params?.itemId && event.params.delta) {
    const previous = items.find((candidate) => candidate.id === event.params?.itemId);
    const summary = previous?.kind === "reasoning" ? previous.summary + event.params.delta : event.params.delta;
    const content = previous?.kind === "reasoning" ? previous.content : "";
    return upsert(items, { id: event.params.itemId, kind: "reasoning", summary, content });
  }
  if (event.method === "item/reasoning/textDelta" && event.params?.itemId && event.params.delta) {
    const previous = items.find((candidate) => candidate.id === event.params?.itemId);
    const summary = previous?.kind === "reasoning" ? previous.summary : "";
    const content = previous?.kind === "reasoning" ? previous.content + event.params.delta : event.params.delta;
    return upsert(items, { id: event.params.itemId, kind: "reasoning", summary, content });
  }
  if (event.method === "item/agentMessage/delta" && event.params?.itemId && event.params.delta) {
    const previous = items.find((candidate) => candidate.id === event.params?.itemId);
    const text = previous?.kind === "message" ? previous.text + event.params.delta : event.params.delta;
    return upsert(items, { id: event.params.itemId, kind: "message", role: "assistant", text, streaming: true });
  }
  if (event.method === "item/plan/delta" && event.params?.itemId && event.params.delta) {
    const previous = items.find((candidate) => candidate.id === event.params?.itemId);
    const text = previous?.kind === "plan" ? previous.text + event.params.delta : event.params.delta;
    return upsert(items, { id: event.params.itemId, kind: "plan", text, streaming: true });
  }
  if (event.method === "turn/plan/updated" && event.params?.turnId) {
    const steps = (event.params.plan ?? []).map((entry) => ({ text: entry.step ?? "", status: todoStatus(entry.status) }));
    return upsertLast(items, { id: `todo:${event.params.turnId}`, kind: "todo", ...(event.params.explanation ? { explanation: event.params.explanation } : {}), steps });
  }
  if (!item?.id || (event.method !== "item/started" && event.method !== "item/completed")) return items;
  const done = event.method === "item/completed";
  const time = event.params?.completedAtMs ?? event.params?.startedAtMs, said = time ? { at: time } : {};
  if (item.type === "agentMessage") return upsert(items, { id: item.id, kind: "message", role: "assistant", text: item.text ?? "", ...said, streaming: !done });
  if (item.type === "userMessage") {
    const text = item.text ?? (item.content ?? []).flatMap((part) => typeof part === "string" ? [part] : part.type === "text" && part.text ? [part.text] : part.type === "image" || part.type === "localImage" ? ["[Image]"] : []).join("\n");
    const itemId = item.clientId || item.id;
    const turn = { ...said, ...(event.params?.turnId ? { turnId: event.params.turnId } : {}) };
    const clientIndex = item.clientId ? items.findIndex((candidate) => candidate.id === item.clientId) : -1;
    if (clientIndex >= 0) return items.map((candidate, index) => index === clientIndex ? { id: itemId, kind: "message", role: "user", text, ...turn } : candidate);
    const pendingIndex = items.findLastIndex((candidate) => candidate.kind === "message" && candidate.role === "user" && candidate.pending && candidate.text.trim() === text.trim());
    if (pendingIndex >= 0) return items.map((candidate, index) => index === pendingIndex ? { id: itemId, kind: "message", role: "user", text, ...turn } : candidate);
    return upsert(items, { id: itemId, kind: "message", role: "user", text, ...turn });
  }
  if (item.type === "commandExecution") return upsert(items, { id: item.id, kind: "command", command: item.command ?? "", cwd: item.cwd, output: item.aggregatedOutput ?? undefined, exitCode: item.exitCode, durationMs: item.durationMs, status: item.status, done });
  if (item.type === "fileChange") return upsert(items, {
    id: item.id, kind: "fileChange", files: (item.changes ?? []).map((change) => change.path ?? "Changed file"), diff: codexFileDiff(item.changes ?? []), done,
    ...(item.status && item.status !== "completed" && item.status !== "inProgress" ? { isError: true } : {}),
    changes: (item.changes ?? []).flatMap((change): RecordedFileChange[] => {
      if (!change.path) return [];
      const moved = change.kind?.move_path;
      const patch = codexFileDiff([change]);
      return [{ version: 1, path: moved || change.path, kind: moved ? "renamed" : change.kind?.type === "add" ? "added" : change.kind?.type === "delete" ? "deleted" : "modified", ...(moved ? { oldPath: change.path } : {}), ...(patch !== undefined && patch.length <= 128 * 1024 ? { patch } : { unavailable: patch ? "large-file" : "not-recorded" }) }];
    }),
  });
  if (item.type === "reasoning") return upsert(items, { id: item.id, kind: "reasoning", summary: (item.summary ?? []).join("\n"), content: (item.content ?? []).map((part) => typeof part === "string" ? part : part.text ?? "").join("\n") });
  if (item.type === "plan") return upsert(items, { id: item.id, kind: "plan", text: item.text ?? "", streaming: !done });
  if (item.type === "collabAgentToolCall") {
    const agents = (item.receiverThreadIds ?? []).map((id): SubAgentState => {
      const state = item.agentsStates?.[id];
      const previous = knownAgent(items, id);
      const requested: SubAgentModelInfo = item.tool === "spawnAgent" && previous?.modelSource !== "reported" ? { ...(item.model ? { model: item.model.slice(0, 200), modelSource: "configured" } : {}), ...(item.reasoningEffort ? { thinkingLevel: item.reasoningEffort, thinkingSource: "configured" } : {}) } : {};
      return { ...previous, id, ...requested, ...(state?.status ? { status: state.status } : {}), ...(state?.message ? { message: state.message } : {}) };
    });
    const task = item.tool === "spawnAgent" && item.prompt && !encryptedPrompt(item.prompt) ? item.prompt : undefined;
    return upsert(items, { id: item.id, kind: "agents", tool: item.tool ?? "", ...(task ? { task } : {}), agents, done: done || item.status !== "inProgress", ...(item.status === "failed" ? { failed: true } : {}) });
  }
  // Names the agent (by its task path) on the cards that list it.
  if (item.type === "subAgentActivity") {
    const name = agentPathName(item.agentPath);
    if (!item.agentThreadId) return items;
    return items.map((candidate) => candidate.kind === "agents" && candidate.agents.some((agent) => agent.id === item.agentThreadId)
      ? { ...candidate, agents: candidate.agents.map((agent): SubAgentState => agent.id === item.agentThreadId ? { ...agent, ...(!agent.name && name ? { name } : {}), ...(item.model ? { model: item.model.slice(0, 200), modelSource: "reported", ...(agent.model !== item.model ? { thinkingLevel: undefined, thinkingSource: undefined } : {}) } : {}), ...(item.reasoningEffort ? { thinkingLevel: item.reasoningEffort, thinkingSource: "reported" } : {}) } : agent) }
      : candidate);
  }
  if (item.type === "webSearch") return upsert(items, { id: item.id, kind: "toolCall", toolName: "websearch", input: item.query ? { query: item.query } : {}, done });
  if (item.type === "mcpToolCall" || item.type === "dynamicToolCall") {
    const input = item.arguments && typeof item.arguments === "object" && !Array.isArray(item.arguments) ? item.arguments as Record<string, unknown> : {};
    const output = item.error?.message ?? (item.result?.content ?? item.contentItems ?? []).map((part) => { const { type, text } = (part ?? {}) as { type?: string; text?: string }; return typeof text === "string" ? text : `[${type ?? "content"}]`; }).join("\n");
    return upsert(items, { id: item.id, kind: "toolCall", toolName: item.tool ?? item.server ?? "tool", input, output, done, ...(item.error || item.status === "failed" || item.success === false ? { isError: true } : {}) });
  }
  return items;
}
