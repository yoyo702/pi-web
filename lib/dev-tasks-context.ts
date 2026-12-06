// A plan spec's `context` files, inlined into the briefs of its implementer and reviewers (the
// Trellis-style per-role manifest): the sub-agent starts with the conventions it must follow instead
// of hoping to find them. Bounded by bytes so a brief never balloons; anything over budget, missing,
// binary or outside the repository is replaced by a one-line notice, never silently dropped.
import { closeSync, existsSync, openSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";

export const CONTEXT_FILE_BYTES = 12 * 1024;
export const CONTEXT_TOTAL_BYTES = 32 * 1024;
const MAX_LISTED = 60;

export interface ContextEntry { path: string; reason: string }

function head(file: string, limit: number): { text: string; truncated: boolean; binary: boolean } {
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.alloc(limit + 1);
    const read = readSync(fd, buffer, 0, limit + 1, 0);
    const bytes = buffer.subarray(0, Math.min(read, limit));
    if (bytes.includes(0)) return { text: "", truncated: false, binary: true };
    // Cut inside a multi-byte character cleanly: decode, then drop a trailing replacement character.
    return { text: bytes.toString("utf8").replace(/�$/, ""), truncated: read > limit, binary: false };
  } finally { closeSync(fd); }
}

/** The inlined context block for `entries` (paths relative to `root`, the repository top level); "" when there are none. */
export function contextBlock(root: string, entries: ContextEntry[] | undefined, fileBytes = CONTEXT_FILE_BYTES, totalBytes = CONTEXT_TOTAL_BYTES): string {
  if (!entries?.length) return "";
  let realRoot: string;
  try { realRoot = realpathSync(root); } catch { return ""; }
  let left = totalBytes;
  const parts: string[] = [];
  for (const entry of entries) {
    const label = `### ${entry.path}（${entry.reason}）`;
    const wantsDirectory = entry.path.endsWith("/");
    const path = join(root, entry.path);
    if (!existsSync(path)) { parts.push(`${label}\n（不存在：可能是该子 Spec 要新建的文件）`); continue; }
    let real: string;
    try { real = realpathSync(path); } catch { parts.push(`${label}\n（无法读取）`); continue; }
    if (real !== realRoot && !real.startsWith(realRoot + sep)) { parts.push(`${label}\n（在仓库之外，已跳过）`); continue; }
    const info = statSync(real);
    if (info.isDirectory()) {
      const names = readdirSync(real, { withFileTypes: true }).filter((item) => !item.name.startsWith(".")).map((item) => item.name + (item.isDirectory() ? "/" : "")).sort();
      const listed = names.slice(0, MAX_LISTED).join("\n");
      parts.push(`${label}\n（目录，只列出名称；需要时自己阅读）\n${listed}${names.length > MAX_LISTED ? `\n…另有 ${names.length - MAX_LISTED} 项` : ""}`);
      continue;
    }
    if (wantsDirectory || !info.isFile()) { parts.push(`${label}\n（不是常规文件，已跳过）`); continue; }
    if (left <= 0) { parts.push(`${label}\n（超出上下文总预算，未内联；需要时自己阅读 ${entry.path}）`); continue; }
    const limit = Math.min(fileBytes, left);
    const { text, truncated, binary } = head(real, limit);
    if (binary) { parts.push(`${label}\n（二进制文件，未内联）`); continue; }
    left -= Buffer.byteLength(text);
    parts.push(`${label}\n\`\`\`\n${text}${text.endsWith("\n") ? "" : "\n"}\`\`\`${truncated ? `\n（只内联了前 ${Buffer.byteLength(text)} 字节；其余需要时自己阅读 ${entry.path}）` : ""}`);
  }
  return `上下文文件（方案指定，已内联；按其中的约定做，不要凭记忆）：\n\n${parts.join("\n\n")}`;
}
