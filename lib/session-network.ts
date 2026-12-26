import { workspaceService, standalone } from "@/lib/workspace-scope";
import { sessionReadFor } from "@/lib/session-read";
import type { SessionInfo } from "./types";

export function historyPageSize() {
  return typeof window !== "undefined" && window.matchMedia("(max-width: 768px)").matches ? 12 : 80;
}

type SessionList = { sessions: SessionInfo[]; runningSessionIds?: string[] };

export const sessionNetworkFor = workspaceService(scope => {
  const { readSessionJson } = sessionReadFor(scope);
  let pending: Promise<SessionList> | null = null;

  // Share only an in-flight scan. A refresh following a mutation must start a
  // new request, and a late completion must never clear that newer request.
  function readSessionList(fresh = false) {
    if (!pending || fresh) {
      const request = readSessionJson<SessionList>("/api/sessions", undefined, 30_000).finally(() => {
        if (pending === request) pending = null;
      });
      pending = request;
    }
    return pending;
  }

  // A short-lived caller may give up without aborting a shared sidebar request.
  async function readSessionListWithin(timeoutMs: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        readSessionList(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Session list timed out")), timeoutMs);
        }),
      ]);
    } finally { clearTimeout(timer); }
  }

  return { readSessionList, readSessionListWithin };
});

export const { readSessionList, readSessionListWithin } = sessionNetworkFor(standalone);
