import { readdir, stat } from "node:fs/promises";
import { join, relative, isAbsolute } from "node:path";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { archivedPiSessionIds } from "@/lib/pi-web-archive";
import { listAllSessions } from "@/lib/session-reader";
import { sessionRoots } from "@/lib/session-records";
import { readSentHistory, type HistoryFile } from "@/lib/sent-history";
import { errorResponse } from "@/lib/http-error";

// Use the shared asynchronous thread catalog. Listing must never resume a chat.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const codex = require("@/server/agents/codex-catalog.cjs") as {
  listThreads(options: { cwd: string; limit: number }): Promise<{ data: { path?: string; cwd: string; updatedAt: number }[] }>;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const claude = require("@/server/agents/claude-session-meta.cjs") as { getAll(): Record<string, { archived?: boolean }> };

async function directory(path: string) {
  try { return await readdir(path, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}

async function claudeFiles(cwd: string): Promise<HistoryFile[]> {
  const root = join(sessionRoots().claude, "projects");
  const name = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  const dirs = name.length <= 200 ? [name] : (await directory(root))
    .filter(d => d.isDirectory() && d.name.startsWith(name.slice(0, 200))).map(d => d.name);
  const archived = claude.getAll();
  const files: HistoryFile[] = [];
  for (const dir of dirs) {
    const entries = (await directory(join(root, dir))).filter(e =>
      e.isFile() && /^[a-f0-9-]{36}\.jsonl$/i.test(e.name) && !archived[e.name.slice(0, -6)]?.archived);
    for (let i = 0; i < entries.length; i += 16) {
      await Promise.all(entries.slice(i, i + 16).map(async entry => {
        const path = join(root, dir, entry.name);
        files.push({ provider: "claude", path, updated: (await stat(path)).mtimeMs, cwd });
      }));
    }
  }
  return files;
}

async function codexFiles(cwd: string): Promise<HistoryFile[]> {
  const root = join(sessionRoots().codex, "sessions");
  try { await stat(root); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const { data } = await codex.listThreads({ cwd, limit: 24 });
  return data.flatMap(row => {
    if (!row.path || row.cwd !== cwd) return [];
    const path = relative(root, row.path);
    if (isAbsolute(path) || path.startsWith("..") || !path.endsWith(".jsonl")) return [];
    return [{ provider: "codex" as const, path: row.path, updated: row.updatedAt * 1000 }];
  });
}

// Coalesce simultaneous requests without retaining message bodies or sharing
// cancellation between devices. The file reader rechecks size/mtime on each read.
const catalogs = new Map<string, { until: number; result: ReturnType<typeof listFiles> }>();
async function listFiles(cwd: string) {
  const results = await Promise.allSettled([
    listAllSessions().then(rows => rows.filter(s => s.cwd === cwd && !s.archived)
      .map(s => ({ provider: "pi" as const, path: s.path, updated: Date.parse(s.modified), id: s.id }))),
    claudeFiles(cwd), codexFiles(cwd),
  ]);
  const files: HistoryFile[] = [];
  let failures = 0;
  for (const result of results) {
    if (result.status === "fulfilled") files.push(...result.value);
    else failures++;
  }
  return { files, failures };
}

export async function sentHistoryResponse(request: Request) {
  const cwd = new URL(request.url).searchParams.get("cwd");
  try {
    if (!cwd || !isExistingFilePathAllowed(cwd, await getAllowedFileRoots())) {
      return Response.json({ error: "Workspace unavailable" }, { status: 403 });
    }
    let entry = catalogs.get(cwd);
    if (!entry || entry.until <= Date.now()) {
      if (catalogs.size >= 32) catalogs.delete(catalogs.keys().next().value!);
      entry = { until: Date.now() + 5000, result: listFiles(cwd) };
      catalogs.set(cwd, entry);
    }
    const { files, failures } = await entry.result;
    const archived = archivedPiSessionIds();
    const result = await readSentHistory(files.filter(file => !file.id || !archived.has(file.id)), request.signal);
    if (failures || result.failed) catalogs.delete(cwd);
    const partial = failures > 0 || result.failed > 0;
    if (partial && !result.messages.length) return Response.json({ error: "History unavailable" }, { status: 503 });
    return Response.json({ messages: result.messages, partial, limited: result.limited }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) { return errorResponse(error); }
}
