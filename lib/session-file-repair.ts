import { copyFileSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "fs";
import { diagnoseSessionContent, type SessionDiagnosis } from "./session-diagnosis";

export type SessionFileReport = Omit<SessionDiagnosis, "repaired"> & { file: string; size: number };

export function checkSessionFile(filePath: string): SessionFileReport {
  return inspect(filePath).report;
}

function inspect(filePath: string) {
  const stat = statSync(filePath);
  const { repaired, ...diagnosis } = diagnoseSessionContent(readFileSync(filePath, "utf8"));
  return { stat, repaired, report: { file: filePath, size: stat.size, ...diagnosis } };
}

export class SessionRepairConflict extends Error {}

/**
 * Rewrites a damaged session file in place, keeping the original as
 * `<file>.<time>.bak` (not .jsonl, so it never lists as a session). Throws
 * SessionRepairConflict when there is nothing repairable or the file changed
 * while repairing; on any failure the file is untouched and no backup is left.
 * The caller must make sure no agent is writing to it. `beforeCommit` is a test
 * hook that runs just before the change check.
 */
export function repairSessionFile(
  filePath: string,
  { now = Date.now(), beforeCommit }: { now?: number; beforeCommit?: () => void } = {},
): SessionFileReport & { backup: string } {
  const { stat, repaired, report } = inspect(filePath);
  if (repaired === null) {
    throw new SessionRepairConflict(report.issues.length ? "These problems cannot be repaired automatically" : "Nothing to repair");
  }
  const backup = `${filePath}.${now}.bak`;
  const tempPath = `${filePath}.${process.pid}.${now}.tmp`;
  let committed = false;
  try {
    copyFileSync(filePath, backup);
    writeFileSync(tempPath, repaired);
    beforeCommit?.();
    const current = statSync(filePath);
    if (current.size !== stat.size || current.mtimeMs !== stat.mtimeMs) {
      throw new SessionRepairConflict("The session changed while repairing; check it again");
    }
    // Write-then-rename so a crash never leaves a half-written session file.
    renameSync(tempPath, filePath);
    committed = true;
  } finally {
    if (!committed) {
      for (const leftover of [tempPath, backup]) {
        try { unlinkSync(leftover); } catch { /* never created */ }
      }
    }
  }
  return { ...inspect(filePath).report, backup };
}
