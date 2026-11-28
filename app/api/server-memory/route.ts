import { NextResponse } from "next/server";
import { errorResponse, HttpError } from "@/lib/http-error";
import type { ServerMemoryStatus } from "@/lib/server-memory";

export const dynamic = "force-dynamic";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const pressure = require("@/server/memory-pressure.cjs") as {
  currentStatus?(): ServerMemoryStatus;
  memorySnapshot(): Omit<ServerMemoryStatus, "sampledAt" | "acceptingNewWork">;
  reclaimNow?(): Promise<ServerMemoryStatus>;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const diagnostics = require("@/server/memory-diagnostics.cjs") as { start(): void; currentReport(): unknown };
// One numeric recorder per process, including during HMR of an older server.
diagnostics.start();
function status(): ServerMemoryStatus {
  if (pressure.currentStatus) return pressure.currentStatus();
  const memory = pressure.memorySnapshot();
  return { ...memory, sampledAt: Date.now(), acceptingNewWork: memory.heapUsedMB < memory.heapLimitMB * 0.90, restartRequired: true };
}

/** Always available under pressure; does not create or load an agent session. */
export async function GET(req?: Request) {
  try {
    // Opt-in counters only: no heap snapshot, object contents, paths or GC.
    // Read here so a dev route reload can diagnose an older live CJS monitor.
    const includeDiagnostics = req && new URL(req.url).searchParams.get("diagnostics") === "1";
    return NextResponse.json({ memory: status(), ...(includeDiagnostics ? { diagnostics: diagnostics.currentReport() } : {}) }, { headers: { "Cache-Control": "no-store" } });
  }
  catch (error) { return errorResponse(error); }
}

export async function POST(req: Request) {
  try {
    const origin = req.headers.get("origin");
    const host = req.headers.get("host") || new URL(req.url).host;
    if ((origin && new URL(origin).host !== host) || req.headers.get("sec-fetch-site") === "cross-site") throw new HttpError(403, "Cross-origin memory cleanup is not allowed");
    if (!req.headers.get("content-type")?.startsWith("application/json")) throw new HttpError(415, "Expected application/json");
    if (!pressure.reclaimNow) return NextResponse.json({ error: "Restart the pi-web server to load the updated memory cleanup.", memory: status() }, { status: 409 });
    return NextResponse.json({ memory: await pressure.reclaimNow() }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return errorResponse(error); }
}
