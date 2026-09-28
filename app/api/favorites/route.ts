import { NextResponse } from "next/server";
import { errorResponse } from "@/lib/http-error";
import { addFavoriteConversation, favoriteConversations, removeFavoriteConversation, type FavoriteKind } from "@/lib/pi-web-archive";

// GET /api/favorites
export async function GET() {
  try {
    return NextResponse.json({ favorites: favoriteConversations() });
  } catch (error) {
    return errorResponse(error);
  }
}

// PATCH /api/favorites  body: { kind, id, title, cwd, projectRoot?, favorite: true } or { kind, id, favorite: false }
export async function PATCH(req: Request) {
  try {
    const { kind, id, title, cwd, projectRoot, favorite } = await req.json() as Record<string, unknown>;
    if (typeof kind !== "string" || typeof id !== "string" || !id || typeof favorite !== "boolean") {
      return NextResponse.json({ error: "kind, id and favorite are required" }, { status: 400 });
    }
    if (favorite) addFavoriteConversation({ kind: kind as FavoriteKind, id, title: title as string, cwd: cwd as string, ...(typeof projectRoot === "string" && projectRoot ? { projectRoot } : {}) });
    else removeFavoriteConversation(kind, id);
    return NextResponse.json({ favorites: favoriteConversations() });
  } catch (error) {
    return errorResponse(error);
  }
}
