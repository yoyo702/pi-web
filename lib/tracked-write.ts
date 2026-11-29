import { open, mkdir, writeFile, stat } from "node:fs/promises";
import { createWriteToolDefinition, generateUnifiedPatch, type ToolDefinition, type WriteToolInput } from "@earendil-works/pi-coding-agent";
import { MAX_TURN_PATCH_BYTES, type RecordedFileChange } from "./turn-changes";

const MAX_SOURCE_BYTES = 256 * 1024;
const MAX_CAPTURES = 8;
let activeCaptures = 0;
const installed = new WeakSet<object>();

async function beforeWrite(path: string): Promise<{ text?: string; exists: boolean; unavailable?: RecordedFileChange["unavailable"] }> {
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
    try { return { exists: true, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) }; }
    catch { return { exists: true, unavailable: "binary-file" }; }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false, text: "" };
    return { exists: true, unavailable: "not-recorded" };
  } finally { await file?.close().catch(() => undefined); }
}

/** Same SDK tool, schema, hooks and mutation queue. Capture runs *inside* its write operation. */
export function createTrackedWrite(cwd: string): Pick<ToolDefinition<ReturnType<typeof createWriteToolDefinition>["parameters"], unknown>, "execute"> {
  return { async execute(id, input, signal, update, ctx) {
    let change: RecordedFileChange | undefined;
    const tool = createWriteToolDefinition(cwd, { operations: {
      mkdir: (path) => mkdir(path, { recursive: true }).then(() => undefined),
      writeFile: async (path, content) => {
        // One bounded old image per active tool, released as soon as write completes.
        const capture = activeCaptures < MAX_CAPTURES;
        if (capture) activeCaptures++;
        try {
          const before = capture ? await beforeWrite(path) : { exists: true, unavailable: "not-recorded" as const };
          await writeFile(path, content, "utf8");
          change = { version: 1, path, kind: before.exists ? "modified" : "added" };
          try {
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

/** Decorate only the local SDK definition. Extension-provided write tools keep their own behavior. */
export function installTrackedWrite(session: {
  getAllTools(): { name: string; sourceInfo?: { source: string } }[];
  getToolDefinition?: (name: string) => ToolDefinition | undefined;
}, cwd: string): void {
  if (!session.getToolDefinition) return;
  if (session.getAllTools().find((tool) => tool.name === "write")?.sourceInfo?.source !== "builtin") return;
  const definition = session.getToolDefinition?.("write");
  if (!definition || installed.has(definition.execute)) return;
  const tracked = createTrackedWrite(cwd);
  const execute: ToolDefinition["execute"] = (id, input, signal, update, ctx) => tracked.execute(id, input as WriteToolInput, signal, update, ctx);
  definition.execute = execute;
  installed.add(execute);
}
