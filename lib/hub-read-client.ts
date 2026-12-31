"use client";

import { isHubRow, type HubRead, type HubReadResult, type HubRow, type OfflineMessage } from "@/lib/hub-reader";
import { messageQueryReady, type MessageSearchResponse } from "@/lib/message-search-summary";
import { computeRailActivity } from "@/lib/rail-activity";
import { createWorkspaceStatusStore, type TaskProgress, type ActivityNotification } from "@/lib/workspace-status-store";
import { nodeApi } from "@/lib/workspace-scope";
import type { SessionInfo } from "@/lib/types";

async function get<T>(path: string, signal: AbortSignal, id: string): Promise<T> {
  const response = await fetch(nodeApi(id, path), { signal, cache: "no-store", redirect: "error" });
  if (!response.ok) throw new Error();
  return response.json();
}

// A notification is a record of an event. Its target can subsequently be
// removed or archived. Check the active catalogs before deriving any task rows.
async function missingTargets(notes: ActivityNotification[], signal: AbortSignal, id: string) {
  const groups = new Map<string, Set<string>>();
  const pathFor = (n: ActivityNotification) => "/api/" + n.kind + "/sessions?limit=100&cwd=" + encodeURIComponent(n.cwd);
  for (const n of notes) {
    if (n.kind !== "codex" && n.kind !== "claude") continue;
    if (!n.cwd || n.event === "approval" || Date.now() - n.createdAt > 7 * 86400000) continue;
    const path = pathFor(n);
    const ids = groups.get(path) ?? new Set<string>();
    ids.add(n.targetId);
    groups.set(path, ids);
  }
  const targets = groups.entries();
  async function check() {
    for (const [path, ids] of targets) {
      const cursors = new Set<string>();
      let url = path;
      // A partial page, a repeating cursor or an unavailable catalog cannot prove deletion.
      while (ids.size) {
        const page = await get<{ sessions: { id: string; archived?: boolean }[]; nextCursor?: string | null }>(url, signal, id).catch(() => null);
        signal.throwIfAborted();
        if (!Array.isArray(page?.sessions)) { ids.clear(); break; }
        for (const session of page.sessions) if (!session.archived) ids.delete(session.id);
        if (!page.nextCursor) break;
        if (cursors.has(page.nextCursor) || cursors.size === 9) { ids.clear(); break; }
        cursors.add(page.nextCursor);
        url = path + "&cursor=" + encodeURIComponent(page.nextCursor);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(groups.size, 3) }, check));
  return (n: ActivityNotification) => groups.get(pathFor(n))?.has(n.targetId);
}

