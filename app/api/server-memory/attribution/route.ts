import { NextResponse } from "next/server";
import { errorResponse, HttpError } from "@/lib/http-error";

export const dynamic = "force-dynamic";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const attribution = require("@/server/memory-attribution.cjs") as {
  report(): unknown;
  startProfile(seconds?: number): Promise<unknown>;
  stopProfile(): Promise<unknown>;
};
const headers = { "Cache-Control": "no-store" };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const reactAsync = require("@/server/react-async-debugging.cjs") as {
  inspect(options?: { release?: boolean }): Promise<unknown>;
};
export async function GET(req?: Request) {
  if (req && new URL(req.url).searchParams.get("reactAsync") === "1") {
    try { return NextResponse.json({ reactAsync: await reactAsync.inspect() }, { headers }); }
    catch { return NextResponse.json({ error: "React async diagnostics unavailable" }, { status: 503, headers }); }
  }
  return NextResponse.json(attribution.report(), { headers });
}
export async function POST(req: Request) {
  try {
    const origin = req.headers.get("origin");
    const host = req.headers.get("host") || new URL(req.url).host;
    if ((origin && new URL(origin).host !== host) || req.headers.get("sec-fetch-site") === "cross-site") throw new HttpError(403, "Cross-origin memory profiling is not allowed");
    if (!req.headers.get("content-type")?.startsWith("application/json")) throw new HttpError(415, "Expected application/json");
    let body;
    try { body = await req.json(); } catch { throw new HttpError(400, "Invalid JSON"); }
    if (body?.action === "release_react_async_debug") {
      try { return NextResponse.json({ reactAsync: await reactAsync.inspect({ release: true }) }, { headers }); }
      catch (error) {
        throw new HttpError((error as { status?: number }).status === 409 ? 409 : 503, "React async diagnostics unavailable");
      }
    }
    if (body?.action !== "start" && body?.action !== "stop") throw new HttpError(400, "Expected action: start or stop");
    try {
      if (body.action === "start") await attribution.startProfile(body.durationSeconds);
      else await attribution.stopProfile();
    } catch (error) {
      const status = (error as { status?: number }).status;
      throw new HttpError(status === 400 || status === 409 ? status : 500,
        status === 400 || status === 409 ? (error as Error).message : "Memory allocation profiling failed");
    }
    return NextResponse.json(attribution.report(), { headers });
  } catch (error) { return errorResponse(error); }
}
