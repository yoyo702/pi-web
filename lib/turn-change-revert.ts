import { createHash, randomUUID } from "node:crypto";
import { chmodSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { createWriteTool } from "@earendil-works/pi-coding-agent";
import { contentHash, readCheckpointFile, readFileChangeCheckpoint, saveRevertBackup } from "./file-change-checkpoints";
import { HttpError } from "./http-error";
import type { TurnFileChange } from "./turn-changes";

export interface RevertPreview {
  status: "ready" | "unavailable" | "conflict" | "reverted";
  reason?: string;
  expectedHash?: string;
  removesFile?: boolean;
}

function within(root: string, target: string) {
  const rel = relative(root, target);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function authorizePath(cwd: string, path: string) {
  if (resolve(path) !== path || !within(resolve(cwd), path) || relative(cwd, path).split(sep).includes(".git")) throw new HttpError(403, "This file cannot be reverted in this workspace");
  let parent: string;
  try { parent = realpathSync(dirname(path)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new HttpError(409, "The file's folder no longer exists"); throw error; }
  if (!within(realpathSync(cwd), parent)) throw new HttpError(403, "The file's parent leaves the workspace");
}

function plan(file: TurnFileChange) {
  if (!file.edits.length || file.edits.length > 50 || file.oldPath || file.edits.some((edit) => !edit.checkpointId || edit.fragment)) return null;
  const snapshots = file.edits.map((edit) => readFileChangeCheckpoint(edit.checkpointId!));
  if (snapshots.some((saved) => !saved || saved.path !== file.path)) return null;
  const changes = snapshots as NonNullable<typeof snapshots[number]>[];
  for (let index = 1; index < changes.length; index++) {
    if (changes[index].beforeHash !== changes[index - 1].afterHash) return null;
  }
  const fingerprint = createHash("sha256").update(JSON.stringify([file.path, file.edits.map((edit, index) => [edit.checkpointId, changes[index].beforeHash, changes[index].afterHash])])).digest("hex");
  return { first: changes[0], last: changes.at(-1)!, fingerprint };
}

export function previewTurnFileRevert(cwd: string, file: TurnFileChange, busy = false): RevertPreview {
  try { authorizePath(cwd, file.path); }
  catch (error) { if (error instanceof HttpError && error.status === 409) return { status: "conflict", reason: error.message }; throw error; }
  if (busy) return { status: "conflict", reason: "Wait for the session to finish before reverting a file." };
  const saved = plan(file);
  if (!saved) return { status: "unavailable", reason: "Complete version checkpoints are unavailable for these edits. Older records, incomplete changes, and expired checkpoints remain read-only." };
  try {
    const current = readCheckpointFile(file.path);
    const hash = current ? contentHash(current.bytes) : null;
    if (hash === saved.first.beforeHash) return { status: "reverted", reason: "This file already matches its version before the turn." };
    if (hash !== saved.last.afterHash) return { status: "conflict", reason: "This file changed after the recorded edits. Reverting would overwrite later work." };
    return { status: "ready", expectedHash: saved.fingerprint, removesFile: saved.first.before === null };
  } catch { return { status: "conflict", reason: "The file is no longer a small UTF-8 text file without links." }; }
}

/** Reuse the SDK's actual per-file mutation queue, then recheck and commit synchronously. */
export async function revertTurnFile(cwd: string, loadFile: () => TurnFileChange, expectedHash: string, isBusy: () => boolean = () => false) {
  const initial = loadFile();
  authorizePath(cwd, initial.path);
  let backupPath = "";
  const tool = createWriteTool(cwd, { operations: {
    mkdir: async () => {}, // Never create a missing parent during recovery.
    writeFile: async (path) => {
      const file = loadFile();
      if (file.path !== initial.path || path !== initial.path) throw new HttpError(409, "The recorded file changed; reload its review");
      const preview = previewTurnFileRevert(cwd, file, isBusy());
      if (preview.status !== "ready") throw new HttpError(409, preview.reason || "Revert is unavailable");
      if (preview.expectedHash !== expectedHash) throw new HttpError(409, "The file changed after the revert preview; review it again");
      const saved = plan(file)!;
      const current = readCheckpointFile(path)!;
      const temporary = `${path}.pi-web-revert-${randomUUID()}.tmp`;
      try {
        // A plain, private recovery file is saved before changing or removing the target.
        backupPath = saveRevertBackup(current.bytes);
        if (saved.first.before !== null) {
          writeFileSync(temporary, Buffer.from(saved.first.before, "base64"), { mode: 0o600, flag: "wx" });
          chmodSync(temporary, current.mode & 0o777);
        }
        authorizePath(cwd, path);
        const latest = readCheckpointFile(path);
        if (!latest || latest.ino !== current.ino || latest.dev !== current.dev || contentHash(latest.bytes) !== saved.last.afterHash || isBusy()) throw new HttpError(409, "The file or session changed before the revert; no changes were applied");
        if (saved.first.before === null) unlinkSync(path);
        else renameSync(temporary, path);
        // The existing Explorer/file-viewer refresh reads the new state; recorded diffs remain historical.
        const cache = (globalThis as typeof globalThis & { __piFileIndexCache?: Map<string, unknown> }).__piFileIndexCache;
        cache?.delete(`${cwd}\0default`); cache?.delete(`${cwd}\0all`);
      } finally { rmSync(temporary, { force: true }); }
    },
  } });
  await tool.execute("pi-web-revert", { path: initial.path, content: "" });
  return { status: "reverted" as const, backupPath };
}