async function tasks(signal: AbortSignal, id: string, root?: string): Promise<HubReadResult> {
  const snapshot = await get<{ messages: unknown[]; inboxReplies?: boolean; piBackground?: Record<string,{count:number;mainEnded:boolean}>; serverNow?: number; piProgress?: Record<string, TaskProgress> }>("/api/agent/running?tasks=1", signal, id);
  const store = createWorkspaceStatusStore();
  for (const message of snapshot.messages) store.apply(message);
  const status = store.getSnapshot();
  const notes = (status.notifications ?? []).filter(n => !root || (n.projectRoot || n.cwd) === root);
  const liveIds = status.runningSessionIds ?? [];
  const [catalog, archive, missing] = await Promise.all([
    liveIds.length || notes.some(n => n.kind === "pi")
      ? get<{ sessions: SessionInfo[] }>("/api/sessions", signal, id).catch(() => null) : null,
    get<{ projects: { path: string }[] }>("/api/archive/projects", signal, id).catch(() => null),
    missingTargets(notes, signal, id),
  ]);
  signal.throwIfAborted();
  const archived = new Set(archive?.projects?.map(p => p.path));
  const sessionsById = new Map<string, SessionInfo>();
  const known = Array.isArray(catalog?.sessions);
  if (known) for (const session of catalog!.sessions) sessionsById.set(session.id, session);
  const runningSessionIds = liveIds.filter(key => !sessionsById.get(key)?.archived);
  const terminals = new Set(status.terminals?.map(t => t.id));
  const notifications = notes.filter(n => {
    if (archived.has(n.projectRoot || n.cwd)) return false;
    if (n.kind === "terminal") return !status.terminals || terminals.has(n.targetId);
    if (n.kind !== "pi") return !missing(n);
    const session = sessionsById.get(n.targetId);
    return session ? !session.archived : !known || runningSessionIds.includes(n.targetId);
  });
  const running = new Set(runningSessionIds);
  // A notice keeps the name the chat had then; a Pi session the user renamed is shown by its name now.
  const named = (kind: string, id: string) => kind === "pi" ? sessionsById.get(id)?.name?.trim() || "" : "";
  const incomplete = runningSessionIds.some(key => !sessionsById.has(key));
  // A previous turn may identify a running session, but cannot supply its
  // current state, question or time. Never guess an unknown project.
  if (incomplete) for (const note of notifications) {
    if (note.kind !== "pi" || !running.has(note.targetId) || sessionsById.has(note.targetId) || !note.cwd) continue;
    sessionsById.set(note.targetId, {
      id: note.targetId, path: note.path ?? "", cwd: note.cwd, projectRoot: note.projectRoot,
      name: note.title, firstMessage: "", created: "", modified: "", messageCount: 0,
    });
  }
  const { items } = computeRailActivity({
    runningSessionIds, sessionsById, terminals: status.terminals ?? [], codexRuntimes: status.codexRuntimes ?? [],
    claudeRuntimes: status.claudeRuntimes ?? [], notifications,
    now: Date.now(), previousRunning: null, completed: new Map(),
  });
  const rows = items.map((item): HubRow => {
    const record = item.kind === "pi" ? item.session : item.kind === "terminal" ? item.terminal : item.runtime;
    const child = item.kind === "codex" ? item.runtime.agents?.filter(a => a.status === "running")
      .sort((a,b) => b.updatedAt - a.updatedAt)[0] : undefined;
    const background = item.kind === "pi" ? snapshot.piBackground?.[item.id] :
      item.kind === "codex" ? {count:item.runtime.agents?.filter(a=>a.status==="running").length,mainEnded:item.runtime.state==="idle"} :
      item.kind === "claude" ? {count:item.runtime.backgroundCount,mainEnded:item.runtime.mainEnded} : undefined;
    const pending = item.state === "approval" ? notifications.find(n =>
      n.targetId === item.id && n.kind === item.kind && n.event === "approval") : undefined;
    const progress = item.kind === "pi" ? snapshot.piProgress?.[item.id]
      : item.kind === "terminal" ? undefined : item.runtime.progress;
    const elapsed = progress && snapshot.serverNow ? snapshot.serverNow - progress.startedAt : -1;
    const activity = item.replyRequested || (typeof progress?.question === "string" && progress.question) || pending?.detail ||
      (item.state === "approval" ? "Waiting for approval" : child?.activity || child?.task || progress?.activity);
    const snippet = background?.count ? [background.mainEnded && "Main turn finished", background.count+" running in background",activity].filter(Boolean).join(" · ") : activity;
    const replyId = snapshot.inboxReplies && item.replyRequested && notifications.find(n => n.kind === "pi" && n.targetId === item.id && n.replyPending)?.id;
    return { kind: item.kind, id: item.id, ...(!item.replyRequested && progress?.stopToken && { stopToken: progress.stopToken }), ...(replyId && { replyId }), title: (named(item.kind, item.id) || pending?.title || progress?.title || item.label).slice(0, 200), state: item.state,
      cwd: record.cwd, projectRoot: record.projectRoot || record.cwd,
      ...(Number.isSafeInteger(elapsed) && elapsed >= 0 && { elapsedMs: elapsed }),
      updatedAt: progress?.updatedAt || (item.kind === "pi" ? Date.parse(item.session.modified) || 0
        : item.kind === "terminal" ? Date.parse(item.terminal.endedAt ?? item.terminal.createdAt) || 0 : 0),
      ...(snippet && { snippet: snippet.slice(0, 280) }) };
  }).filter(isHubRow);
  // Keep distinct outcomes even when the same session is already running again.
  const history = notifications.flatMap((note): HubRow[] => {
    if (!note.id || !note.cwd || note.event === "approval" || (root && (note.projectRoot || note.cwd) !== root)
      || (snapshot.serverNow ?? Date.now()) - note.createdAt >= 7 * 86400000) return [];
    return [{ kind: note.kind, id: note.targetId, eventId: note.id, state: note.event, title: named(note.kind, note.targetId) || note.title,
      cwd: note.cwd, projectRoot: note.projectRoot || note.cwd, updatedAt: note.createdAt,
      snippet: note.detail?.slice(0, 280), elapsedMs: note.elapsedMs, editFiles: note.editFiles }];
  }).filter(isHubRow).slice(0, 200);
  const seen = new Set(rows.map(row => row.kind + ":" + row.id));
  for (const note of notifications) {
    const key = note.kind + ":" + note.targetId;
    if (note.kind === "pi" && running.has(note.targetId)) continue;
    if (seen.has(key) || !note.cwd || note.event === "approval" || Date.now() - note.createdAt > 86400000) continue;
    seen.add(key);
    rows.push({ kind: note.kind, id: note.targetId, title: (named(note.kind, note.targetId) || note.title).slice(0, 200), state: note.event,
      cwd: note.cwd, projectRoot: note.projectRoot || note.cwd, updatedAt: note.createdAt,
      ...(note.detail && { snippet: note.detail.slice(0, 280) }) });
  }
  // A live approval owns its native controls. A Bot task links to the source chat only.
  const bots = snapshot.messages.find(m => (m as {type?: string})?.type === "bots") as {botTasks?: HubRow[]} | undefined;
  if (Array.isArray(bots?.botTasks)) {
    const byChat = new Map(rows.map((row, index) => [JSON.stringify([row.kind, row.id, row.cwd]), index]));
    for (const item of bots.botTasks) {
      if (!isHubRow(item) || !item.state || !item.botTask || item.kind === "terminal") continue;
      const { kind, id, cwd, projectRoot, title, state, updatedAt, snippet } = item;
      const key = JSON.stringify([kind, id, cwd]), index = byChat.get(key);
      const botRow: HubRow = { kind, id, cwd, projectRoot, title, state, updatedAt, snippet, botTask: true };
      if (index === undefined) {
        byChat.set(key, rows.length);
        rows.push(botRow);
      } else if (rows[index].state !== "approval" && (rows[index].state !== "working" || state === "approval")) {
        rows[index] = botRow;
      }
    }
  }
  // Filter before the inbox limit so busy sibling projects cannot crowd this one out.
  const valid = rows.filter(row => isHubRow(row) && !archived.has(row.projectRoot) && (!root || row.projectRoot === root));
  if (root) return { rows: valid, history, truncated: incomplete };
  valid.sort((a, b) => taskRank[a.state!] - taskRank[b.state!] || b.updatedAt - a.updatedAt);
  return { rows: valid.slice(0, 100), history, truncated: valid.length > 100 || incomplete };
}

