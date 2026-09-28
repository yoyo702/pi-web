import { NextResponse } from "next/server";
import { errorResponse } from "@/lib/http-error";
import { projectRootsOf, sessionRoots } from "@/lib/session-records";
import { readUsage, summarizeUsage } from "@/lib/usage-stats";
import { USAGE_WINDOWS, type UsageWindow } from "@/lib/usage-summary";

// GET /api/usage?hours=24|168|720
// → UsageReport: run time and tokens of Pi, Claude and Codex sessions (cost where Pi recorded it) in the last `hours`.
export async function GET(req: Request) {
  try {
    const hours = Number(new URL(req.url).searchParams.get("hours") ?? 24);
    if (!USAGE_WINDOWS.includes(hours as UsageWindow)) return NextResponse.json({ error: `hours must be one of ${USAGE_WINDOWS.join(", ")}` }, { status: 400 });
    const since = Date.now() - hours * 3_600_000;
    const files = await readUsage(sessionRoots(), since);
    const roots = await projectRootsOf(files.flatMap((file) => file.cwd ?? []));
    return NextResponse.json(summarizeUsage(files, since, (cwd) => roots.get(cwd) ?? cwd));
  } catch (error) {
    return errorResponse(error);
  }
}
