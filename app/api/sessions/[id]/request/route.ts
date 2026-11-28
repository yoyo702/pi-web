import { NextResponse } from "next/server";
import { getAgentDir, resolveSessionPath } from "@/lib/session-reader";
import { readRequestDiagnostic } from "@/lib/request-diagnostics";
import { errorResponse } from "@/lib/http-error";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const query = new URL(req.url).searchParams;
  const timestamp = Number(query.get("timestamp"));
  const provider = query.get("provider") || "";
  const model = query.get("model") || "";
  const headers = { "Cache-Control": "no-store" };
  if (!query.has("timestamp") || !Number.isSafeInteger(timestamp) || timestamp < 0 || !provider || !model || provider.length > 256 || model.length > 256) {
    return NextResponse.json({ error: "Valid timestamp, provider and model are required" }, { status: 400, headers });
  }
  try {
    if (!await resolveSessionPath(id)) return NextResponse.json({ error: "Session not found" }, { status: 404, headers });
    const diagnostic = readRequestDiagnostic(getAgentDir(), id, { timestamp, provider, model });
    return NextResponse.json({ diagnostic }, { headers });
  } catch (error) { return errorResponse(error); }
}
