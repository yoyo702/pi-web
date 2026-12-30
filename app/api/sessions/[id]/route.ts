import { sessionIndex } from "@/lib/bot-store";
import { forgetSessionInfo } from "@/lib/session-info-cache";
import { readSessionLiveState } from "@/lib/session-live-state";
import { sessionAdvancing } from "@/lib/session-advancing";
import { NextResponse } from "next/server";
import { sessionJson } from "@/lib/session-json";
import { readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  resolveSessionPath,
  resolveSessionIdByPath,
  invalidateSessionPathCache,
  invalidateSessionListCache,
  buildSessionContext,
  paginateSessionContext,
  readSessionHeader,
} from "@/lib/session-reader";
import { sessionPathKey } from "@/lib/session-path";
import { messagesToTip, followSessionLeaf, withoutNonConversationEntries } from "@/lib/session-tree";
import { getRpcSession, stopRpcSession } from "@/lib/rpc-manager";
import { errorResponse } from "@/lib/http-error";
import { invalidateSessionFileCache, openSessionForRead } from "@/lib/session-file-cache";
import { assignSessionGroup, removeFavoriteConversation, setPiSessionArchived } from "@/lib/pi-web-archive";

type DevTasksCore = { mainSessionTask(cwd: string, sessionId: string): { id: string; title: string } | null };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const devTasks = () => require("@/server/dev-tasks/index.cjs") as DevTasksCore;

// BranchNavigator still traverses recursively, so keep the response tree shallow.
const MAX_PROJECTED_TREE_DEPTH = 200;

/**
 * Project the session tree into the shallow navigation tree sent to the client.
 * Keeps roots, branch points, and leaves while contracting single-child chains
 * without recursive traversal. Contracted entry IDs are attached to the next
 * visible node so the UI can still recognize an active leaf inside the chain;
 * `hiddenEntryIds` of contracted nodes move along with them.
 */
