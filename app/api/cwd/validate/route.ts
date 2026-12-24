import { NextResponse } from "next/server";
import { statSync, type Stats } from "fs";
import { homedir } from "os";
import { isAbsolute, resolve } from "path";
import { allowFileRoot } from "@/lib/file-access";
import { GIT_OVERVIEW_MAX_PROJECTS } from "@/lib/git-overview-summary";
import { errorResponse } from "@/lib/http-error";

function normalizeCwd(cwd: string): string {
  if (cwd === "~") return homedir();
  if (cwd.startsWith("~/")) return resolve(homedir(), cwd.slice(2));
  return isAbsolute(cwd) ? cwd : resolve(cwd);
}

function grant(cwd: string) {
  const normalizedCwd = normalizeCwd(cwd);
  let stat: Stats;
  try {
    stat = statSync(normalizedCwd);
  } catch {
    return { error: `Directory does not exist: ${cwd}` };
  }
  if (!stat.isDirectory()) return { error: `Path is not a directory: ${cwd}` };
  allowFileRoot(normalizedCwd);
  return { success: true, cwd: normalizedCwd };
}

// A batch is only for the rail's background checks. Interactive activation
// always revalidates its own path against the current server.
export async function POST(req: Request) {
  try {
    const body = await req.json() as { cwd?: unknown; cwds?: unknown };
    if (body.cwds !== undefined) {
      const paths = body.cwds;
      if (!Array.isArray(paths) || !paths.length || paths.length > GIT_OVERVIEW_MAX_PROJECTS) {
        return NextResponse.json({ error: "Invalid workspace batch" }, { status: 400 });
      }
      // One malformed saved entry must not cost the other projects their badges.
      const valid = paths.filter((path): path is string => typeof path === "string" && isAbsolute(path));
      const granted = [...new Set(valid)].filter(path => {
        try { return grant(path).success; } catch { return false; }
      });
      return NextResponse.json({ granted });
    }
    const cwd = typeof body.cwd === "string" ? body.cwd.trim() : "";
    if (!cwd) return NextResponse.json({ error: "Path is required" }, { status: 400 });
    const result = grant(cwd);
    return NextResponse.json(result, { status: result.success ? 200 : 400 });
  } catch (error) {
    return errorResponse(error);
  }
}
