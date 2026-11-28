import { SessionManager } from "@earendil-works/pi-coding-agent";
import { chmodSync, unlinkSync } from "node:fs";
import { assignSessionGroup, inheritSessionGroup, sessionGroups } from "./pi-web-archive";
import { badRequest, notFound } from "./http-error";
import { resolveProject } from "./worktree";
import { writeUnflushedSession } from "./session-write";
import type { SessionInfo } from "./types";

/** A durable empty conversation, without creating an AgentSession or making a
 * provider request. `sessionDir` is supplied only by isolated SDK tests. */
export async function createGroupedSession(cwd: string, groupId: string, sessionDir?: string): Promise<SessionInfo> {
  const project = await resolveProject(cwd);
  const group = sessionGroups().find((group) => group.id === groupId);
  if (!group) throw notFound("Session group no longer exists");
  if (group.projectRoot !== project.projectRoot) throw badRequest("Choose a group in this project's workspace");
  const manager = SessionManager.create(cwd, sessionDir);
  const file = manager.getSessionFile()!;
  try {
    writeUnflushedSession(manager);
    chmodSync(file, 0o600);
    assignSessionGroup(manager.getSessionId(), project.projectRoot, groupId);
  } catch (error) {
    // This operation owns a brand-new UUID; no source transcript is touched.
    try { unlinkSync(file); } catch { /* creation may have failed before writing */ }
    throw error;
  }
  const timestamp = manager.getHeader()!.timestamp;
  return { id: manager.getSessionId(), path: file, cwd, projectRoot: project.projectRoot,
    ...(project.isWorktree && project.branch ? { worktreeBranch: project.branch } : {}),
    created: timestamp, modified: timestamp, messageCount: 0, firstMessage: "(no messages)" };
}

/** Preserve the fork transaction if the private grouping metadata cannot save. */
export function inheritForkSessionGroup(sourceId: string, newId: string, newFile: string, projectRoot: string): void {
  try { inheritSessionGroup(sourceId, newId, projectRoot); }
  catch (error) { try { unlinkSync(newFile); } catch { /* preserve the original error */ } throw error; }
}