export const taskRank = { approval: 0, failed: 1, working: 2, completed: 3 };

export async function projectTasks(id: string, root: string, signal: AbortSignal, shared?: HubReadResult): Promise<HubReadResult> {
  // An incomplete global page cannot prove that this project's tasks were absent.
  // Clone before enriching the title or sorting so other consumers keep their own order.
  const result = shared && !shared.truncated && (shared.history?.length ?? 0)<200 ? {
    rows: shared.rows.filter(row=>row.projectRoot===root).map(row=>({...row})),
    history: shared.history?.filter(row=>row.projectRoot===root),
  } : await tasks(signal, id, root);
  const { rows } = result;
  // Runtime snapshots can have only a thread ID. Use the same on-demand catalog
  // as Recent sessions, matching the engine and project as well as the ID.
  if (rows.some(row => !row.updatedAt && (row.kind === "codex" || row.kind === "claude"))) {
    try {
      const response = await fetch("/api/hub/machines/" + encodeURIComponent(id) + "/recent", {
        cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]),
      });
      if (response.ok) {
        const { sessions } = await response.json() as { sessions: HubRow[] };
        const recent = sessions.filter(isHubRow).filter(row => row.projectRoot === root);
        for (const row of rows) {
          if (row.updatedAt) continue;
          const session = recent.find(s => s.kind === row.kind && s.id === row.id);
          if (!session) continue;
          if (session.title && session.title !== "Untitled session") row.title = session.title;
          row.updatedAt = session.updatedAt;
        }
      }
    } catch { signal.throwIfAborted(); } // The live task is still useful without catalog metadata.
  }
  const live = (row: HubRow) => row.state === "approval" ? 2 : Number(row.state === "working");
  rows.sort((a, b) => live(b) - live(a) || b.updatedAt - a.updatedAt);
  return result;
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
  if (request.kind === "codex" && request.workflowResult) {
    params.set("workflowResult", "1");
    const {workflowResult: result} = await get<{workflowResult?: {status:string; text:string; truncated:boolean}}>(
      "/api/codex/sessions/" + request.id + "?" + params, signal, id);
    if (!result || result.status !== request.workflowResult || typeof result.text !== "string") throw Error("Workflow result unavailable");
    return { rows: [], truncated: result.truncated, messages: [{role:"assistant", text: result.text}] };
  }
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
