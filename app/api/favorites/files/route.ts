import { NextResponse } from "next/server";
import { errorResponse } from "@/lib/http-error";
import { addFavoriteFile, favoriteFiles, removeFavoriteFile, renameFavoriteFiles } from "@/lib/pi-web-archive";

// GET /api/favorites/files
export async function GET() {
  try {
    return NextResponse.json({ files: favoriteFiles() });
  } catch (error) {
    return errorResponse(error);
  }
}

// PATCH /api/favorites/files
//   body: { path, projectRoot, favorite: true }, { path, favorite: false } (also a deleted folder's files)
//   or { from, to } after a file or folder was renamed
export async function PATCH(req: Request) {
  try {
    const { path, projectRoot, favorite, from, to } = await req.json() as { path?: unknown; projectRoot?: unknown; favorite?: unknown; from?: unknown; to?: unknown };
    if (from !== undefined || to !== undefined) {
      if (typeof from !== "string" || !from || typeof to !== "string" || !to) return NextResponse.json({ error: "from and to are required" }, { status: 400 });
      renameFavoriteFiles(from, to);
    } else if (typeof path !== "string" || !path || typeof favorite !== "boolean") {
      return NextResponse.json({ error: "path and favorite are required" }, { status: 400 });
    } else if (favorite) {
      addFavoriteFile({ path, projectRoot: projectRoot as string });
    } else {
      removeFavoriteFile(path);
    }
    return NextResponse.json({ files: favoriteFiles() });
  } catch (error) {
    return errorResponse(error);
  }
}
