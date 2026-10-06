import { SessionManager } from "@earendil-works/pi-coding-agent";
import { writeUnflushedSession } from "./session-write";

/** Copy the active branch including its leaf, without changing the source manager. */
export function forkCurrentSession(manager: SessionManager, selectedLeafId?: string | null) {
  const file = manager.getSessionFile();
  const leaf = selectedLeafId ?? manager.getLeafId();
  if (!manager.isPersisted() || !file || !leaf) throw new Error("No saved conversation to fork");
  const copy = SessionManager.open(file, manager.getSessionDir());
  if (!copy.getEntry(leaf)) throw new Error("The current conversation changed; reload before forking");
  const newSessionFile = copy.createBranchedSession(leaf);
  if (!newSessionFile) throw new Error("Failed to create forked session");
  writeUnflushedSession(copy);
  return { newSessionId: copy.getSessionId(), newSessionFile };
}
