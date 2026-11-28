import { NextResponse } from "next/server";
import { changeProjectGroups, projectGroups } from "@/lib/pi-web-archive";
import { badRequest, errorResponse, HttpError } from "@/lib/http-error";

export const dynamic = "force-dynamic";
export async function GET() {
  try { return NextResponse.json({ groups: projectGroups() }, { headers: { "Cache-Control": "no-store" } }); }
  catch (error) { return errorResponse(error); }
}
export async function PATCH(request: Request) {
  try {
    const origin = request.headers.get("origin");
    const host = request.headers.get("host") || new URL(request.url).host;
    if ((origin && new URL(origin).host !== host) || request.headers.get("sec-fetch-site") === "cross-site") throw new HttpError(403, "Cross-origin project group changes are not allowed");
    if (!request.headers.get("content-type")?.startsWith("application/json")) throw new HttpError(415, "Expected application/json");
    changeProjectGroups(await request.json().catch(() => { throw badRequest("Invalid JSON request"); }));
    return NextResponse.json({ groups: projectGroups() }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return errorResponse(error); }
}
