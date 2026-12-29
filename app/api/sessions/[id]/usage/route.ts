import { NextResponse } from "next/server";
import { ModelRuntime, getAgentDir } from "@earendil-works/pi-coding-agent";
import { resolveSessionPath } from "@/lib/session-reader";
import { openSessionForRead } from "@/lib/session-file-cache";
import { readSessionUsage } from "@/lib/session-usage-reader";
import { errorResponse } from "@/lib/http-error";
import { getRpcSession } from "@/lib/rpc-manager";
import { readRecoveryStatus } from "@/lib/context-recovery-status-store";
import { readLiveContextUsage } from "@/lib/context-recovery";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const requestedLeaf = new URL(req.url).searchParams.get("leafId");
  if (requestedLeaf !== null && (!requestedLeaf || requestedLeaf.length > 200)) return NextResponse.json({ error: "Invalid leafId" }, { status: 400 });
  try {
    const path = await resolveSessionPath(id);
    if (!path) return NextResponse.json({ error: "Session not found" }, { status: 404 });
    const manager = openSessionForRead(path);
    const entries = manager.getEntries();
    const leafId = requestedLeaf ?? manager.getLeafId();
    const details = readSessionUsage(entries, leafId);
    if (!details) return NextResponse.json({ error: "This branch is unavailable or incomplete" }, { status: 404 });
    const runtime = getRpcSession(id);
    // An explicitly selected historical branch must never borrow the live branch's reading/window.
    if (runtime?.isAlive() && runtime.inner.sessionManager.getLeafId() === leafId) {
      const usage = runtime.usage ? await runtime.usage(leafId) : readLiveContextUsage(runtime.inner);
      if (usage && usage.tokens !== null && usage.model && details.context.model && usage.model.provider === details.context.model.provider && usage.model.modelId === details.context.model.modelId) {
        Object.assign(details.context, { tokens: usage.tokens, source: usage.source, contextWindow: usage.contextWindow, windowSource: "runtime", live: true,
          estimateReason: usage.estimateReason, compactAtTokens: usage.compactAtTokens, autoCompactionEnabled: usage.autoCompactionEnabled });
      }
    }
    if (details.compaction) {
      const saved = readRecoveryStatus(getAgentDir(), id);
      const checkpoint = manager.getBranch(leafId ?? undefined).findLast((entry) => entry.type === "compaction");
      const timestamp = checkpoint ? Date.parse(checkpoint.timestamp) : NaN;
      // Bind diagnostics to this branch's checkpoint, never today's model or another branch.
      if (saved?.status === "completed" && saved.trigger && timestamp >= saved.startedAt && timestamp <= saved.updatedAt) details.compaction.trigger = saved.trigger;
    }
    if (details.context.contextWindow === null) {
      const model = details.context.model;
      if (model) {
        // Local model metadata only: no runtime, extensions, auth refresh or catalog network.
        try {
          const models = await ModelRuntime.create({ allowModelNetwork: false, refreshOnCreate: false });
          const window = models.getModel(model.provider, model.modelId)?.contextWindow;
          if (window && Number.isFinite(window) && window > 0) {
            details.context.contextWindow = window;
            details.context.windowSource = "configured";
          }
        } catch { /* Invalid local model settings leave capacity unknown; saved usage still works. */ }
      }
    }
    return NextResponse.json(details, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return errorResponse(error); }
}
