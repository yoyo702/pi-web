import { NextResponse } from "next/server";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { resolveSessionPath } from "@/lib/session-reader";
import { openSessionForRead } from "@/lib/session-file-cache";
import { readSessionUsage } from "@/lib/session-usage-reader";
import { errorResponse } from "@/lib/http-error";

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
