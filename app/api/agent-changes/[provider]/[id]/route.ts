import { NextResponse } from "next/server";
import { codexTurnChanges, readClaudeTurnChanges, type RecordedCodexThread } from "@/lib/agent-changes-reader";
import type { TurnFileChange } from "@/lib/turn-changes";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const terminals = require("../../../../../server/agents/terminal-api.cjs") as { authorizedCwd(cwd: string): string };
// The shared catalog only lists/reads saved threads; it never resumes a chat or starts a turn.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const codex = require("../../../../../server/agents/codex-catalog.cjs") as { readThread(id: string, options: { includeTurns: boolean }): Promise<RecordedCodexThread | null> };

export async function GET(req: Request, { params }: { params: Promise<{ provider: string; id: string }> }) {
  const { provider, id } = await params;
  const query = new URL(req.url).searchParams;
  const entryId = query.get("entryId"), path = query.get("path"), cwd = query.get("cwd");
  const json = (body: object, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
  if (!["codex", "claude"].includes(provider) || !/^[0-9a-f-]{16,80}$/i.test(id) || !entryId || entryId.length > 250 || !path || path.length > 16384 || !cwd || cwd.length > 16384) return json({ error: "Invalid recorded-change reference" }, 400);
  try {
    const canonical = terminals.authorizedCwd(cwd);
    let files: TurnFileChange[] | null;
    if (provider === "codex") {
      const thread = await codex.readThread(id, { includeTurns: true });
      if (!thread) return json({ error: "Session not found" }, 404);
      if (!thread.cwd || terminals.authorizedCwd(thread.cwd) !== canonical) return json({ error: "Session belongs to another workspace" }, 403);
      files = codexTurnChanges(thread, entryId, canonical);
    } else files = readClaudeTurnChanges(id, canonical, entryId);
    const file = files?.find((file) => file.path === path);
    if (!file) return json({ error: "The complete recorded changes for this reply are unavailable" }, 404);
    let bytes = 0;
    const edits = file.edits.filter((edit, index) => { bytes += Buffer.byteLength(edit.patch ?? "") + 256; return index < 50 && bytes <= 512 * 1024; });
    return json({ file: { ...file, edits }, truncated: edits.length !== file.edits.length });
  } catch (cause) {
    const code = (cause as { code?: string })?.code;
    const status = code === "forbidden_cwd" ? 403 : code === "not_found" ? 404 : code === "invalid_cwd" || code === "invalid_session" ? 400 : code === "catalog_unavailable" ? 503 : 500;
    return json({ error: status === 500 ? "Could not read recorded changes" : cause instanceof Error ? cause.message : "Could not read recorded changes" }, status);
  }
}
