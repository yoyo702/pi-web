import { open, mkdir, writeFile, stat, readFile, access, lstat } from "node:fs/promises";
import { constants } from "node:fs";
import { createEditToolDefinition, createWriteToolDefinition, generateUnifiedPatch, type ToolDefinition, type WriteToolInput, type EditToolInput } from "@earendil-works/pi-coding-agent";
import { MAX_TURN_PATCH_BYTES, type RecordedFileChange } from "./turn-changes";
import { readCheckpointFile, saveFileChangeCheckpoint, checkpointText } from "./file-change-checkpoints";
import { assertInsideWriteRoot, inputPaths, resolveScopedPath, schemaHasPathField, WRITE_LIKE_TOOL, writeScopeMessage } from "./write-scope";

const MAX_SOURCE_BYTES = 256 * 1024;
const MAX_CAPTURES = 8;
let activeCaptures = 0;
/** Installed executes and the write root each was built with. */
const installed = new WeakMap<object, string | undefined>();
/** Write roots outlive SDK reloads: every tracked-write reinstall reads them from here. */
const writeRoots = new WeakMap<object, string>();

async function beforeWrite(path: string): Promise<{ text?: string; bytes?: Buffer | null; exists: boolean; unavailable?: RecordedFileChange["unavailable"] }> {
  let file;
  try {
    if (!(await stat(path)).isFile()) return { exists: true, unavailable: "not-recorded" };
    file = await open(path, "r");
    if (!(await file.stat()).isFile()) return { exists: true, unavailable: "not-recorded" };
    const buffer = Buffer.alloc(MAX_SOURCE_BYTES + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const read = await file.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (!read.bytesRead) break;
      bytesRead += read.bytesRead;
    }
    if (bytesRead > MAX_SOURCE_BYTES) return { exists: true, unavailable: "large-file" };
    const bytes = buffer.subarray(0, bytesRead);
    if (bytes.includes(0)) return { exists: true, unavailable: "binary-file" };
    try { return { exists: true, bytes, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) }; }
    catch { return { exists: true, unavailable: "binary-file" }; }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false, text: "", bytes: null };
    return { exists: true, unavailable: "not-recorded" };
  } finally { await file?.close().catch(() => undefined); }
}

/** Same SDK tool, schema, hooks and mutation queue. Capture runs *inside* its write operation. */
export function createTrackedWrite(cwd: string, writeRoot?: string): Pick<ToolDefinition<ReturnType<typeof createWriteToolDefinition>["parameters"], unknown>, "execute"> {
  return { async execute(id, input, signal, update, ctx) {
    let change: RecordedFileChange | undefined;
    // Early refusal with a clean message; the checks inside the operations are authoritative.
    if (writeRoot) await assertInsideWriteRoot(writeRoot, resolveScopedPath(ctx?.cwd || cwd, input.path));
    const tool = createWriteToolDefinition(cwd, { operations: {
      mkdir: async (path) => {
        if (writeRoot) await assertInsideWriteRoot(writeRoot, path);
        await mkdir(path, { recursive: true });
      },
      writeFile: async (path, content) => {
        if (writeRoot) await assertInsideWriteRoot(writeRoot, path);
        // One bounded old image per active tool, released as soon as write completes.
        const capture = activeCaptures < MAX_CAPTURES;
        if (capture) activeCaptures++;
        try {
          const before = capture ? await beforeWrite(path) : { exists: true, unavailable: "not-recorded" as const };
          await writeFile(path, content, "utf8");
          change = { version: 1, path, kind: before.exists ? "modified" : "added" };
          try {
            if (before.bytes !== undefined) {
              try {
                const current = readCheckpointFile(path);
                if (current?.bytes.equals(Buffer.from(content))) change.checkpointId = saveFileChangeCheckpoint(path, before.bytes, current.bytes);
              } catch { /* Keep the existing display diff even without a checkpoint. */ }
            }
            if (before.text === undefined) { change.unavailable = before.unavailable; return; }
            if (content.includes("\0")) { change.unavailable = "binary-file"; return; }
            if (before.exists && before.text === content) { change.unchanged = true; return; }
            if (Buffer.byteLength(content) > MAX_SOURCE_BYTES) { change.unavailable = "large-file"; return; }
            const patch = generateUnifiedPatch(path, before.text, content);
            if (Buffer.byteLength(patch) <= MAX_TURN_PATCH_BYTES) change.patch = patch;
            else change.unavailable = "large-file";
          } catch { change.unavailable = "not-recorded"; }
        } finally { if (capture) activeCaptures--; }
      },
    } });
    const result = await tool.execute(id, input, signal, update, ctx);
    return change ? { ...result, details: { piWebChange: change } } : result;
  } };
}

