import { lstatSync } from "node:fs";
import { join } from "node:path";
import { NextResponse } from "next/server";
import { gitFailureMessage, GIT_TIMEOUT_MS, runGit } from "@/lib/git-exec";
import { validateGitCwd } from "@/lib/git-request";
import { invalidateProjectCache } from "@/lib/worktree";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { isSameOrigin } = require("@/server/auth.cjs") as { isSameOrigin(req: Request): boolean };

export async function POST(request: Request) {
  if (!isSameOrigin(request)) return NextResponse.json({ error: "Cross-origin request rejected" }, { status: 403 });
  if (!request.headers.get("content-type")?.includes("application/json")) return NextResponse.json({ error: "JSON required" }, { status: 415 });
  const body = await request.json().catch(() => null);
  const cwd = typeof body?.cwd === "string" ? body.cwd.trim() : "";
  const denied = await validateGitCwd(cwd);
  if (denied) return NextResponse.json({ error: denied.error }, { status: denied.status });

  const options = { cwd, timeout: GIT_TIMEOUT_MS };
  const existing = () => NextResponse.json({ error: "This folder is already inside a Git repository or contains .git." }, { status: 409 });
  try {
    // Don't reinitialize an existing repository, follow a .git link or create a nested repo.
    if (lstatSync(join(cwd, ".git"), { throwIfNoEntry: false })) return existing();
    await runGit(["rev-parse", "--git-dir"], options);
    return existing();
  } catch (error) {
    if (!/fatal: not a git repository/i.test(String((error as { stderr?: string }).stderr))) {
      return NextResponse.json({ error: gitFailureMessage(error, ["rev-parse"], GIT_TIMEOUT_MS) }, { status: 400 });
    }
  }
  try {
    await runGit(["init"], options);
    invalidateProjectCache();
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ error: gitFailureMessage(error, ["init"], GIT_TIMEOUT_MS) }, { status: 400 });
  }
}
