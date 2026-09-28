import { NextResponse } from "next/server";
import { errorResponse } from "@/lib/http-error";
import { addFavoriteProject, favoriteProjects, removeFavoriteProject } from "@/lib/pi-web-archive";

// GET /api/favorites/projects
export async function GET() {
  try {
    return NextResponse.json({ projects: favoriteProjects() });
  } catch (error) {
    return errorResponse(error);
  }
}

// PATCH /api/favorites/projects  body: { path, cwd, label, favorite: true } or { path, favorite: false }
export async function PATCH(req: Request) {
  try {
    const { path, cwd, label, favorite } = await req.json() as { path?: unknown; cwd?: unknown; label?: unknown; favorite?: unknown };
    if (typeof path !== "string" || !path || typeof favorite !== "boolean") {
      return NextResponse.json({ error: "path and favorite are required" }, { status: 400 });
    }
    if (favorite) addFavoriteProject({ path, cwd: cwd as string, label: label as string });
    else removeFavoriteProject(path);
    return NextResponse.json({ projects: favoriteProjects() });
  } catch (error) {
    return errorResponse(error);
  }
}
