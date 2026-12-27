/* eslint-disable @typescript-eslint/no-require-imports */
import { NextResponse } from "next/server";
import { startBots } from "@/lib/bots";
import { startDevTaskWakes } from "@/lib/dev-tasks-wake";

const { safeEqual } = require("@/server/auth.cjs") as { safeEqual(actual: unknown, expected: unknown): boolean };
export const dynamic = "force-dynamic";

/**
 * Internal only: server/pi-web-server.js POSTs here over loopback after listen when dev-task wakes
 * or Bots' work and reports are pending (server/dev-tasks-wakes-kick.cjs), so wakes persisted before a restart are delivered
 * without waiting for a browser. The server admits this path only with its internal header and the
 * route checks it again; browsers get 403.
 */
export async function POST(request: Request) {
  if (!safeEqual(request.headers.get("x-pi-web-internal") ?? undefined, globalThis.__piWebInternalTerminalToken)) {
    return NextResponse.json({ error: "internal endpoint" }, { status: 403, headers: { "Cache-Control": "no-store" } });
  }
  startDevTaskWakes();
  startBots();
  return NextResponse.json({ started: true }, { headers: { "Cache-Control": "no-store" } });
}

declare global { var __piWebInternalTerminalToken: string | undefined }
