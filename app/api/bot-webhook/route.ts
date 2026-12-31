import { receive } from "@/lib/bot-webhook";
import { badRequest, errorResponse } from "@/lib/http-error";

export async function POST(request: Request) {
  try {
    const key = request.headers.get("authorization")?.match(/^Bearer ([\w-]{43})$/)?.[1] ?? "";
    if (!key || !request.headers.get("content-type")?.startsWith("application/json")) throw badRequest("Expected bearer token and JSON");
    const reader = request.body?.getReader(), decoder = new TextDecoder();
    if (!reader) throw badRequest("Missing message");
    let raw = "", bytes = 0;
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      if ((bytes += value.length) > 48000) { await reader.cancel(); throw badRequest("Message too large"); }
      raw += decoder.decode(value, { stream: true });
    }
    const body = JSON.parse(raw + decoder.decode());
    if (typeof body?.bot !== "string" || typeof body.id !== "string") throw badRequest("Expected bot and id");
    return Response.json(receive(body.bot, key, body.id, body.text, body.source, body.attachment), { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return errorResponse(error instanceof SyntaxError ? badRequest("Invalid JSON") : error); }
}
