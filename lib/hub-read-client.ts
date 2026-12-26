"use client";

import { isHubRow, type HubRead, type HubReadResult, type HubRow, type OfflineMessage } from "@/lib/hub-reader";
import { messageQueryReady, type MessageSearchResponse } from "@/lib/message-search-summary";
import { computeRailActivity } from "@/lib/rail-activity";
import { createWorkspaceStatusStore } from "@/lib/workspace-status-store";
import { nodeApi } from "@/lib/workspace-scope";
import type { SessionInfo } from "@/lib/types";

async function get<T>(path: string, signal: AbortSignal, id: string): Promise<T> {
  const response = await fetch(nodeApi(id, path), { signal, cache: "no-store", redirect: "error" });
  if (!response.ok) throw new Error();
  return response.json();
}

async function tasks(signal: AbortSignal, id: string): Promise<HubReadResult> {
  const [snapshot, caps] = await Promise.all([
    get<{ messages: unknown[] }>("/api/agent/running", signal, id),
    get<{ apiVersion?: number; capabilities?: { btw?: boolean } }>("/api/home?capabilities=1", signal, id)
      .then(data => ({ apiVersion: data.apiVersion, btw: data.capabilities?.btw ?? false }))
      .catch(() => ({ apiVersion: undefined, btw: undefined })),
  ]);
  const store = createWorkspaceStatusStore();
  for (const message of snapshot.messages) store.apply(message);
  const status = store.getSnapshot();
  const runningSessionIds = status.runningSessionIds ?? [];
  const sessionsById = new Map<string, SessionInfo>();
  if (runningSessionIds.length) {
    const catalog = await get<{ sessions: SessionInfo[] }>("/api/sessions", signal, id).catch(() => null);
    for (const session of catalog?.sessions ?? []) sessionsById.set(session.id, session);
  }
  const { items } = computeRailActivity({
    runningSessionIds, sessionsById, terminals: status.terminals ?? [], codexRuntimes: status.codexRuntimes ?? [],
    claudeRuntimes: status.claudeRuntimes ?? [], notifications: status.notifications ?? [],
    now: Date.now(), previousRunning: null, completed: new Map(),
  });
  const rows = items.map((item): HubRow => {
    const record = item.kind === "pi" ? item.session : item.kind === "terminal" ? item.terminal : item.runtime;
    return { kind: item.kind, id: item.id, title: item.label.slice(0, 200), state: item.state,
      cwd: record.cwd, projectRoot: record.projectRoot || record.cwd, updatedAt: 0,
      ...(item.replyRequested && { snippet: "Waiting for your reply" }) };
  }).filter(isHubRow);
  const seen = new Set(rows.map(row => row.kind + ":" + row.id));
  for (const note of status.notifications ?? []) {
    const key = note.kind + ":" + note.targetId;
    if (seen.has(key) || !note.cwd || note.event === "approval" || Date.now() - note.createdAt > 86400000) continue;
    seen.add(key);
    rows.push({ kind: note.kind, id: note.targetId, title: note.title.slice(0, 200), state: note.event,
      cwd: note.cwd, projectRoot: note.projectRoot || note.cwd, updatedAt: note.createdAt });
  }
  return { rows: rows.filter(isHubRow).slice(0, 100), apiVersion: caps.apiVersion, btw: caps.btw,
    truncated: rows.length > 100 || runningSessionIds.some(id => !sessionsById.has(id)) };
}

type TextRecord = { role?: string; text?: string; content?: string | { type: string; text?: string }[] };
type Transcript = { context?: { messages: TextRecord[]; page?: { hasMore?: boolean } }; recentMessages?: TextRecord[];
  history?: { message?: TextRecord; isMeta?: boolean; isCompactSummary?: boolean }[]; cursor?: string };

export async function readMachine(request: HubRead, signal: AbortSignal, id: string): Promise<HubReadResult> {
  if (request.type === "tasks") return tasks(signal, id);
  if (request.type === "search" && typeof request.query === "string" && messageQueryReady(request.query)) {
    const data = await get<MessageSearchResponse>("/api/message-search?" + new URLSearchParams({ q: request.query }), signal, id);
    const rows = data.results.slice(0, 50).map(hit => ({
      id: hit.id, kind: hit.provider, title: hit.title || "Untitled session", cwd: hit.cwd, projectRoot: hit.projectRoot || hit.cwd,
      updatedAt: hit.lastActive, snippet: hit.snippet.slice(0, 500), matches: hit.matches,
    })).filter(isHubRow);
    return { rows, truncated: data.truncated || data.results.length > 50 };
  }
  if (request.type !== "preview" || !["pi", "claude", "codex"].includes(request.kind)
    || typeof request.id !== "string" || !/^[\w-]{1,200}$/.test(request.id) || typeof request.cwd !== "string") throw new Error();
  const params = new URLSearchParams({ cwd: request.cwd });
  const path = request.kind === "pi" ? "/api/sessions/" + request.id + "/context?limit=80&deferMedia=1&deferThinking=1"
    : request.kind === "claude" ? "/api/claude/chat/" + request.id + "?" + params : "/api/codex/sessions/" + request.id + "?" + params;
  const data = await get<Transcript>(path, signal, id);
  const records = data.context?.messages ?? data.recentMessages ?? data.history?.flatMap(row =>
    row.message && !row.isMeta && !row.isCompactSummary ? [row.message] : []);
  if (!records) throw new Error();
  const messages: OfflineMessage[] = [];
  let remaining = 64000;
  let truncated = !!data.context?.page?.hasMore || data.cursor != null || request.kind === "codex";
  for (const record of records.slice().reverse()) {
    if (record.role !== "user" && record.role !== "assistant") continue;
    const text = record.text ?? (typeof record.content === "string" ? record.content :
      record.content?.filter(block => block.type === "text").map(block => block.text).join("\n"));
    if (!text?.trim()) continue;
    if (messages.length === 80 || !remaining) { truncated = true; break; }
    truncated ||= text.length > remaining;
    messages.unshift({ role: record.role, text: text.slice(0, remaining) });
    remaining -= Math.min(text.length, remaining);
  }
  return { messages, truncated, rows: [] };
}
