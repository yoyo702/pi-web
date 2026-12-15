import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { normalizePiSubagents, normalizePiSubagentSteps, PI_SUBAGENT_MAX_JOBS, PI_SUBAGENT_MAX_RESULT, PI_SUBAGENT_MAX_STEPS, type PiSubagentResult } from "./pi-subagent-types";

const MAX_FILE_BYTES = 1200 * 1024;
const directory = () => process.env.PI_WEB_SUBAGENTS_DIR || join(homedir(), ".pi-web", "subagents");
const filename = (sessionId: string) => createHash("sha256").update(sessionId).digest("hex") + ".json";

export function readPiSubagents(sessionId: string): PiSubagentResult[] {
  let fd;
  try {
    fd = openSync(join(directory(), filename(sessionId)), "r");
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return [];
    const bytes = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < bytes.length) { const n = readSync(fd, bytes, size, bytes.length - size, size); if (!n) break; size += n; }
    if (size > stat.size) return [];
    const rows: unknown = JSON.parse(bytes.subarray(0, size).toString("utf8"));
    if (!Array.isArray(rows)) return [];
    const summaries = normalizePiSubagents(rows);
    return summaries.map((summary) => {
      const row = rows.find((value) => value?.id === summary.id);
      return { ...summary, task: typeof row?.task === "string" ? row.task.slice(0, 16000) : "", result: typeof row?.result === "string" ? row.result.slice(0, PI_SUBAGENT_MAX_RESULT) : "", truncated: row?.truncated === true,
        ...(Array.isArray(row?.steps) ? { steps: normalizePiSubagentSteps(row.steps), stepsTruncated: row.stepsTruncated === true || row.steps.length > PI_SUBAGENT_MAX_STEPS } : {}),
        ...(typeof row?.notificationDelivered === "boolean" ? { notificationDelivered: row.notificationDelivered } : {}),
        ...(typeof row?.submitted === "string" ? { submitted: row.submitted.slice(0, PI_SUBAGENT_MAX_RESULT) } : {}) };
    });
  } catch { return []; } finally { if (fd !== undefined) closeSync(fd); }
}

export function savePiSubagents(sessionId: string, jobs: PiSubagentResult[]): void {
  const dir = directory(), name = filename(sessionId), path = join(dir, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const retained = jobs.slice(-PI_SUBAGENT_MAX_JOBS);
  let body = JSON.stringify(retained);
  while (Buffer.byteLength(body) > MAX_FILE_BYTES) {
    const index = retained.findIndex((job, index) => job.status !== "running" && index < retained.length - 1);
    if (index < 0) throw new Error("Sub-agent history is too large");
    retained.splice(index, 1); body = JSON.stringify(retained);
  }
  const temporary = `${path}.${randomUUID()}.tmp`;
  try { writeFileSync(temporary, body, { mode: 0o600, flag: "wx" }); renameSync(temporary, path); }
  finally { rmSync(temporary, { force: true }); }
  // Keep bounded private history. Running records are never deleted by retention.
  const protectedFiles = new Set([name, ...[...(globalThis.__piWebActiveSubagentOwners ?? [])].map(filename)]);
  const files = readdirSync(dir).filter((file) => /^[a-f0-9]{64}\.json$/.test(file)).map((file) => {
    const stat = statSync(join(dir, file)); return { file, size: stat.size, modified: stat.mtimeMs };
  }).sort((a, b) => Number(protectedFiles.has(b.file)) - Number(protectedFiles.has(a.file)) || b.modified - a.modified);
  let bytes = 0, retainedFiles = 0;
  for (const file of files) {
    if (protectedFiles.has(file.file) || (retainedFiles < 100 && bytes + file.size <= 32 * 1024 * 1024)) {
      bytes += file.size; retainedFiles++; continue;
    }
    rmSync(join(dir, file.file), { force: true });
  }
}

/** A saved running flag has no live process after its owning wrapper is gone. */
export function interruptedPiSubagents(sessionId: string): PiSubagentResult[] {
  return readPiSubagents(sessionId).map((job) => job.status === "running" ? { ...job, status: "interrupted", activity: "Runtime ended", error: "The owning runtime ended before this task completed.", completedAt: job.updatedAt,
    ...(job.steps ? { steps: job.steps.map((step) => step.status === "running" ? { ...step, status: "interrupted" as const } : step) } : {}) } : job);
}
