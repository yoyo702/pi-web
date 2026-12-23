import { NextResponse } from "next/server";
import { readFileSync, writeFileSync } from "fs";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { loadSkillsWithInstallInfo } from "@/lib/skills-service";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { archiveSkill, skillManagement, toggleSkillContent } from "@/lib/skill-management";
import { badRequest, conflict, HttpError, errorResponse } from "@/lib/http-error";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { isSameOrigin } = require("@/server/auth.cjs") as { isSameOrigin(req: Request): boolean };

export const dynamic = "force-dynamic";

// GET /api/skills?cwd=<path>
// Uses DefaultResourceLoader (same logic as AgentSession startup) so settings.json
// skill paths, package skills, and .agents/skills directories are all included.
export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const cwd = searchParams.get("cwd");
  if (!cwd) return NextResponse.json({ error: "cwd required" }, { status: 400 });

  try {
    const allowedRoots = await getAllowedFileRoots();
    if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }
    const data = await loadSkillsWithInstallInfo(cwd);
    const skills = data.skills.map(skill => {
      try { return { ...skill, ...skillManagement(skill, allowedRoots, getAgentDir()) }; }
      catch { return { ...skill, canToggle: false }; }
    });
    return NextResponse.json({ ...data, skills }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return errorResponse(e);
  }
}

// Resolve the skill again, using the same workspace and SDK list as GET.
// A client-supplied path alone must never authorize edits or directory moves.
async function mutate(req: Request, remove: boolean) {
  try {
    if (!isSameOrigin(req)) throw new HttpError(403, "Cross-origin request rejected");
    const body = await req.json().catch(() => null);
    const { cwd, filePath, disableModelInvocation, version, confirm } = body ?? {};
    if (typeof cwd !== "string" || !cwd || typeof filePath !== "string" || !filePath) throw badRequest("cwd and filePath required");
    if (remove ? confirm !== true || typeof version !== "string" : typeof disableModelInvocation !== "boolean") {
      throw badRequest("Invalid skill action");
    }
    const roots = await getAllowedFileRoots();
    if (!isExistingFilePathAllowed(cwd, roots)) throw new HttpError(403, "Access denied");
    const { skills } = await loadSkillsWithInstallInfo(cwd);
    const skill = skills.find(item => item.filePath === filePath);
    if (!skill) throw conflict("Skill no longer loaded. Refresh the list.");
    const { removal, canToggle } = skillManagement(skill, roots, getAgentDir());
    if (remove) {
      if (!removal) throw new HttpError(403, "Only standalone skills can be deleted here.");
      if (version !== removal.version) throw conflict("Skill changed. Refresh the list before deleting.");
      return NextResponse.json({ success: true, backup: archiveSkill(removal.path) });
    }
    if (!canToggle) throw new HttpError(403, "Skill is read-only");
    const content = readFileSync(filePath, "utf8");
    const updated = toggleSkillContent(content, disableModelInvocation);
    if (content !== updated) writeFileSync(filePath, updated, "utf8");
    return NextResponse.json({ success: true, removal: skillManagement(skill, roots, getAgentDir()).removal });
  } catch (e) {
    return errorResponse(e);
  }
}

export async function PATCH(req: Request) { return mutate(req, false); }
export async function DELETE(req: Request) { return mutate(req, true); }
