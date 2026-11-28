import { NextResponse } from "next/server";
import { errorResponse } from "@/lib/http-error";
import { archiveProject, archivedProjects, restoreProject } from "@/lib/pi-web-archive";
import { projectCatalogArchiveChanged } from "@/lib/project-catalog";

// GET /api/archive/projects
export async function GET() {
  try {
    return NextResponse.json({ projects: archivedProjects() });
  } catch (error) {
    return errorResponse(error);
  }
}

// PATCH /api/archive/projects  body: { path, cwd, label, archived: true } or { path, archived: false }
export async function PATCH(req: Request) {
  try {
    const { path, cwd, label, archived } = await req.json() as { path?: unknown; cwd?: unknown; label?: unknown; archived?: unknown };
    if (typeof path !== "string" || !path || typeof archived !== "boolean") {
      return NextResponse.json({ error: "path and archived are required" }, { status: 400 });
    }
    if (archived) archiveProject({ path, cwd: cwd as string, label: label as string });
    else restoreProject(path);
    projectCatalogArchiveChanged();
    return NextResponse.json({ projects: archivedProjects() });
  } catch (error) {
    return errorResponse(error);
  }
}