/** Preserve SDK matching, BOM/line-ending handling, renderers and the shared mutation queue. */
export function createTrackedEdit(cwd: string, writeRoot?: string): Pick<ReturnType<typeof createEditToolDefinition>, "execute"> {
  return { async execute(id, input, signal, update, ctx) {
    if (writeRoot && typeof (input as { path?: unknown })?.path === "string") await assertInsideWriteRoot(writeRoot, resolveScopedPath(ctx?.cwd || cwd, input.path));
    let before: Buffer | undefined, checkpointId: string | undefined, changedPath = "";
    const capture = activeCaptures < MAX_CAPTURES;
    if (capture) activeCaptures++;
    try {
      const tool = createEditToolDefinition(cwd, { operations: {
        access: async (path) => {
          if (writeRoot) await assertInsideWriteRoot(writeRoot, path);
          await access(path, constants.R_OK | constants.W_OK);
        },
        readFile: async (path) => {
          if (writeRoot) await assertInsideWriteRoot(writeRoot, path);
          const bytes = await readFile(path);
          if (capture && checkpointText(bytes)) {
            try {
              const info = await lstat(path);
              if (info.isFile() && info.nlink === 1) before = bytes;
            } catch { /* Capturing must not fail a successful SDK read. */ }
          }
          return bytes;
        },
        writeFile: async (path, content) => {
          if (writeRoot) await assertInsideWriteRoot(writeRoot, path);
          changedPath = path;
          await writeFile(path, content, "utf8");
          if (before) {
            try {
              const current = readCheckpointFile(path);
              if (current?.bytes.equals(Buffer.from(content))) checkpointId = saveFileChangeCheckpoint(path, before, current.bytes);
            } catch { /* Unavailable checkpoints do not change tool behavior. */ }
          }
        },
      } });
      const result = await tool.execute(id, input, signal, update, ctx);
      return checkpointId ? { ...result, details: { ...result.details!, piWebChange: { version: 1, path: changedPath, kind: "modified", patch: result.details?.patch, checkpointId } } } : result;
    } finally { if (capture) activeCaptures--; }
  } };
}

export interface WriteScopeReport {
  root: string;
  /** Extension/SDK write-like tools that got a path pre-check. */
  wrapped: string[];
  /** Write-like tools whose input names no recognized path field: every call is refused. */
  refused: string[];
}
const scopeReports = new WeakMap<object, WriteScopeReport>();
/** Guarded extension executes and the root each was built with. */
const guarded = new WeakMap<object, string>();

/** Pre-check on the input path(s) of a write-like tool we cannot instrument from inside. */
function guardExtensionTool(definition: ToolDefinition, root: string, cwd: string, confinable: boolean): void {
  if (guarded.get(definition.execute) === root) return;
  const original = definition.execute, name = definition.name;
  const execute: ToolDefinition["execute"] = async (id, input, signal, update, ctx) => {
    const paths = confinable ? inputPaths(input) : null;
    if (!paths) throw new Error(`${writeScopeMessage(root)}（工具 ${name} 的输入没有可识别的文件路径，无法限制写入范围，已拒绝）`);
    for (const path of paths) await assertInsideWriteRoot(root, resolveScopedPath(ctx?.cwd || cwd, path));
    return original.call(definition, id, input, signal, update, ctx);
  };
  definition.execute = execute;
  guarded.set(execute, root);
}

/** Decorate only local SDK definitions. Extension-provided tools keep their own behavior unless a write scope is active. */
export function installTrackedWrite(session: {
  getAllTools(): { name: string; sourceInfo?: { source: string }; parameters?: unknown }[];
  getToolDefinition?: (name: string) => ToolDefinition | undefined;
}, cwd: string): void {
  if (!session.getToolDefinition) return;
  const writeRoot = writeRoots.get(session);
  const tools = session.getAllTools();
  for (const name of ["write", "edit"] as const) {
    if (tools.find((tool) => tool.name === name)?.sourceInfo?.source !== "builtin") continue;
    const definition = session.getToolDefinition(name);
    if (!definition || (installed.has(definition.execute) && installed.get(definition.execute) === writeRoot)) continue;
    const execute: ToolDefinition["execute"] = name === "write"
      ? (id, input, signal, update, ctx) => createTrackedWrite(cwd, writeRoot).execute(id, input as WriteToolInput, signal, update, ctx)
      : (id, input, signal, update, ctx) => createTrackedEdit(cwd, writeRoot).execute(id, input as EditToolInput, signal, update, ctx);
    definition.execute = execute;
    installed.set(execute, writeRoot);
  }
  if (!writeRoot) return;
  // Fail closed: an extension may replace write/edit or add its own mutation tool. Every
  // registered write-like tool that is not a deeply scoped built-in gets a path pre-check.
  const report: WriteScopeReport = { root: writeRoot, wrapped: [], refused: [] };
  for (const tool of tools) {
    if (!WRITE_LIKE_TOOL.test(tool.name)) continue;
    if (tool.sourceInfo?.source === "builtin" && (tool.name === "write" || tool.name === "edit")) continue;
    const definition = session.getToolDefinition(tool.name);
    if (!definition) continue;
    const confinable = schemaHasPathField(definition.parameters ?? tool.parameters);
    guardExtensionTool(definition, writeRoot, cwd, confinable);
    (confinable ? report.wrapped : report.refused).push(tool.name);
  }
  scopeReports.set(session, report);
}

/**
 * Confine the session's file mutation tools to `root`. The root is remembered per session, so
 * every later installTrackedWrite (after SDK reloads) keeps it.
 *
 * This is a guard, not an isolation boundary (compare the file access allow-list in AGENTS.md):
 * bash/powershell are not covered, and a path can still change between the check and the write.
 */
export function installWriteScope(session: Parameters<typeof installTrackedWrite>[0] & { sessionManager: { getCwd(): string } }, root: string): WriteScopeReport {
  writeRoots.set(session, root);
  installTrackedWrite(session, session.sessionManager.getCwd());
  return writeScopeReport(session)!;
}

/** Latest wrapped/refused tool report of a scoped session (undefined when unscoped). */
export function writeScopeReport(session: object): WriteScopeReport | undefined {
  const report = scopeReports.get(session);
  return report ? { root: report.root, wrapped: [...report.wrapped], refused: [...report.refused] } : undefined;
}
