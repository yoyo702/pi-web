"use strict";

const MAX_PATCH_BYTES = 128 * 1024;
/** Keep Claude's actual structured tool result, rather than fabricating a preimage from Write input. */
function recordedChange(record) {
  const content = record?.message?.content;
  const results = Array.isArray(content) ? content.filter((block) => block?.type === "tool_result") : [];
  if (results.length !== 1 || results[0].is_error) return null;
  const result = record.toolUseResult ?? record.tool_use_result;
  if (!result || typeof result !== "object" || typeof result.filePath !== "string" || result.filePath.length > 16384) return null;
  const change = { version: 1, path: result.filePath, kind: result.type === "create" ? "added" : "modified" };
  const hunks = result.structuredPatch;
  if ((!Array.isArray(hunks) || !hunks.length) && result.type === "create" && typeof result.content === "string") {
    if (Buffer.byteLength(result.content) > MAX_PATCH_BYTES - 1024) return { ...change, unavailable: "large-file" };
    if (!result.content) return { ...change, patch: "" };
    const lines = result.content.replace(/\n$/, "").split("\n");
    return { ...change, patch: [`--- /dev/null`, `+++ b/${result.filePath}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((line) => `+${line}`)].join("\n") };
  }
  if (!Array.isArray(hunks) || !hunks.length) return null;
  if (hunks.length > 500) return { ...change, unavailable: "large-file" };
  const parts = [`--- ${change.kind === "added" ? "/dev/null" : `a/${result.filePath}`}`, `+++ b/${result.filePath}`];
  let bytes = parts.join("\n").length;
  for (const hunk of hunks) {
    if (![hunk?.oldStart, hunk?.oldLines, hunk?.newStart, hunk?.newLines].every((n) => Number.isSafeInteger(n) && n >= 0) || !Array.isArray(hunk.lines)) return null;
    let old = 0, added = 0;
    for (const line of hunk.lines) {
      if (typeof line !== "string" || !/^[ +\-\\]/.test(line)) return null;
      if (line[0] === " " || line[0] === "-") old++;
      if (line[0] === " " || line[0] === "+") added++;
      bytes += Buffer.byteLength(line) + 1;
      if (bytes > MAX_PATCH_BYTES) return { ...change, unavailable: "large-file" };
    }
    if (old !== hunk.oldLines || added !== hunk.newLines) return null;
    parts.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`, ...hunk.lines);
  }
  const patch = parts.join("\n");
  return Buffer.byteLength(patch) <= MAX_PATCH_BYTES ? { ...change, patch } : { ...change, unavailable: "large-file" };
}
module.exports = { recordedChange };
