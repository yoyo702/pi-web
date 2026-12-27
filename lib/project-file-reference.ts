import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { isDefaultIgnoredName } from "@/lib/file-ignore";
import { createSharedTasks } from "@/lib/file-index-listing";
import { isPathWithinRoots } from "@/lib/path-security";

type Result = { matches: string[]; truncated: boolean };
const searches = createSharedTasks<Result>();
// Only cache results that already require confirmation. A cached hit can never
// authorize opening a file, hide a new direct match, or trigger auto-selection.
const recent = new Map<string, { result: Result; expires: number }>();

// Called only after both lexical and real-path authorization of cwd.
export async function findProjectFiles(cwd: string, name: string, signal?: AbortSignal) {
  if (name.length > 255 || !/^[\p{L}\p{N}_.@+-]+\.[a-zA-Z][\w-]{0,12}$/u.test(name)) return null;
  const root = await realpath(cwd);
  const key = JSON.stringify([root, name]);
  return searches.run(key, async abort => {
    const direct = path.join(root, name);
    try {
      const stat = await lstat(direct);
      recent.delete(key);
      return { matches: stat.isFile() ? [name] : [], truncated: false };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const prior = recent.get(key);
    if (prior && prior.expires > Date.now()) {
      const valid = await Promise.all(prior.result.matches.map(async file => {
        const target = path.join(root, file);
        return await realpath(target) === target && (await lstat(target)).isFile();
      })).catch(() => null);
      if (valid?.every(Boolean)) return prior.result;
    }
    recent.delete(key);
    const result = await search(root, name, abort);
    if (result.matches.length && (result.truncated || result.matches.length > 1)) {
      if (recent.size >= 64) recent.delete(recent.keys().next().value!);
      recent.set(key, { result, expires: Date.now() + 3000 });
    }
    return result;
  }, signal);
}

async function search(root: string, name: string, signal: AbortSignal): Promise<Result> {
  // Local deployment notes may be gitignored. Walk without following symlinks.
  const roots = new Set([root]);
  const folders = [""];
  const matches: string[] = [];
  let truncated = false;
  for (let i = 0; i < folders.length; i++) {
    signal.throwIfAborted();
    const folder = folders[i];
    const dir = path.join(root, folder);
    const canonical = await realpath(dir).catch(() => null);
    if (canonical !== dir || !isPathWithinRoots(canonical, roots)) { truncated = true; continue; }
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
    if (!entries) { truncated = true; continue; }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || entry.name.includes("\\") || /\p{Cc}/u.test(entry.name)) continue;
      const relative = folder ? folder + "/" + entry.name : entry.name;
      if (entry.isDirectory() && !entry.name.startsWith(".") && !isDefaultIgnoredName(entry.name)) {
        if (folders.length < 12000) folders.push(relative);
        else truncated = true;
      } else if (entry.isFile() && entry.name === name) {
        const target = path.join(dir, name);
        if (await realpath(target).catch(() => null) !== target) { truncated = true; continue; }
        if (matches.length === 20) return { matches, truncated: true };
        matches.push(relative);
      }
    }
  }
  return { matches, truncated };
}
