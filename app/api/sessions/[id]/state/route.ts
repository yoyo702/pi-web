import { NextResponse } from "next/server";
import { readSessionLiveState } from "@/lib/session-live-state";
import { resolveSessionPath } from "@/lib/session-reader";
import { errorResponse } from "@/lib/http-error";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  try {
    if (!await resolveSessionPath(id)) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    return NextResponse.json(await readSessionLiveState(id), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}
