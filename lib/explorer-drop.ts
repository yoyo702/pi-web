import { getFileDirectory, normalizeFilePathSlashes } from "./file-paths";

/** Drag data type for an Explorer entry, so drops from other apps are ignored. */
export const EXPLORER_DRAG_TYPE = "application/x-pi-web-explorer-path";

/**
 * Workspace-relative folder ("" for the root) an entry lands in when dropped
 * on `target`: a folder row, a file row (its folder) or empty space (null, the
 * root). Null when the drop would do nothing or cannot work: onto its own
 * folder, or a folder into itself or one of its subfolders.
 */
export function explorerDropFolder(source: { path: string; isDir: boolean }, target: { path: string; isDir: boolean } | null, cwd: string): string | null {
  // Without trailing slashes, so a drive or filesystem root ("C:/", "/") compares like any folder.
  const trim = (value: string) => normalizeFilePathSlashes(value).replace(/\/+$/, "");
  const root = trim(cwd);
  const sourcePath = trim(source.path);
  const folder = !target ? root : trim(target.isDir ? target.path : getFileDirectory(target.path));
  if (folder !== root && !folder.startsWith(`${root}/`)) return null;
  if (trim(getFileDirectory(sourcePath)) === folder) return null;
  if (source.isDir && (folder === sourcePath || folder.startsWith(`${sourcePath}/`))) return null;
  return folder === root ? "" : folder.slice(root.length + 1);
}