function projectTreeForResponse<T extends { entry: { id: string }; children: T[]; compressedEntryIds?: string[]; hiddenEntryIds?: string[] }>(
  nodes: T[]
): T[] {
  const keep = new Set<T>();
  const roots = new Set(nodes);
  const seen = new Set<T>();
  const stack = [...nodes];

  while (stack.length > 0) {
    const node = stack.pop()!;
    if (seen.has(node)) continue;
    seen.add(node);

    if (
      roots.has(node) ||
      node.children.length !== 1
    ) {
      keep.add(node);
    }

    for (const child of node.children) {
      stack.push(child);
    }
  }

  const cloneNode = (node: T, compressedEntryIds?: string[], carriedHiddenIds: string[] = []): T => {
    const hiddenEntryIds = [...carriedHiddenIds, ...(node.hiddenEntryIds ?? [])];
    return {
      ...node,
      children: [],
      ...(compressedEntryIds?.length ? { compressedEntryIds } : {}),
      ...(hiddenEntryIds.length ? { hiddenEntryIds } : {}),
    };
  };
  const projectedRoots = nodes.map((node) => cloneNode(node));
  const tasks = nodes.map((source, index) => ({
    source,
    projected: projectedRoots[index],
    depth: 1,
  }));

  const appendFlattenedKeptDescendants = (source: T, projectedParent: T) => {
    const pending = [{ node: source, compressedEntryIds: [] as string[], hiddenEntryIds: [] as string[] }];
    const flattenedSeen = new Set<T>();

    while (pending.length > 0) {
      const { node, compressedEntryIds, hiddenEntryIds } = pending.pop()!;
      if (flattenedSeen.has(node)) continue;
      flattenedSeen.add(node);

      if (keep.has(node)) {
        projectedParent.children.push(cloneNode(node, compressedEntryIds, hiddenEntryIds));
      }

      for (let i = node.children.length - 1; i >= 0; i--) {
        pending.push({
          node: node.children[i],
          compressedEntryIds: keep.has(node)
            ? []
            : [...compressedEntryIds, node.entry.id],
          hiddenEntryIds: keep.has(node)
            ? []
            : [...hiddenEntryIds, ...(node.hiddenEntryIds ?? [])],
        });
      }
    }
  };

  while (tasks.length > 0) {
    const { source, projected, depth } = tasks.pop()!;

    for (const sourceChild of source.children) {
      let child = sourceChild;

      if (depth >= MAX_PROJECTED_TREE_DEPTH) {
        appendFlattenedKeptDescendants(child, projected);
        continue;
      }

      const compressedEntryIds: string[] = [];
      const hiddenEntryIds: string[] = [];
      while (!keep.has(child) && child.children.length === 1) {
        compressedEntryIds.push(child.entry.id);
        hiddenEntryIds.push(...(child.hiddenEntryIds ?? []));
        child = child.children[0];
      }

      if (!keep.has(child)) {
        continue;
      }

      const projectedChild = cloneNode(child, compressedEntryIds, hiddenEntryIds);
      projected.children.push(projectedChild);
      tasks.push({ source: child, projected: projectedChild, depth: depth + 1 });
    }
  }

  return projectedRoots;
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const start = performance.now();
  const { id } = await params;
  if (sessionIndex().hidden(id)) return Response.json({ error: "Open this session from Bot Tasks" }, { status: 404 });
  try {
    const filePath = await resolveSessionPath(id);
    if (!filePath) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    const searchParams = new URL(req.url).searchParams;
    // Choose the tip on this side of the network, before reading the file.
    // A failed state probe must never prevent read-only history access.
    const agentState = searchParams.get("includeState") === "1"
      ? await readSessionLiveState(id).catch((error) => {
        console.error(`Failed to read live state of session ${id}:`, error);
        return null;
      }) : undefined;
    // An append during parsing must not stamp older messages with a newer revision.
    const revision = statSync(filePath, { throwIfNoEntry: false });
    if (!revision) {
      // Pi registers a new session before the first assistant message flushes
      // its JSONL. Leave the writer alone and let the live stream fill the view.
      const live = getRpcSession(id);
      if (live?.isAlive() && live.sessionFile === filePath) {
        return sessionJson(req, {
          agentState, sessionId: id, filePath, size: 0, latestLeafId: null, messagesToTip: 0,
          info: null, leafId: null, tree: [], context: buildSessionContext([], null),
        });
      }
      invalidateSessionPathCache(id);
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    const sm = openSessionForRead(filePath);
    const entries = sm.getEntries() as Array<{ id: string }> as never;
    const latestLeafId = sm.getLeafId();
    const requestedLeafId = sessionAdvancing(agentState ?? null) ? null : searchParams.get("leafId");
    const leafId = requestedLeafId && (entries as Array<{ id: string }>).some((entry) => entry.id === requestedLeafId)
      ? searchParams.get("followLeaf") === "1" ? followSessionLeaf(entries, requestedLeafId) : requestedLeafId
      : latestLeafId;
    // System prompt/tool messages and usage records are not conversation turns.
    const tree = projectTreeForResponse(withoutNonConversationEntries(sm.getTree()));
    const deferThinking = searchParams.has("deferThinking");
    const deferToolResultImages = searchParams.has("deferMedia");
    const limit = Number.parseInt(searchParams.get("limit") ?? "", 10);
    const fullContext = buildSessionContext(entries, leafId, { deferThinking, deferToolResultImages });
    const context = Number.isFinite(limit) && limit > 0
      ? paginateSessionContext(fullContext, limit, null, searchParams.get("fromEntryId"))
      : fullContext;

    const header = sm.getHeader();
    const modified = revision.mtime.toISOString();
    const parentSessionId = header?.parentSession
      ? await resolveSessionIdByPath(header.parentSession)
      : undefined;
    const info = header ? {
      path: filePath,
      id: header.id,
      cwd: header.cwd ?? "",
      name: sm.getSessionName(),
      created: header.timestamp,
      modified,
      messageCount: fullContext.messages.length,
      firstMessage: fullContext.messages.find((m) => m.role === "user")
        ? (() => {
            const msg = fullContext.messages.find((m) => m.role === "user")!;
            const c = (msg as { content: unknown }).content;
            return typeof c === "string" ? c : (Array.isArray(c) ? (c.find((b: { type: string }) => b.type === "text") as { text: string } | undefined)?.text ?? "" : "") || "(no messages)";
          })()
        : "(no messages)",
      parentSessionId,
    } : null;

    const response = await sessionJson(req, {
      agentState,
      sessionId: id,
      filePath,
      modified,
      size: revision.size,
      latestLeafId,
      messagesToTip: messagesToTip(entries, leafId, latestLeafId),
      info,
      leafId,
      tree,
      context,
    });
    response.headers.set("Server-Timing", `pi;dur=${(performance.now() - start).toFixed(1)}`);
    return response;
  } catch (error) {
    return errorResponse(error);
  }
}

// PATCH /api/sessions/[id]  body: { name: string } or { archived: boolean }
export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  if (sessionIndex().hidden(id)) return Response.json({ error: "Open this session from Bot Tasks" }, { status: 404 });
  try {
    const { name, archived } = await req.json() as { name?: string; archived?: boolean };
    if (typeof name !== "string" && typeof archived !== "boolean") {
      return NextResponse.json({ error: "name or archived is required" }, { status: 400 });
    }
    const filePath = await resolveSessionPath(id);
    if (!filePath) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    if (typeof archived === "boolean") {
      // Archive state lives in pi-web's archive file; the session file is untouched.
      setPiSessionArchived(id, archived);
    }
    if (typeof name !== "string") return NextResponse.json({ ok: true });
    const sm = SessionManager.open(filePath);
    sm.appendSessionInfo(name.trim());
    invalidateSessionListCache();
    return NextResponse.json({ ok: true });
  } catch (error) {
    return errorResponse(error);
  }
}

