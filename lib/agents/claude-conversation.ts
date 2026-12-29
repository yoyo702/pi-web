import { todoStatus, type CodexConversationItem, type TodoStep } from "./codex-conversation";
import type { RecordedFileChange } from "../turn-changes";

/**
 * Builds Claude Chat items from transcript records (history pages) followed by
 * live runtime events. Both carry the same ids, so a record seen twice updates
 * one item:
 * - assistant text/thinking: `<message id>:<block index>` (stream events use
 *   the index of `content_block_*` and the id from `message_start`; records
 *   carry `piBlockIndex`, Claude's `apiBlockIndex`);
 * - tools: the tool_use id; a `tool_result` completes it;
 * - user messages: the record uuid (the browser sends its own uuid, so the
 *   optimistic message is replaced in place);
 * - the task list (`TaskCreate`/`TaskUpdate`, or `TodoWrite` in older Claude
 *   versions): one `claude:tasks` item, moved to the latest change. A task
 *   gets its id from the `TaskCreate` result; updates to tasks created before
 *   the loaded history are ignored.
 * Sub-agent records (`parentToolUseId`) are left out; the Agent tool call
 * shows them (ClaudeAgentSteps). A compaction shows as a notice.
 */
export type ClaudeBlock = { type?: string; text?: string; thinking?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; content?: unknown; is_error?: boolean };
export type ClaudeRecord = {
  type?: string;
  subtype?: string;
  uuid?: string;
  timestamp?: string;
  /** The Agent tool call that ran this sub-agent record. */
  parentToolUseId?: string;
  piBlockIndex?: number;
  piSeq?: number;
  pending?: boolean;
  is_error?: boolean;
  result?: string;
  recordedChange?: RecordedFileChange;
  message?: { id?: string; role?: string; model?: string; content?: string | ClaudeBlock[] };
  event?: { type?: string; index?: number; message?: { id?: string; model?: string }; content_block?: ClaudeBlock; delta?: { type?: string; text?: string; thinking?: string } };
};

const INTERRUPTED = /^\[Request interrupted by user[^\]]*\]$/;

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((part: ClaudeBlock) => part?.type === "text" && typeof part.text === "string" ? [part.text] : part?.type === "image" ? ["[Image]"] : []).join("\n");
}

function tag(text: string, name: string) {
  return text.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1]?.trim();
}

/** A user text as shown: slash commands as typed, command output as a notice. */
function userText(text: string): { kind: "message" | "notice"; text: string } | null {
  const command = tag(text, "command-name");
  if (command) return { kind: "message", text: [command, tag(text, "command-args")].filter(Boolean).join(" ") };
  const stdout = tag(text, "local-command-stdout") ?? tag(text, "local-command-stderr");
  // "Compacted" follows /compact; the compact boundary already shows it.
  if (stdout !== undefined) return stdout && !/^Compacted\b/.test(stdout) ? { kind: "notice", text: stdout } : null;
  if (INTERRUPTED.test(text.trim())) return { kind: "notice", text: "Interrupted" };
  return text.trim() ? { kind: "message", text } : null;
}

function lines(text: unknown) { return typeof text === "string" && text ? text.replace(/\n$/, "").split("\n") : []; }
function hunk(oldText: unknown, newText: unknown) {
  const before = lines(oldText);
  const after = lines(newText);
  return [`@@ -1,${before.length} +1,${after.length} @@`, ...before.map((line) => `-${line}`), ...after.map((line) => `+${line}`)];
}
/** A unified diff for Edit/MultiEdit/Write input (line numbers are not known). */
export function claudeToolDiff(name: string, input: Record<string, unknown>): string | undefined {
  const file = typeof input.file_path === "string" ? input.file_path : "file";
  const header = [`--- a/${file}`, `+++ b/${file}`];
  if (name === "Edit") return [...header, ...hunk(input.old_string, input.new_string)].join("\n");
  if (name === "MultiEdit" && Array.isArray(input.edits)) return [...header, ...input.edits.flatMap((edit: Record<string, unknown>) => hunk(edit?.old_string, edit?.new_string))].join("\n");
  if (name === "Write") return [...header, ...hunk("", input.content)].join("\n");
  return undefined;
}

