import { lstat, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

/** Tool error shown when edit/write targets a file outside the allowed root. */
export function writeScopeMessage(root: string): string {
  return `只能修改 ${root} 内的文件`;
}

/** Approximates the SDK's resolveToCwd (leading "@", "~") for callers that only have a tool argument. */
export function resolveScopedPath(cwd: string, path: string): string {
  let value = path.startsWith("@") ? path.slice(1) : path;
  if (value === "~") value = homedir();
  else if (value.startsWith("~/")) value = join(homedir(), value.slice(2));
  return isAbsolute(value) ? resolve(value) : resolve(cwd, value);
}

/**
 * Real location a write to `path` would reach: the realpath of the target if it exists,
 * otherwise the realpath of its nearest existing ancestor plus the missing tail.
 * Dangling symlinks (target or ancestor) have no safe answer and return null.
 */
async function writeLocation(path: string): Promise<string | null> {
  const tail: string[] = [];
  let current = resolve(path);
  for (;;) {
    try { return join(await realpath(current), ...tail.reverse()); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
      // Something exists here (a dangling link) yet cannot be resolved: writing would follow it.
      try { await lstat(current); return null; } catch { /* Missing: continue with the parent. */ }
      const parent = dirname(current);
      if (parent === current) return null;
      tail.push(basename(current)); current = parent;
    }
  }
}

export async function isInsideWriteRoot(root: string, absolutePath: string): Promise<boolean> {
  let realRoot: string;
  try { realRoot = await realpath(root); } catch { return false; }
  const target = await writeLocation(absolutePath);
  if (!target) return false;
  return target === realRoot || target.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep);
}

/** Location check plus a hard-link check: an existing file with other links may share its bytes with a file outside the root. */
export async function assertInsideWriteRoot(root: string, absolutePath: string): Promise<void> {
  if (!(await isInsideWriteRoot(root, absolutePath))) throw new Error(writeScopeMessage(root));
  let info;
  try { info = await stat(absolutePath); } catch { return; }
  if (info.isFile() && info.nlink > 1) throw new Error(`${writeScopeMessage(root)}（${absolutePath} 是硬链接文件，可能指向 ${root} 之外，已拒绝）`);
}

/** Tool names that look like file mutation tools; extension-provided ones get a path pre-check. */
export const WRITE_LIKE_TOOL = /^(write|edit|multi_?edit|apply_?patch|str_replace.*|create_file)$/i;
const PATH_FIELDS = ["path", "file_path", "filePath", "file"] as const;

/**
 * Target paths named by a tool input: string `path`/`file_path`/`filePath`/`file` at the top level
 * and in every object entry of any array (edits, files...). null when the input names none.
 */
export function inputPaths(input: unknown): string[] | null {
  if (!input || typeof input !== "object") return null;
  const paths: string[] = [];
  const collect = (value: Record<string, unknown>) => { for (const field of PATH_FIELDS) if (typeof value[field] === "string") paths.push(value[field] as string); };
  collect(input as Record<string, unknown>);
  for (const value of Object.values(input)) {
    if (!Array.isArray(value)) continue;
    for (const entry of value) if (entry && typeof entry === "object") collect(entry as Record<string, unknown>);
  }
  return paths.length ? paths : null;
}

/** Whether a tool's parameter schema exposes any recognized path field (top level or in array items). */
export function schemaHasPathField(parameters: unknown): boolean {
  const properties = (schema: unknown) => (schema && typeof schema === "object" && (schema as { properties?: unknown }).properties
    && typeof (schema as { properties: unknown }).properties === "object" ? (schema as { properties: Record<string, unknown> }).properties : {});
  const top = properties(parameters);
  if (PATH_FIELDS.some((field) => field in top)) return true;
  return Object.values(top).some((value) => {
    const items = value && typeof value === "object" ? (value as { items?: unknown }).items : undefined;
    return PATH_FIELDS.some((field) => field in properties(items));
  });
}
