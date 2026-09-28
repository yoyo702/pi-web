import fs from "fs";
import path from "path";
import { spawn } from "child_process";
import { isDefaultIgnoredName } from "./file-ignore";

/** Hard caps on the full in-memory listing that ?q= searches against */
export const GIT_HARD_CAP = 200_000;
export const WALK_HARD_CAP = 50_000;
const MAX_WALK_DEPTH = 8;
const GIT_TIMEOUT_MS = 10_000;

export interface FileListing {
  /** Full listing up to the hard cap (not the client cap) */
  files: string[];
  /** True when even the hard cap was exceeded */
  hardTruncated: boolean;
}

export interface ListingOptions {
  signal?: AbortSignal;
  /** Files found so far; called as the listing grows. */
  onProgress?: (files: number) => void;
}

function isMacMetadataPath(filePath: string): boolean {
  return filePath.split(/[\\/]/).some((part) => part.startsWith("._"));
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new DOMException("The listing was canceled", "AbortError");
}

/** `git ls-files` (tracked plus untracked, honouring .gitignore), streamed so
 * progress can be reported. Null when this is not a Git repository (or git is
 * missing), so the caller falls back to the walk. */
export function listWithGit(cwd: string, { signal, onProgress }: ListingOptions = {}): Promise<FileListing | null> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError(signal)); return; }
    const child = spawn("git", ["-C", cwd, "ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
      env: { ...process.env, LC_ALL: "C" },
      stdio: ["ignore", "pipe", "ignore"],
    });
    const files: string[] = [];
    let partial = "";
    let settled = false;
    const finish = (result: FileListing | null, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      child.stdout.destroy();
      child.kill();
      if (error) reject(error);
      else resolve(result);
    };
    const onAbort = () => finish(null, abortError(signal!));
    // A listing that takes too long is treated like a non-repository: the
    // bounded walk still finds the shallow files.
    const timer = setTimeout(() => finish(null), GIT_TIMEOUT_MS);
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (settled) return;
      const parts = (partial + chunk).split("\0");
      partial = parts.pop() ?? "";
      for (const filePath of parts) {
        if (!filePath || isMacMetadataPath(filePath)) continue;
        if (files.length >= GIT_HARD_CAP) { finish({ files, hardTruncated: true }); return; }
        files.push(filePath);
      }
      onProgress?.(files.length);
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (code !== 0) { finish(null); return; }
      if (partial && !isMacMetadataPath(partial) && files.length < GIT_HARD_CAP) files.push(partial);
      finish({ files, hardTruncated: false });
    });
  });
}

/** Breadth-first walk (shallow files win when the cap truncates the listing)
 * for folders that are not Git repositories, or when ignored files are
 * wanted. Always skips `.git` and `node_modules`. Yields between folders so a
 * large tree neither blocks the server nor outlives a canceled request. */
export async function listWithWalk(cwd: string, includeIgnored = false, { signal, onProgress }: ListingOptions = {}): Promise<FileListing> {
  const files: string[] = [];
  const queue: Array<{ abs: string; rel: string; depth: number }> = [{ abs: cwd, rel: "", depth: 0 }];
  while (queue.length > 0) {
    if (signal?.aborted) throw abortError(signal);
    const { abs, rel, depth } = queue.shift()!;
    let dirents: fs.Dirent[];
    try {
      dirents = await fs.promises.readdir(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirents) {
      if (d.name.startsWith("._")) continue;
      const alwaysIgnored = d.name === ".git" || d.name === "node_modules";
      if (alwaysIgnored || (!includeIgnored && isDefaultIgnoredName(d.name))) continue;
      const childRel = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) {
        if (depth + 1 <= MAX_WALK_DEPTH) queue.push({ abs: path.join(abs, d.name), rel: childRel, depth: depth + 1 });
      } else if (d.isFile()) {
        if (files.length >= WALK_HARD_CAP) return { files, hardTruncated: true };
        files.push(childRel);
      }
    }
    onProgress?.(files.length);
  }
  return { files, hardTruncated: false };
}

interface RunningTask<T> {
  controller: AbortController;
  promise: Promise<T>;
  progress: number;
  users: number;
}

/**
 * Runs at most one task per key; callers asking for a running key share it.
 * A caller that aborts stops waiting, and the task itself is canceled once no
 * caller is left, so a search nobody waits for stops using the disk.
 */
export function createSharedTasks<T>() {
  const running = new Map<string, RunningTask<T>>();
  return {
    run(key: string, start: (signal: AbortSignal, report: (progress: number) => void) => Promise<T>, signal?: AbortSignal): Promise<T> {
      if (signal?.aborted) return Promise.reject(abortError(signal));
      let task = running.get(key);
      if (!task) {
        const controller = new AbortController();
        const created: RunningTask<T> = { controller, progress: 0, users: 0, promise: Promise.resolve() as Promise<T> };
        created.promise = start(controller.signal, (progress) => { created.progress = progress; })
          .finally(() => { if (running.get(key) === created) running.delete(key); });
        // Nobody may be waiting when a canceled task settles.
        created.promise.catch(() => {});
        running.set(key, created);
        task = created;
      }
      const current = task;
      current.users += 1;
      return new Promise<T>((resolve, reject) => {
        let left = false;
        const leave = () => {
          if (left) return;
          left = true;
          signal?.removeEventListener("abort", onAbort);
          current.users -= 1;
        };
        const onAbort = () => {
          leave();
          if (current.users === 0) {
            current.controller.abort();
            if (running.get(key) === current) running.delete(key);
          }
          reject(abortError(signal!));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        current.promise.then(
          (value) => { leave(); resolve(value); },
          (error: unknown) => { leave(); reject(error); },
        );
      });
    },
    /** Progress of the running task for `key`, or null when none is running. */
    progress(key: string): number | null {
      return running.get(key)?.progress ?? null;
    },
  };
}
