import { chmodSync, copyFileSync, mkdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { conflict } from "./http-error";

/** Recovery never truncates history; also retain a private byte-for-byte pre-checkpoint copy. */
export function createContextRecoveryBackup(file: string, agentDir: string): string {
  const before = statSync(file);
  const directory = join(agentDir, "context-recovery-backups");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const backup = join(directory, `${basename(file)}.${randomUUID()}.bak`);
  copyFileSync(file, backup);
  chmodSync(backup, 0o600);
  const after = statSync(file);
  if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw conflict("The session changed while backing it up; recovery was not started");
  return backup;
}
