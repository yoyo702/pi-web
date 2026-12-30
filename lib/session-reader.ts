import { archivedPiSessionIds } from "./pi-web-archive";
import { webProcess } from "./pi-web-process";
import {
  buildContextEntries as piBuildContextEntries,
  buildSessionContext as piBuildSessionContext,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { closeSync, openSync, readSync } from "fs";
import { readdir } from "fs/promises";
import { join, normalize as normalizePath } from "path";
import type { AgentMessage, AssistantMessage, UserMessage, SessionEntry, SessionHeader, SessionInfo, SessionContext } from "./types";
import type { SessionEntry as PiSessionEntry } from "@earendil-works/pi-coding-agent";
import { normalizeToolCalls } from "./normalize";
import { isModelContextOnlyMessage } from "./model-context-messages";
import { sessionPathKey } from "./session-path";
import { resolveProject, type ProjectInfo } from "./worktree";
import { openSessionForRead } from "./session-file-cache";
import { listSessionInfos } from "./session-info-cache";
import { traceOperation } from "./memory-attribution";

export { getAgentDir };

/**
 * Every session file's path and header. Reads only first lines, so it stays
 * fast even when listAllSessions() has to parse conversations.
 */
async function listSessionHeaders(): Promise<{ path: string; header: SessionHeader }[]> {
  const sessionsDir = join(getAgentDir(), "sessions");
  const dirs = await readdir(sessionsDir).catch(() => [] as string[]);
  const perDirectory = await Promise.all(dirs.map(async (dir) => {
    const files = await readdir(join(sessionsDir, dir)).catch(() => [] as string[]);
    return files.filter((file) => file.endsWith(".jsonl")).flatMap((file) => {
      const path = join(sessionsDir, dir, file);
      try {
        const header = readSessionHeader(path);
        return header ? [{ path, header }] : [];
      } catch {
        return []; // Removed meanwhile, or unreadable.
      }
    });
  }));
  return perDirectory.flat();
}

/** The folders sessions belong to: every session's cwd and its project root. */
export async function listSessionRoots(): Promise<Set<string>> {
  const headers = await listSessionHeaders();
  const cwds = new Set(headers.map(({ header }) => header.cwd).filter((cwd) => typeof cwd === "string" && cwd));
  const projects = await Promise.all([...cwds].map(resolveProject));
  return new Set([...cwds, ...projects.map((project) => project.projectRoot)]);
}

async function loadAllSessions(): Promise<SessionInfo[]> {
  const sessions = await listSessionInfos(join(getAgentDir(), "sessions"));
  const pathToId = new Map(sessions.map((s) => [sessionPathKey(s.path), s.id]));

  // Resolve each unique cwd to its project root (main repo shared by all
  // worktrees). resolveProject caches per-cwd, so this is cheap after warmup.
  const uniqueCwds = [...new Set(sessions.map((s) => s.cwd).filter(Boolean))];
  const projectByCwd = new Map<string, ProjectInfo>();
  await Promise.all(uniqueCwds.map(async (cwd) => {
    projectByCwd.set(cwd, await resolveProject(cwd));
  }));

  return sessions.map(({ parentSessionPath, ...s }) => {
    cacheSessionPath(s.id, s.path);
    const project = s.cwd ? projectByCwd.get(s.cwd) : undefined;
    return {
      ...s,
      parentSessionId: parentSessionPath ? pathToId.get(sessionPathKey(parentSessionPath)) : undefined,
      projectRoot: project?.projectRoot ?? s.cwd,
      ...(project?.isWorktree && project.branch ? { worktreeBranch: project.branch } : {}),
      ...(project?.isGone ? { worktreeGone: true } : {}),
    };
  });
}

/** Apply the archive overlay outside the shared filesystem scan, including on cache hits. */
export async function listPiSessions(): Promise<SessionInfo[]> {
  const sessions = await listAllSessions();
  const archived = archivedPiSessionIds();
  return sessions.map((session) => archived.has(session.id) ? { ...session, archived: true } : session);
}

export async function listAllSessions(): Promise<SessionInfo[]> {
  const generation = globalThis.__piSessionListGeneration ?? 0;

  // Return cached result if still fresh (avoids re-scanning session files
  // and re-spawning git processes on every page load).
  if (globalThis.__piSessionListCache && Date.now() - globalThis.__piSessionListCache.ts < SESSION_LIST_CACHE_TTL_MS) {
    return globalThis.__piSessionListCache.data;
  }

  // Coalescing dedup: concurrent callers share the same in-flight promise
  // only while it belongs to the current cache generation.
  if (globalThis.__piSessionListPromise && globalThis.__piSessionListPromiseGeneration === generation) {
    return globalThis.__piSessionListPromise;
  }

  const loadPromise = traceOperation("session.list", loadAllSessions).then((data) => {
    // An invalidation may happen while the scan is in flight. Do not let that
    // older result repopulate the cache after a session mutation.
    if ((globalThis.__piSessionListGeneration ?? 0) === generation) {
      globalThis.__piSessionListCache = { data, ts: Date.now() };
    }
    return data;
  });
  const trackedPromise = loadPromise.finally(() => {
    if (globalThis.__piSessionListPromise === trackedPromise) {
      globalThis.__piSessionListPromise = undefined;
      globalThis.__piSessionListPromiseGeneration = undefined;
    }
  });

  globalThis.__piSessionListPromise = trackedPromise;
  globalThis.__piSessionListPromiseGeneration = generation;
  return trackedPromise;
}

// ============================================================================
// Session path caches, stored in globalThis for hot-reload safety.
// ============================================================================
declare global {
  var __piSessionPathCache: Map<string, string> | undefined;
  var __piPathToSessionIdCache: Map<string, string> | undefined;
  var __piSessionListPromise: Promise<SessionInfo[]> | undefined;
  var __piSessionListPromiseGeneration: number | undefined;
  var __piSessionListGeneration: number | undefined;
  var __piSessionListCache: { data: SessionInfo[]; ts: number } | undefined;
}

const SESSION_LIST_CACHE_TTL_MS = 30_000;

export function invalidateSessionListCache(): void {
  webProcess()?.tell("invalidateSessionListCache");
  globalThis.__piSessionListGeneration = (globalThis.__piSessionListGeneration ?? 0) + 1;
  globalThis.__piSessionListCache = undefined;
}

function getPathCache(): Map<string, string> {
  if (!globalThis.__piSessionPathCache) globalThis.__piSessionPathCache = new Map();
  return globalThis.__piSessionPathCache;
}

function getPathToIdCache(): Map<string, string> {
  if (!globalThis.__piPathToSessionIdCache) globalThis.__piPathToSessionIdCache = new Map();
  return globalThis.__piPathToSessionIdCache;
}

export async function resolveSessionPath(sessionId: string): Promise<string | null> {
  const cached = getPathCache().get(sessionId);
  if (cached) return cached;

  // Cache miss: read all session headers to populate cache, then retry
  await cacheAllSessionPaths();
  return getPathCache().get(sessionId) ?? null;
}

export async function resolveSessionIdByPath(filePath: string): Promise<string | undefined> {
  const pathKey = sessionPathKey(filePath);
  const cached = getPathToIdCache().get(pathKey);
  if (cached) return cached;

  await cacheAllSessionPaths();
  return getPathToIdCache().get(pathKey);
}

async function cacheAllSessionPaths(): Promise<void> {
  for (const { path, header } of await listSessionHeaders()) {
    if (typeof header.id === "string") cacheSessionPath(header.id, path);
  }
}

export function cacheSessionPath(sessionId: string, filePath: string): void {
  const normalizedPath = normalizePath(filePath);
  const pathKey = sessionPathKey(normalizedPath);
  const pathCache = getPathCache();
  const reverseCache = getPathToIdCache();
  const previousPath = pathCache.get(sessionId);
  const previousPathKey = previousPath ? sessionPathKey(previousPath) : undefined;
  const previousSessionId = reverseCache.get(pathKey);
  const previousOwnerPath = previousSessionId ? pathCache.get(previousSessionId) : undefined;
  if (previousPathKey && previousPathKey !== pathKey && reverseCache.get(previousPathKey) === sessionId) {
    reverseCache.delete(previousPathKey);
  }
  if (
    previousSessionId &&
    previousSessionId !== sessionId &&
    previousOwnerPath &&
    sessionPathKey(previousOwnerPath) === pathKey
  ) {
    pathCache.delete(previousSessionId);
  }
  pathCache.set(sessionId, normalizedPath);
  reverseCache.set(pathKey, sessionId);
}

export function invalidateSessionPathCache(sessionId: string): void {
  const pathCache = getPathCache();
  const reverseCache = getPathToIdCache();
  const filePath = pathCache.get(sessionId);
  pathCache.delete(sessionId);
  const pathKey = filePath ? sessionPathKey(filePath) : undefined;
  if (pathKey && reverseCache.get(pathKey) === sessionId) {
    reverseCache.delete(pathKey);
  }
}

export function readSessionHeader(filePath: string): SessionHeader | null {
  const fd = openSync(filePath, "r");
  try {
    const chunks: Buffer[] = [];
    const maxHeaderBytes = 64 * 1024;
    let position = 0;
    let foundNewline = false;

    while (position < maxHeaderBytes && !foundNewline) {
      const buffer = Buffer.allocUnsafe(Math.min(4096, maxHeaderBytes - position));
      const bytesRead = readSync(fd, buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      const data = buffer.subarray(0, bytesRead);
      const newlineIndex = data.indexOf(0x0a);
      chunks.push(newlineIndex === -1 ? data : data.subarray(0, newlineIndex));
      position += bytesRead;
      foundNewline = newlineIndex !== -1;
    }

    if (!foundNewline && position >= maxHeaderBytes) return null;
    const firstLine = Buffer.concat(chunks).toString("utf8").trimEnd();
    if (!firstLine) return null;
    try {
      const header = JSON.parse(firstLine) as SessionHeader;
      return header.type === "session" ? header : null;
    } catch {
      return null;
    }
  } finally {
    closeSync(fd);
  }
}

export function getSessionEntries(filePath: string): SessionEntry[] {
  const entries = openSessionForRead(filePath).getEntries();
  return entries as unknown as SessionEntry[];
}

/** The same SDK-selected entries as the UI, without rendering tools, media or synthetic summaries. */
export function readActiveConversation(filePath: string, id: string, cwd: string): (UserMessage | AssistantMessage)[] {
  const sm = openSessionForRead(filePath);
  const header = sm.getHeader();
  if (header?.id !== id || header.cwd !== cwd) throw new Error("Session not found in this workspace");
  const entries = sm.getEntries();
  const branch = piBuildContextEntries(entries, sm.getLeafId(), new Map(entries.map((entry) => [entry.id, entry])));
  const messages: (UserMessage | AssistantMessage)[] = [];
  for (const entry of branch) {
    if (entry.type !== "message") continue;
    const message = entry.message as AgentMessage;
    if ((message.role === "user" || message.role === "assistant") && !isModelContextOnlyMessage(message)) messages.push(message);
  }
  return messages;
}

export function buildSessionContext(
  entries: SessionEntry[],
  leafId?: string | null,
  options: { deferThinking?: boolean; deferToolResultImages?: boolean } = {},
): SessionContext {
  const byId = new Map<string, SessionEntry>();
  for (const e of entries) byId.set(e.id, e);

  const piEntries = entries as unknown as PiSessionEntry[];
  const piCtx = piBuildSessionContext(piEntries, leafId, byId as unknown as Map<string, PiSessionEntry>);

  const contextEntries = piBuildContextEntries(
    piEntries,
    leafId,
    byId as unknown as Map<string, PiSessionEntry>,
  );

  // Convert the SDK-selected context entries and their IDs together. This keeps
  // fork/navigation targets aligned while preserving pi's compaction ordering.
  const messages: AgentMessage[] = [];
  const entryIds: string[] = [];
  for (const entry of contextEntries) {
    const localEntry = entry as unknown as SessionEntry;
    const m = entryToUiMessage(localEntry, options);
    if (m) {
      messages.push(m);
      entryIds.push(localEntry.id);
    }
  }

  return {
    messages,
    entryIds,
    thinkingLevel: piCtx.thinkingLevel,
    model: piCtx.model,
    stats: summarizeSessionMessages(messages),
  };
}

function summarizeSessionMessages(messages: AgentMessage[]): NonNullable<SessionContext["stats"]> {
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  let userMessages = 0;
  let assistantMessages = 0;
  let toolCalls = 0;
  let toolResults = 0;
  let cost = 0;
  for (const message of messages) {
    if (message.role === "user") userMessages += 1;
    if (message.role === "toolResult") toolResults += 1;
    if (message.role !== "assistant") continue;
    assistantMessages += 1;
    const assistant = message as AssistantMessage;
    toolCalls += assistant.content.filter((block) => block.type === "toolCall").length;
    if (!assistant.usage) continue;
    tokens.input += assistant.usage.input ?? 0;
    tokens.output += assistant.usage.output ?? 0;
    tokens.cacheRead += assistant.usage.cacheRead ?? 0;
    tokens.cacheWrite += assistant.usage.cacheWrite ?? 0;
    cost += assistant.usage.cost?.total ?? 0;
  }
  tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
  return { userMessages, assistantMessages, toolCalls, toolResults, totalMessages: messages.length, tokens, cost };
}

/**
 * Return one backwards page from an already branch-resolved session context.
 * `beforeEntryId` is the first entry currently held by the client; the page
 * immediately preceding it is returned. Keeping messages and entry ids sliced
 * together preserves fork/navigation targets. `fromEntryId` extends the page
 * back to that entry (within the size cap) when it is still in the context.
 */
export function paginateSessionContext(
  context: SessionContext,
  limit: number,
  beforeEntryId?: string | null,
  fromEntryId?: string | null,
): SessionContext {
  const totalMessages = context.messages.length;
  let end = totalMessages;
  if (beforeEntryId) {
    const cursorIndex = context.entryIds.indexOf(beforeEntryId);
    if (cursorIndex >= 0) end = cursorIndex;
  }
  const fromIndex = fromEntryId ? context.entryIds.indexOf(fromEntryId) : -1;
  const wanted = Math.max(Math.trunc(limit) || 1, fromIndex >= 0 ? end - fromIndex : 1);
  const safeLimit = Math.min(wanted, 500);
  const start = Math.max(0, end - safeLimit);
  const messages = context.messages.slice(start, end);
  const entryIds = context.entryIds.slice(start, end);
  return {
    ...context,
    messages,
    entryIds,
    page: {
      hasMore: start > 0,
      beforeEntryId: start > 0 ? entryIds[0] ?? null : null,
      totalMessages,
    },
  };
}

function parseEntryTimestamp(timestamp: string): number | undefined {
  const parsed = Date.parse(timestamp);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function base64ImageInfo(block: unknown): { bytes: number; mime?: string } | null {
  if (!isRecord(block) || block.type !== "image") return null;

  let data: string | undefined;
  let mime: string | undefined;
  if (typeof block.data === "string") {
    data = block.data;
    mime = typeof block.mimeType === "string" ? block.mimeType : undefined;
  } else if (isRecord(block.source) && block.source.type === "base64" && typeof block.source.data === "string") {
    data = block.source.data;
    mime = typeof block.source.media_type === "string" ? block.source.media_type : undefined;
  }
  if (!data) return null;

  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return { bytes: Math.max(0, Math.floor(data.length * 3 / 4) - padding), mime };
}

function omitToolResultBase64Images(message: AgentMessage): AgentMessage {
  if (message.role !== "toolResult") return message;

  let omitted = 0;
  let bytes = 0;
  const mimes = new Set<string>();
  const content = message.content.filter((block) => {
    const image = base64ImageInfo(block);
    if (!image) return true;
    omitted += 1;
    bytes += image.bytes;
    if (image.mime) mimes.add(image.mime);
    return false;
  });
  if (omitted === 0) return message;

  const mimeText = mimes.size > 0 ? `: ${[...mimes].join(", ")}` : "";
  content.push({
    type: "text",
    text: `[${omitted} tool result image${omitted === 1 ? "" : "s"} omitted from initial history payload${mimeText}, ~${bytes} bytes]`,
  });
  return { ...message, content };
}

// Convert a session entry on the active branch into a UI message.
// Returns null for entries that do not map to chat history (metadata, non-message types).
function entryToUiMessage(
  entry: SessionEntry,
  options: { deferThinking?: boolean; deferToolResultImages?: boolean },
): AgentMessage | null {
  // Supported message roles: user, assistant, toolResult, bashExecution.
  // bashExecution messages enter the case "message" branch (entry.type === "message").
  // The early return at line below ("!options.deferThinking || message.role !== "assistant"")
  // passes non-assistant messages — including bashExecution — through unchanged.
  // normalizeToolCalls is a secondary guard (returns non-assistant messages as-is).
  switch (entry.type) {
    case "message": {
      if (isModelContextOnlyMessage(entry.message)) return null;
      const message = options.deferToolResultImages
        ? omitToolResultBase64Images(normalizeToolCalls(entry.message))
        : normalizeToolCalls(entry.message);
      if (!options.deferThinking || message.role !== "assistant") return message;
      return {
        ...message,
        content: message.content.map((block) => (
          block.type === "thinking" && block.thinking.trim() !== ""
            ? { ...block, thinking: "", deferred: true }
            : block
        )),
      };
    }
    case "compaction":
      return {
        role: "custom",
        customType: "compaction",
        content: entry.summary,
        display: true,
        details: {
          tokensBefore: entry.tokensBefore,
          firstKeptEntryId: entry.firstKeptEntryId,
        },
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    case "branch_summary":
      if (!entry.summary) return null;
      return {
        role: "user",
        content: `*The conversation briefly explored another branch and returned with this summary:*\n\n${entry.summary}`,
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    case "custom_message":
      return {
        role: "custom",
        customType: entry.customType,
        content: entry.content,
        display: entry.display,
        details: entry.details,
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    default:
      return null;
  }
}
