import { NextResponse } from "next/server";
import { errorResponse } from "@/lib/http-error";
import { favoriteConversations, favoriteFiles, favoriteProjects, renameFavoriteGroup, setFavoriteGroup, type FavoriteTarget } from "@/lib/pi-web-archive";

function target(value: unknown): FavoriteTarget | null {
  const item = value as Record<string, unknown> | null;
  if (!item || typeof item !== "object") return null;
  if (item.type === "conversation" && typeof item.kind === "string" && typeof item.id === "string" && item.id) return { type: "conversation", kind: item.kind, id: item.id };
  if ((item.type === "project" || item.type === "file") && typeof item.path === "string" && item.path) return { type: item.type, path: item.path };
  return null;
}

const isGroupName = (value: unknown) => value === null || typeof value === "string";

// PATCH /api/favorites/groups
//   body: { target: { type: "conversation", kind, id } | { type: "project" | "file", path }, group: string | null }
//   or { from, to: string | null } to rename a group (null or "" ungroups its items)
// Replies with every favorite list, since a rename touches all of them.
export async function PATCH(req: Request) {
  try {
    const body = await req.json() as Record<string, unknown>;
    if (body.from !== undefined) {
      if (typeof body.from !== "string" || !body.from) return NextResponse.json({ error: "from is required" }, { status: 400 });
      if (!isGroupName(body.to)) return NextResponse.json({ error: "to must be a string or null" }, { status: 400 });
      renameFavoriteGroup(body.from, body.to);
    } else {
      const item = target(body.target);
      if (!item) return NextResponse.json({ error: "target is required" }, { status: 400 });
      if (!isGroupName(body.group)) return NextResponse.json({ error: "group must be a string or null" }, { status: 400 });
      setFavoriteGroup(item, body.group);
    }
    return NextResponse.json({ favorites: favoriteConversations(), projects: favoriteProjects(), files: favoriteFiles() });
  } catch (error) {
    return errorResponse(error);
  }
}