function toolItem(block: ClaudeBlock, previous?: CodexConversationItem): CodexConversationItem {
  const id = block.id ?? "tool";
  const input = block.input && typeof block.input === "object" && !Array.isArray(block.input) ? block.input as Record<string, unknown> : {};
  const name = block.name ?? "tool";
  const done = previous && "done" in previous ? previous.done : false;
  if (name === "Bash") {
    const output = previous?.kind === "command" ? previous.output : undefined;
    return { id, kind: "command", command: typeof input.command === "string" ? input.command : "", output, exitCode: previous?.kind === "command" ? previous.exitCode : null, done };
  }
  const result = previous?.kind === "toolCall" ? { output: previous.output, isError: previous.isError, resultConfirmed: previous.resultConfirmed, recordedChange: previous.recordedChange } : {};
  return { id, kind: "toolCall", toolName: name, input, diff: claudeToolDiff(name, input), ...result, done };
}

const TASKS_ID = "claude:tasks";

export function claudeConversationItems(records: ClaudeRecord[]): CodexConversationItem[] {
  const items = new Map<string, CodexConversationItem>();
  let messageId = "";
  const put = (item: CodexConversationItem) => items.set(item.id, item);
  const tasks = new Map<string, TodoStep>();
  const creating = new Map<string, string>();
  const showTasks = () => { items.delete(TASKS_ID); if (tasks.size) put({ id: TASKS_ID, kind: "todo", steps: [...tasks.values()] }); };
  /** Applies a task-list tool; true when the call is shown as the task list instead of a tool call. */
  const taskTool = (block: ClaudeBlock) => {
    const input = block.input && typeof block.input === "object" ? block.input as Record<string, unknown> : {};
    if (block.name === "TodoWrite") {
      if (!Array.isArray(input.todos)) return true;
      tasks.clear();
      input.todos.forEach((todo: Record<string, unknown>, index) => tasks.set(String(index), { text: typeof todo?.content === "string" ? todo.content : "", status: todoStatus(todo?.status) }));
      showTasks();
      return true;
    }
    if (block.name === "TaskCreate") {
      if (block.id && typeof input.subject === "string") creating.set(block.id, input.subject);
      return true;
    }
    if (block.name === "TaskUpdate") {
      const task = typeof input.taskId === "string" ? tasks.get(input.taskId) : undefined;
      if (!task) return true;
      if (input.status === "deleted") tasks.delete(input.taskId as string);
      else tasks.set(input.taskId as string, { text: typeof input.subject === "string" ? input.subject : task.text, status: input.status === undefined ? task.status : todoStatus(input.status) });
      showTasks();
      return true;
    }
    return false;
  };
  const finishStreaming = () => {
    for (const [id, item] of items) {
      if ((item.kind === "message" || item.kind === "plan") && item.streaming) items.set(id, { ...item, streaming: false });
      else if ((item.kind === "command" || item.kind === "toolCall") && !item.done) items.set(id, { ...item, done: true });
    }
  };
  for (const record of records) {
    if (record.parentToolUseId) continue;
    const time = record.timestamp ? Date.parse(record.timestamp) : NaN, said = time ? { at: time } : {};
    if (record.type === "system" && record.subtype === "compact_boundary") { put({ id: record.uuid ?? `compact:${record.piSeq ?? items.size}`, kind: "notice", text: "Conversation compacted" }); continue; }
    if (record.type === "stream_event") {
      const event = record.event ?? {};
      if (event.type === "message_start") { messageId = event.message?.id ?? ""; continue; }
      const key = `${messageId}:${event.index ?? 0}`;
      if (event.type === "content_block_start") {
        const block = event.content_block ?? {};
        if (block.type === "text" && !items.has(key)) put({ id: key, kind: "message", role: "assistant", text: block.text ?? "", streaming: true });
        else if (block.type === "thinking" && !items.has(key)) put({ id: key, kind: "reasoning", summary: "", content: block.thinking ?? "" });
        else if (block.type === "tool_use" && block.id && !items.has(block.id) && !taskTool(block)) put(toolItem(block));
      } else if (event.type === "content_block_delta") {
        const previous = items.get(key);
        if (event.delta?.type === "text_delta" && previous?.kind === "message" && previous.streaming) put({ ...previous, text: previous.text + (event.delta.text ?? "") });
        else if (event.delta?.type === "thinking_delta" && previous?.kind === "reasoning") put({ ...previous, content: previous.content + (event.delta.thinking ?? "") });
      }
      continue;
    }
    if (record.type === "assistant") {
      const content = Array.isArray(record.message?.content) ? record.message.content : [];
      content.forEach((block, offset) => {
        const key = `${record.message?.id ?? record.uuid}:${(record.piBlockIndex ?? 0) + offset}`;
        if (block.type === "text" && block.text?.trim()) put({ id: key, kind: "message", role: "assistant", text: block.text, ...said });
        else if (block.type === "thinking") put({ id: key, kind: "reasoning", summary: "", content: block.thinking ?? "" });
        else if (block.type === "tool_use" && block.id && !taskTool(block)) put(toolItem(block, items.get(block.id)));
      });
      continue;
    }
    if (record.type === "user") {
      const content = record.message?.content;
      const uuid = record.uuid ?? `user:${record.piSeq ?? items.size}`;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type !== "tool_result" || !block.tool_use_id) continue;
          const subject = creating.get(block.tool_use_id);
          const created = subject !== undefined && !block.is_error ? textOf(block.content).match(/Task #(\S+) created/)?.[1] : undefined;
          if (created) { creating.delete(block.tool_use_id); tasks.delete(created); tasks.set(created, { text: subject!, status: "pending" }); showTasks(); }
          const previous = items.get(block.tool_use_id);
          const output = textOf(block.content);
          if (previous?.kind === "command") put({ ...previous, output, exitCode: block.is_error ? 1 : 0, done: true });
          else if (previous?.kind === "toolCall") put({ ...previous, output, isError: Boolean(block.is_error), done: true, resultConfirmed: true, ...(record.recordedChange ? { recordedChange: record.recordedChange } : {}) });
        }
        if (content.some((block) => block.type === "tool_result")) continue;
      }
      const shown = userText(textOf(content));
      if (!shown) continue;
      if (shown.kind === "notice") put({ id: uuid, kind: "notice", text: shown.text });
      else put({ id: uuid, kind: "message", role: "user", text: shown.text, ...said, ...(record.pending ? { pending: true } : {}) });
      continue;
    }
    if (record.type === "result") {
      finishStreaming();
      if (record.is_error) put({ id: `result:${record.piSeq ?? items.size}`, kind: "notice", text: record.result || "Turn failed", tone: "error" });
      continue;
    }
    if (record.type === "pi/closed" || record.type === "pi/stopped") finishStreaming();
  }
  return [...items.values()];
}

/**
 * What Claude is doing in the running turn, from its items: the tool running
 * (or whose input is still streaming in), a reply or thinking being written.
 * A command is given whole; the activity line shortens it until opened.
 */
export function claudeActivity(items: CodexConversationItem[]): string {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (item.kind === "message" && item.role === "user") break;
    if (item.kind === "command" && !item.done) return item.command ? `Running ${item.command}` : "Preparing a command";
    if (item.kind === "toolCall" && !item.done) {
      const input = item.input;
      const subject = [input.file_path, input.pattern, input.description, input.url, input.query].find((value) => typeof value === "string" && value);
      if (!Object.keys(input).length) return `Preparing ${item.toolName}`;
      return subject ? `${item.toolName} ${String(subject)}` : `Running ${item.toolName}`;
    }
    if (item.kind === "message" && item.streaming) return "Writing a reply";
    if (item.kind === "reasoning") return "Thinking";
    if (item.kind === "message" || item.kind === "command" || item.kind === "toolCall") break;
  }
  return "Working";
}
