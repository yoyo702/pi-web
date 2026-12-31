import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { workDependencies, type BotWork } from "./bot-types";

const digest = (id: string) => createHash("sha256").update(id).digest("hex");
export const evidenceFolder = (dir: string, id: string) => join(dir, "evidence", digest(id));

/** Run only after ledger replacement, or on recovery. A missing or unreadable
 * ledger is never authority to delete files. */
export function pruneEvidence(dir: string) {
  const root = join(dir, "evidence");
  try {
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ||
        !lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return;
    const { works } = JSON.parse(readFileSync(join(dir, "work.json"), "utf8")) as { works: BotWork[] };
    if (!Array.isArray(works) || works.some(w => !w || typeof w.id !== "string" || !w.id)) return;
    const keep = new Set(works.flatMap(w => [w.id, w.of, w.retryOf, ...workDependencies(w)])
      .filter((id): id is string => !!id).map(digest));
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name) && !keep.has(entry.name))
        rmSync(join(root, entry.name), { recursive: true, force: true });
    }
  } catch {
    console.warn("[bots] Verification history cleanup deferred");
  }
}

const pending = new Set<string>();
export function scheduleEvidenceCleanup(dir: string) {
  if (pending.has(dir)) return;
  pending.add(dir);
  setTimeout(() => {
    pending.delete(dir);
    pruneEvidence(dir);
  }, 60_000).unref();
}
