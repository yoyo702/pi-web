import { badRequest, conflict, errorResponse, HttpError } from "@/lib/http-error";
import { readWorkReview } from "@/lib/bot-work";
import { attachEvidence, evidenceFile, evidenceList, evidenceWork, maxProof } from "@/lib/bot-evidence";

const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
export async function GET(req: Request) {
  try {
    const p = new URL(req.url).searchParams,
      work = evidenceWork(p.get("id") ?? "", p.get("work") ?? "");
    const file = p.get("file");
    if (!file) return Response.json(evidenceList(work), { headers });
    const { entry, bytes } = evidenceFile(work, file);
    return new Response(new Uint8Array(bytes), {
      headers: {
        ...headers,
        "Content-Type": entry.mime,
        "Content-Disposition": "attachment",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      },
    });
  } catch (e) {
    return errorResponse(e);
  }
}
export async function POST(req: Request) {
  try {
    const url = new URL(req.url),
      p = url.searchParams,
      origin = req.headers.get("origin");
    if (
      (origin && new URL(origin).host !== (req.headers.get("host") || url.host)) ||
      req.headers.get("sec-fetch-site") === "cross-site" ||
      req.headers.get("x-bot-evidence") !== "1"
    )
      throw new HttpError(403, "Invalid evidence request");
    const work = evidenceWork(p.get("id") ?? "", p.get("work") ?? "");
    const reader = req.body?.getReader(),
      parts: Buffer[] = [];
    if (!reader) throw badRequest("Missing attachment");
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxProof) {
        await reader.cancel();
        throw new HttpError(413, "Attachment too large");
      }
      parts.push(Buffer.from(value));
    }
    const review = await readWorkReview(work);
    if (!("version" in review) || review.version !== p.get("version")) throw conflict("Review changed");
    return Response.json(attachEvidence(work, review.version, p.get("name") ?? "", Buffer.concat(parts)), { headers });
  } catch (e) {
    return errorResponse(e);
  }
}
