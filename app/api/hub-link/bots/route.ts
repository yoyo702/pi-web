import { NextResponse } from "next/server";
import { hubBotCall } from "@/lib/bots";
import { badRequest, errorResponse } from "@/lib/http-error";

export const dynamic = "force-dynamic";
const NO_STORE = { headers: { "Cache-Control": "no-store" } };

/**
 * POST {op: "directory", machines} · {op: "answer", id, status, body | error} · {op, from: {id, name}, input}: a call
 * of a Bot on another machine, passed on by the Hub. Needs a hub session, also without a password.
 */
export async function POST(request: Request) {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const auth = require("@/server/auth.cjs") as { getHubFromRequest(request: Request): { grantId: string } | null };
  const hub = auth.getHubFromRequest(request);
  if (!hub) return NextResponse.json({ error: "A hub session is required", code: "hub_session_required" }, { status: 401, ...NO_STORE });
  try {
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") throw badRequest("Invalid JSON request");
    return NextResponse.json(await hubBotCall(hub.grantId, body.op, body), NO_STORE);
  } catch (error) { return errorResponse(error); }
}
