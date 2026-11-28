import { createHash, randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface RecoveryCheckpoint {
  version: 1;
  digest: string;
  consumedChars: number;
  segmentsCompleted: number;
  summary: string;
}

export function recoveryCheckpointPath(agentDir: string, sessionId: string) {
  return join(agentDir, "context-recovery-progress", createHash("sha256").update(sessionId).digest("hex") + ".json");
}

export function readRecoveryCheckpoint(file: string | undefined, digest: string, text: string): RecoveryCheckpoint | null {
  if (!file) return null;
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 128_000) return null;
    const value = JSON.parse(readFileSync(file, "utf8")) as RecoveryCheckpoint;
    if (value.version !== 1 || value.digest !== digest || !Number.isInteger(value.consumedChars) || value.consumedChars <= 0 || value.consumedChars > text.length
      || !Number.isInteger(value.segmentsCompleted) || value.segmentsCompleted < 1 || typeof value.summary !== "string" || !value.summary.trim()) return null;
    // A saved cursor must not split a UTF-16 surrogate pair.
    const before = text.charCodeAt(value.consumedChars - 1), after = text.charCodeAt(value.consumedChars);
    if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) return null;
    return value;
  } catch { return null; }
}

export function saveRecoveryCheckpoint(file: string | undefined, checkpoint: RecoveryCheckpoint) {
  if (!file) return;
  const directory = dirname(file);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(checkpoint), { flag: "wx", mode: 0o600 });
    renameSync(temporary, file);
  } finally { try { unlinkSync(temporary); } catch { /* already renamed */ } }
}

export function removeRecoveryCheckpoint(file: string | undefined) {
  if (!file) return;
  try { unlinkSync(file); } catch { /* missing cache never affects committed history */ }
}
