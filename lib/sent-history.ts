import { open } from "node:fs/promises";
import { record, textOf } from "@/lib/session-records";

export type HistoryFile = { provider: "pi" | "codex" | "claude"; path: string; updated: number; id?: string; cwd?: string };
type Input = { text: string; time: number };
type Tail = { inputs: Input[]; limited: boolean; failed: boolean };
const tails = new Map<string, { revision: string; tail: Tail }>();
const MiB = 1024 * 1024;

function inputOf(file: HistoryFile, line: string): Input | undefined {
  const event = record(JSON.parse(line));
  if (!event) return;
  const message = record(event.message);
  const payload = record(event.payload);
  let text = "";
  if (file.provider === "codex") {
    if (event.type === "event_msg" && payload?.type === "user_message" && typeof payload.message === "string") text = payload.message;
  } else if (message?.role === "user") {
    if (file.provider === "pi" && event.type === "message") text = textOf(message.content);
    // Different folders can encode to the same Claude project directory.
    if (file.provider === "claude" && event.cwd === file.cwd && event.type === "user" && !event.isMeta && !event.isSidechain && !event.isCompactSummary) {
      text = textOf(message.content);
      if (/^\s*<(?:command-|local-command-|system-reminder|task-notification)/.test(text)) return;
    }
  }
  if (!text.trim()) return;
  return { text, time: Date.parse(String(event.timestamp)) || file.updated };
}

// Index only the bounded tail of recent sessions. Reuse unchanged files, and
// never return a partial line or truncate text that can be inserted in a draft.
async function recentInputs(file: HistoryFile): Promise<Tail> {
  const handle = await open(file.path, "r");
  try {
    const { size, mtimeMs, ino } = await handle.stat();
    const key = JSON.stringify([file.provider, file.cwd, file.path]);
    const revision = [ino, size, mtimeMs].join(":");
    const cached = tails.get(key);
    if (cached?.revision === revision) return cached.tail;
    const buffer = Buffer.alloc(Math.min(size, 2 * MiB));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, size - buffer.length);
    const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
    const tail: Tail = { inputs: [], limited: size > buffer.length, failed: bytesRead !== buffer.length };
    if (tail.limited) lines.shift();
    let chars = 0;
    for (const line of lines.reverse()) {
      if (!line.trim()) continue;
      try {
        const input = inputOf(file, line);
        if (!input) continue;
        chars += input.text.length;
        tail.inputs.push(input);
        if (tail.inputs.length >= 50) break;
      } catch { tail.failed = true; }
    }
    if (!tail.failed && chars <= 65536) {
      if (tails.size >= 64) tails.delete(tails.keys().next().value!);
      tails.set(key, { revision, tail });
    }
    return tail;
  } finally { await handle.close(); }
}

export async function readSentHistory(files: HistoryFile[], signal: AbortSignal) {
  const recent = files.sort((a, b) => b.updated - a.updated).slice(0, 24);
  const entries: Input[] = [];
  let failed = 0, limited = files.length > recent.length;
  for (const file of recent) {
    signal.throwIfAborted();
    try {
      const tail = await recentInputs(file);
      entries.push(...tail.inputs);
      if (tail.failed) failed++;
      limited ||= tail.limited;
    } catch { failed++; }
  }
  const messages = new Set<string>();
  let chars = 0;
  for (const { text } of entries.sort((a, b) => b.time - a.time)) {
    if (messages.has(text)) continue;
    if (messages.size === 50 || chars + text.length > 2 * MiB) { limited = true; break; }
    messages.add(text);
    chars += text.length;
  }
  return { messages: [...messages], failed, limited };
}
