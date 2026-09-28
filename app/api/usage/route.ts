import { NextResponse } from "next/server";
import { homedir } from "os";
import { join } from "path";
import { errorResponse } from "@/lib/http-error";
import { getAgentDir } from "@/lib/session-reader";
import { readUsage, summarizeUsage } from "@/lib/usage-stats";
import { USAGE_WINDOWS, type UsageWindow } from "@/lib/usage-summary";
import { resolveProject } from "@/lib/worktree";

// GET /api/usage?hours=24|168|720
// → UsageReport: run time and tokens of Pi, Claude and Codex sessions (cost where Pi recorded it) in the last `hours`.
export async function GET(req: Request) {
  try {
    const hours = Number(new URL(req.url).searchParams.get("hours") ?? 24);
    if (!USAGE_WINDOWS.includes(hours as UsageWindow)) return NextResponse.json({ error: `hours must be one of ${USAGE_WINDOWS.join(", ")}` }, { status: 400 });
    const since = Date.now() - hours * 3_600_000;
    const files = await readUsage({
      pi: getAgentDir(),
      claude: process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
      codex: process.env.CODEX_HOME || join(homedir(), ".codex"),
    }, since);
    const cwds = [...new Set(files.map((file) => file.cwd).filter((cwd) => cwd !== null))];
    // Worktrees count toward their main checkout; a few `git rev-parse` at a time.
    const roots = new Map<string, string>();
    let next = 0;
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (next < cwds.length) {
        const cwd = cwds[next++];
        roots.set(cwd, (await resolveProject(cwd)).projectRoot);
      }
    }));
    return NextResponse.json(summarizeUsage(files, since, (cwd) => roots.get(cwd) ?? cwd));
  } catch (error) {
    return errorResponse(error);
  }
}