// DELETE /api/sessions/[id]
export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  if (sessionIndex().hidden(id)) return Response.json({ error: "Open this session from Bot Tasks" }, { status: 404 });
  try {
    const filePath = await resolveSessionPath(id);
    if (!filePath) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    // Read only the bounded header before deleting.
    const header = readSessionHeader(filePath);
    const parentSessionPath = header?.parentSession;

    // The main chat of an open development task stays (archiving it is still allowed). Folders without
    // dev-tasks records pay only a few stat() calls.
    const owner = typeof header?.cwd === "string" ? devTasks().mainSessionTask(header.cwd, id) : null;
    if (owner) {
      return NextResponse.json({ error: `This is the main chat for “${owner.title}”. Cancel or complete the task before deleting this chat.`, code: "dev_task_main_session", taskId: owner.id }, { status: 409 });
    }

    // Re-attach direct children (forks in the same directory) to this
    // session's parent. Only headers are read to find them; only children are
    // rewritten.
    const targetPathKey = sessionPathKey(filePath);
    const dir = dirname(filePath);
    const reparentFailures: string[] = [];
    let siblingFiles: string[] = [];
    try {
      siblingFiles = readdirSync(dir).filter(
        (file) => file.endsWith(".jsonl") && sessionPathKey(join(dir, file)) !== targetPathKey,
      );
    } catch (error) {
      console.warn("[sessions] could not scan for forked children:", error);
    }
    for (const file of siblingFiles) {
      const childPath = join(dir, file);
      let header: ReturnType<typeof readSessionHeader>;
      try {
        header = readSessionHeader(childPath);
      } catch {
        continue; // unreadable or malformed historical file
      }
      if (!header?.parentSession || sessionPathKey(header.parentSession) !== targetPathKey) continue;
      // A running child appends to its file concurrently; rewriting it now
      // could drop entries. Leave its link dangling (shown as "forked from
      // unavailable session") rather than risk the transcript.
      if (getRpcSession(header.id)?.isRunning()) {
        reparentFailures.push(header.id);
        continue;
      }
      try {
        const content = readFileSync(childPath, "utf8");
        const newline = content.indexOf("\n");
        const rest = newline === -1 ? "" : content.slice(newline);
        const tempPath = `${childPath}.${process.pid}.${Date.now()}.tmp`;
        // Write-then-rename so a crash never leaves a truncated session file.
        writeFileSync(tempPath, JSON.stringify({ ...header, parentSession: parentSessionPath }) + rest);
        renameSync(tempPath, childPath);
      } catch (error) {
        console.warn(`[sessions] could not re-parent ${childPath}:`, error);
        reparentFailures.push(header.id);
      }
    }

    await stopRpcSession(id);
    unlinkSync(filePath);
    invalidateSessionFileCache(filePath);
    invalidateSessionPathCache(id);
    invalidateSessionListCache();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require("@/server/notifications.cjs").removeTarget("pi", id, header?.cwd);
    await forgetSessionInfo(filePath);
    setPiSessionArchived(id, false);
    removeFavoriteConversation("pi", id);
    assignSessionGroup(id, "", null);
    return NextResponse.json(reparentFailures.length ? { ok: true, reparentFailures } : { ok: true });
  } catch (error) {
    return errorResponse(error);
  }
}
