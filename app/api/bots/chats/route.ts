import { NextResponse } from "next/server";
import { botChats } from "@/lib/bot-chats";
import { errorResponse } from "@/lib/http-error";

export const dynamic = "force-dynamic";

/** GET ?id=&archived=1 → the chats of a Bot on every agent, or those put away, newest first. Starts no session. */
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get("id") ?? "", archived = searchParams.get("archived") === "1";
    const offset = Math.min(100_000, Math.max(0, Number.parseInt(searchParams.get("cursor") ?? "", 10) || 0));
    const end = offset + 100, query = searchParams.get("q")?.slice(0, 200);
    const rows = await botChats(id, archived, {query, limit: end + 1});
    const chats = rows.slice(offset, end);
    const find = searchParams.get("find");
    if (!offset && find && !chats.some(c => c.id === find)) chats.push(...await botChats(id, archived, {find}));
    return NextResponse.json({ chats, nextCursor: rows.length > end ? String(end) : null }, { headers: { "Cache-Control": "no-store" } });
  }
  catch (error) { return errorResponse(error); }
}
