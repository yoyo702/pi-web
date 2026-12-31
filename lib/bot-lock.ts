// One process runs the Bots of a folder. A second one would take work that is running for interrupted, start
// queued work again and answer the same chats. The lock lasts as long as its process: the file stays, and is
// recognized as stale by the process id and when that process started, since ids are used again.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HttpError } from "./http-error";

const startOf = (pid: number): string => {
  try { return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 3000, env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { return ""; }
};
const isAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
};

function holderOf(file: string): { pid: number; started: string } | null {
  try {
    const { pid, started } = JSON.parse(readFileSync(file, "utf8")) as { pid?: unknown; started?: unknown };
    return Number.isSafeInteger(pid) && (pid as number) > 0 ? { pid: pid as number, started: String(started ?? "") } : null;
  } catch { return null; } // Gone, or cut short by a crash.
}
function isHeld({ pid, started }: { pid: number; started: string }): boolean {
  if (pid === process.pid || !isAlive(pid)) return false;
  const now = started && startOf(pid);
  // Where the start cannot be told, a process with this id counts as the holder.
  return !now || now === started;
}

/** Takes the lock until this process ends; throws while another one has it. */
export function lockBots(root: string): void {
  const file = join(root, "service.lock"), own = JSON.stringify({ pid: process.pid, started: startOf(process.pid) });
  mkdirSync(root, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 3; attempt++) {
    try { writeFileSync(file, own, { mode: 0o600, flag: "wx" }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const holder = holderOf(file);
      if (holder && isHeld(holder)) break;
      rmSync(file, { force: true });
      continue;
    }
    return;
  }
  throw new HttpError(503, `Another TianForge (process ${holderOf(file)?.pid ?? "unknown"}) runs the Bots in ${root}. Stop it, or set TIANFORGE_BOTS_DIR to another folder.`, { code: "bots_locked" });
}
