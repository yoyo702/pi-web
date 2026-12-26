import { workspaceService, standalone } from "@/lib/workspace-scope";
import { nodeCapabilitiesFor } from "@/lib/node-capabilities";

type Message = { role: string; text?: string; content?: string | (string | { type: string; text?: string })[] };
type Session = { id: string; cwd: string; archived?: boolean; modified?: string; updatedAt?: string };
type Detail = { context?: { messages: Message[]; page?: { hasMore?: boolean } }; history?: { message?: Message; isMeta?: boolean; isCompactSummary?: boolean }[]; cursor?: string; recentMessages?: Message[] };
type Preview = { id: string; text: string };
export type SentHistoryResult = { messages: string[]; previews: Preview[]; partial: boolean; limited: boolean };

function messageText(message: Message) {
  return message.text ?? (typeof message.content === "string" ? message.content :
    message.content?.flatMap(block => typeof block === "string" ? [block] : block.type === "text" && block.text ? [block.text] : []).join("\n")) ?? "";
}

export const sentHistoryClientFor = workspaceService(scope => {
  const { fetch } = scope;
  const { nodeCapabilities } = nodeCapabilitiesFor(scope);
  // The old preview endpoint collapses whitespace and cuts text at 600 characters.
  // Loading the full thread can start a Codex runtime, so only do it on request.
  // Display its original prompts for selection instead of guessing a prefix match.
  async function originalCodexInputs(id: string, cwd: string, signal: AbortSignal) {
    const response = await fetch("/api/codex/chat/" + encodeURIComponent(id), { signal, cache: "no-store" });
    if (!response.ok) throw new Error();
    type Thread = { cwd?: string; turns?: { items?: (Message & { type: string })[] }[] };
    const { thread }: { thread: Thread & { thread?: Thread } } = await response.json();
    const data = thread.thread ?? thread;
    if (data.cwd && data.cwd !== cwd) throw new Error();
    const inputs = data.turns?.flatMap(turn => turn.items?.filter(item => item.type === "userMessage").map(messageText) ?? [])
      .filter(text => text.trim()).reverse();
    if (!inputs?.length) throw new Error();
    return [...new Set(inputs)];
  }

  async function workspaceHistory(cwd: string, signal: AbortSignal): Promise<SentHistoryResult> {
    const read = (url: string) => fetch(url, { signal, cache: "no-store" });
    const params = new URLSearchParams({ cwd });
    const caps = await nodeCapabilities();
    signal.throwIfAborted();
    if (caps.sentHistory) {
      const response = await read("/api/message-search?sent=1&" + params);
      if (response.ok) {
        const data = await response.json();
        if (!Array.isArray(data.messages)) throw new Error();
        return { messages: data.messages, previews: [], partial: !!data.partial, limited: !!data.limited };
      }
      if (![400, 404].includes(response.status)) throw new Error();
    }
    const lists = await Promise.allSettled((["pi", "codex", "claude"] as const).map(async provider => {
      const res = await read(provider === "pi" ? "/api/sessions" : "/api/" + provider + "/sessions?limit=12&" + params);
      if (!res.ok) throw new Error();
      const { sessions }: { sessions: Session[] } = await res.json();
      return sessions.filter(s => s.cwd === cwd && !s.archived).map(s => ({
        provider, id: s.id, time: Date.parse(s.modified || s.updatedAt || ""),
      }));
    }));
    const recent = lists.flatMap(list => list.status === "fulfilled" ? list.value : []).sort((a, b) => b.time - a.time);
    const messages = new Set<string>();
    const previews: Preview[] = [];
    let partial = lists.some(list => list.status === "rejected");
    let limited = recent.length > 12;
    for (const session of recent.slice(0, 12)) {
      signal.throwIfAborted();
      const { provider } = session;
      const id = encodeURIComponent(session.id);
      const path = provider === "pi" ? "/api/sessions/" + id + "/context?limit=100&deferMedia=1&deferThinking=1"
        : provider === "claude" ? "/api/claude/chat/" + id + "?" + params : "/api/codex/sessions/" + id + "?" + params;
      try {
        const res = await read(path);
        if (!res.ok) throw new Error();
        const data: Detail = await res.json();
        limited ||= !!data.context?.page?.hasMore || data.cursor != null || provider === "codex";
        const rows = data.context?.messages ?? data.recentMessages ?? data.history?.flatMap(row =>
          row.message && !row.isMeta && !row.isCompactSummary ? [row.message] : []);
        if (!Array.isArray(rows)) throw new Error();
        for (const message of rows.reverse()) {
          if (message.role !== "user") continue;
          const text = messageText(message);
          if (!text.trim()) continue;
          if (provider === "codex") previews.push({ id: session.id, text });
          else messages.add(text);
        }
        if (messages.size >= 50) { limited = true; break; }
      } catch { signal.throwIfAborted(); partial = true; }
    }
    if (partial && !messages.size && !previews.length) throw new Error();
    return { messages: [...messages].slice(0, 50), previews, partial, limited };
  }

  return { originalCodexInputs, workspaceHistory };
});

export const { originalCodexInputs, workspaceHistory } = sentHistoryClientFor(standalone);
