import { parseJsonWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import { isBase64ImageWithinLimits, getBase64DecodedByteLength } from "@/lib/image-attachments";
import { NextResponse } from "next/server";
import { validateGitCwd } from "@/lib/git-request";
import { completeWithDefaultModel } from "@/lib/pi-default-model";
import { errorMessage, errorResponse } from "@/lib/http-error";
import { parseSideTurns } from "@/lib/btw-context";

// Only the temporary dialog supplies context. No session is opened.
export async function POST(request: Request) {
  const json = (body: object, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return json({ error: "JSON required" }, 415);
  try {
    const body = await parseJsonWithinLimit(request, 18 * 1024 * 1024).catch(error => {
      if (error instanceof RequestBodyTooLargeError) throw error;
      return null;
    }) as Record<string, unknown> | null;
    const question = typeof body?.question === "string" ? body.question.trim() : "";
    if (!body || !question || question.length > 16000 || typeof body?.cwd !== "string") return json({ error: "Enter a question of up to 16,000 characters." }, 400);
    const model = body.model as { provider: string; id: string } | undefined;
    if (model !== undefined && (!model || [model.provider, model.id].some(v => typeof v !== "string" || !v.trim() || v.length > 512))) {
      return json({ error: "Invalid model selection." }, 400);
    }
    const images = body.images === undefined ? [] : body.images;
    if (!Array.isArray(images) || images.length > 3 || images.some(item => !isBase64ImageWithinLimits(item)
      || !/^image\/(png|jpeg|webp|gif)$/.test(item.mimeType) || getBase64DecodedByteLength(item.data)! > 4194304)) {
      return json({ error: "Use up to three PNG, JPEG, WebP or GIF images of 4 MB each." }, 400);
    }
    const history = parseSideTurns(body.history);
    if (!history) return json({ error: "Invalid side chat history." }, 400);
    const cwd = body.cwd.trim();
    const invalid = await validateGitCwd(cwd);
    if (invalid) return json({ error: invalid.error }, invalid.status);
    const input = { prompt: question, model, images, history, maxTokens: 4096, purpose: "asking a side question", signal: request.signal };
    if (!request.headers.get("accept")?.includes("application/x-ndjson")) {
      return json(await completeWithDefaultModel(cwd, input));
    }

    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, request.signal]);
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const emit = (event: object) => {
          if (!signal.aborted) controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
        };
        try {
          const { text } = await completeWithDefaultModel(cwd, {
            ...input, signal, onText: delta => emit({ delta }),
          });
          // The final text is authoritative even if a provider omitted deltas.
          emit({ text });
        } catch (error) {
          emit({ error: errorMessage(error) });
        } finally {
          if (!abort.signal.aborted) controller.close();
        }
      },
      cancel() { abort.abort(); },
    });
    return new Response(stream, { headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store, no-transform",
      "X-Accel-Buffering": "no", Vary: "Accept",
    } });
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) return json({ error: "Question and attachments too large." }, 413);
    return errorResponse(error);
  }
}
