/* eslint-disable @typescript-eslint/no-require-imports */
import { NextResponse } from "next/server";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { badRequest, errorResponse, HttpError } from "@/lib/http-error";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { parseJsonWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import type { DevelopmentTaskFile, DevelopmentTaskList, DevelopmentTaskRecord } from "@/lib/development-tasks";

const { isSameOrigin } = require("@/server/auth.cjs") as { isSameOrigin(request: Request): boolean };
const store = require("@/server/development-tasks.cjs") as {
  list(cwd: string): DevelopmentTaskList;
  create(cwd: string, input: Record<string, unknown>): DevelopmentTaskRecord;
  update(cwd: string, id: unknown, version: unknown, patch: unknown): DevelopmentTaskRecord;
  readDocument(cwd: string, id: unknown, name: unknown): DevelopmentTaskFile;
  writeDocument(cwd: string, id: unknown, name: unknown, content: unknown, version: unknown): DevelopmentTaskFile;
  linkSession(cwd: string, id: unknown, session: unknown): DevelopmentTaskRecord;
  prepare(cwd: string, id: unknown): DevelopmentTaskRecord;
  setup(cwd: string): { directory: string; skillPath: string };
};
export const dynamic = "force-dynamic";

async function cwdOf(value: unknown): Promise<string> {
  if (typeof value !== "string" || !isAbsolute(value)) throw badRequest("Select a project directory");
  const cwd = await realpath(value);
  if (!isExistingFilePathAllowed(cwd, await getAllowedFileRoots())) throw new HttpError(403, "Open or select this project first");
  if (!(await stat(cwd)).isDirectory()) throw badRequest("Project directory must be a folder");
  return cwd;
}
function failure(error: unknown) {
  if (error instanceof RequestBodyTooLargeError) return errorResponse(new HttpError(413, error.message));
  if (error instanceof SyntaxError) return errorResponse(badRequest("Expected valid JSON"));
  const status = error && typeof error === "object" && "status" in error ? Number(error.status) : 0;
  if ([400, 404, 409].includes(status) && error instanceof Error) return errorResponse(new HttpError(status, error.message));
  if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return errorResponse(new HttpError(404, "Project or task file no longer exists"));
  return errorResponse(error);
}
export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const cwd = await cwdOf(params.get("cwd"));
    const id = params.get("id");
    const document = params.get("document");
    return NextResponse.json(document ? { file: store.readDocument(cwd, id, document) } : store.list(cwd), { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return failure(error); }
}
async function mutate(request: Request) {
  try {
    if (!isSameOrigin(request)) throw new HttpError(403, "Cross-origin mutation rejected");
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) throw new HttpError(415, "Expected application/json");
    const body = await parseJsonWithinLimit(request, 256 * 1024);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("Expected task settings");
    const input = body as Record<string, unknown>;
    const cwd = await cwdOf(input.cwd);
    if (request.method === "POST") return NextResponse.json({ task: store.create(cwd, input) }, { status: 201 });
    if (input.action === "setup") return NextResponse.json({ workflow: store.setup(cwd) });
    if (input.action === "prepare") return NextResponse.json({ task: store.prepare(cwd, input.id) });
    if (input.action === "link") return NextResponse.json({ task: store.linkSession(cwd, input.id, input.session) });
    if (input.document !== undefined) return NextResponse.json({ file: store.writeDocument(cwd, input.id, input.document, input.content, input.version) });
    return NextResponse.json({ task: store.update(cwd, input.id, input.version, input.patch) });
  } catch (error) { return failure(error); }
}
export const POST = mutate;
export const PATCH = mutate;
