import { NextResponse } from "next/server";
import { homedir, loadavg, availableParallelism, totalmem, freemem } from "os";
import { NODE_CAPABILITIES } from "@/lib/node-capabilities";

export async function GET(request: Request) {
  const query = new URL(request.url).searchParams;
  if (query.has("health")) {
    // Numeric and file diagnostics only. Never start a chat or enumerate sessions here.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const bus = require("@/server/workspace-status.cjs");
    const { changed } = bus.snapshot("server_code");
    return NextResponse.json({
      ...(query.has("resources") && { resources: {
        load: process.platform === "win32" ? null : loadavg()[0], cores: availableParallelism(),
        total: totalmem(), free: freemem(), rss: process.memoryUsage.rss(),
      } }),
      apiVersion: 2, capabilities: NODE_CAPABILITIES, version: process.env.NEXT_PUBLIC_APP_VERSION, changed,
    }, { headers: { "Cache-Control": "no-store" } });
  }
  const home = homedir();
  if (!query.has("capabilities")) return NextResponse.json({ home });
  return NextResponse.json({ home, apiVersion: 2, capabilities: NODE_CAPABILITIES }, { headers: { "Cache-Control": "no-store" } });
}
