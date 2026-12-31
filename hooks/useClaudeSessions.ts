"use client";

import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useCallback } from "react";
import { useSessionCatalog } from "@/hooks/useSessionCatalog";

/** A Claude Code session of one workspace folder, as listed by `/api/claude/sessions`. */
export interface ClaudeSession {
  /** Started or gone on with in TianForge (server/sessions-here.cjs). */
  here?: boolean;
  id: string;
  /** Claude's custom or generated title, else the first prompt. */
  title: string;
  firstMessage: string | null;
  cwd: string | null;
  gitBranch: string | null;
  createdAt: string | null;
  updatedAt: string;
  size: number;
  archived: boolean;
  /** The Bot that started it for its work. */
  bot?: { id: string; name: string };
  /** Set while a terminal resumes (writes) this session or Claude Chat runs it. */
  runtime: { owner: "terminal"; state: "running"; terminalId: string } | { owner: "chat"; state: "idle" | "running" | "approval"; connected: boolean } | null;
}

const PAGE_SIZE = 50;
/** The server returns at most this many per request. */
const MAX_PAGE = 200;

/**
 * The folder's Claude sessions, loaded only while `enabled` (the Claude tree is
 * open). Claude writes its session files itself, so the list is re-read every
 * 30 s while visible and whenever `changeKey` changes (a Claude terminal
 * started or ended).
 */
export function useClaudeSessions(cwd: string, { enabled, query, changeKey, refreshKey, archived }: { enabled: boolean; query: string; changeKey: string; refreshKey?: number; archived?: boolean }) {
  const scope = useWorkspaceScope();
  const { fetch } = scope;

  const fetchPage = useCallback(async (cursor = "0", wanted = 0) => {
    const limit = Math.min(MAX_PAGE, Math.max(PAGE_SIZE, wanted));
    const params = new URLSearchParams({ cwd, limit: String(limit), cursor, archived: String(Boolean(archived)) });
    if (query) params.set("q", query);
    const response = await fetch(`/api/claude/sessions?${params}`, { cache: "no-store" });
    if (!response.ok) throw new Error("Unable to load Claude sessions");
    const data = await response.json() as { sessions?: ClaudeSession[]; nextCursor?: string | null };
    return { page: data.sessions ?? [], cursor: data.nextCursor ?? null };
  }, [cwd, archived, query, fetch]);

  return useSessionCatalog(fetchPage, { enabled: enabled && !!cwd, refreshKey, changeKey, poll: true });
}
