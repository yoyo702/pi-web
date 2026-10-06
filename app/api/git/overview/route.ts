import fs from "fs";
import { NextResponse } from "next/server";
import { getAllowedFileRoots, isExistingFilePathAllowed, isFilePathAllowed, isWindowsAbsolutePath } from "@/lib/file-access";
import { GIT_OVERVIEW_MAX_PROJECTS, getGitOverview, getRailGitOverview, type GitOverviewEntry } from "@/lib/git-overview";
import { errorResponse } from "@/lib/http-error";

// A folder that is gone or outside the allowed roots has no Git state to show, like one that is not a repository.
const unavailable = (cwd: string): GitOverviewEntry => ({ cwd, isGitRepository: false, branch: null, upstream: null, ahead: null, behind: null, changed: 0, untracked: 0, conflicted: 0 });

// POST /api/git/overview  body: { cwds: string[] } (absolute, at most 30)
// → { repositories: GitOverviewEntry[] } in the same order. Read-only: never fetches.
export async function POST(req: Request) {
  try {
    const body = await req.json() as { cwds?: unknown };
    if (!Array.isArray(body.cwds) || body.cwds.length > GIT_OVERVIEW_MAX_PROJECTS || !body.cwds.every((cwd) => typeof cwd === "string" && (cwd.startsWith("/") || isWindowsAbsolutePath(cwd)))) {
      return NextResponse.json({ error: `cwds must be at most ${GIT_OVERVIEW_MAX_PROJECTS} absolute paths` }, { status: 400 });
    }
    const cwds = body.cwds as string[];
    const allowedRoots = await getAllowedFileRoots();
    const readable = cwds.map((cwd) => {
      if (!isFilePathAllowed(cwd, allowedRoots)) return false;
      try {
        if (!fs.statSync(cwd).isDirectory()) return false;
      } catch {
        return false;
      }
      return isExistingFilePathAllowed(cwd, allowedRoots);
    });
    const params = new URL(req.url).searchParams;
    // Accept the earlier rail URL for tabs that have not reloaded yet.
    const read = params.get("coalesce") === "rail" || params.get("cache") === "rail" ? getRailGitOverview : getGitOverview;
    const overview = await read(cwds.filter((_, index) => readable[index]));
    let next = 0;
    return NextResponse.json({ repositories: cwds.map((cwd, index) => readable[index] ? overview[next++] : unavailable(cwd)) });
  } catch (error) {
    return errorResponse(error);
  }
}
