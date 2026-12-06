/* eslint-disable @typescript-eslint/no-require-imports */
import { NextResponse } from "next/server";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { badRequest, errorResponse, HttpError } from "@/lib/http-error";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { parseJsonWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";

const { isSameOrigin } = require("@/server/auth.cjs") as { isSameOrigin(request: Request): boolean };
type Loose = Record<string, unknown>;
/** A project resolved once per request by `locateBase`; every store call accepts it in place of a path. */
type Project = { located: true; actual: string; base: string; git: boolean };
const store = require("@/server/development-tasks.cjs") as {
  locateBase(cwd: string): Project;
  list(cwd: Project): Loose;
  update(cwd: Project, id: unknown, version: unknown, patch: unknown): Loose;
  readDocument(cwd: Project, id: unknown, name: unknown): Loose;
  writeDocument(cwd: Project, id: unknown, name: unknown, content: unknown, version: unknown): Loose;
  linkSession(cwd: Project, id: unknown, session: unknown): Loose;
  prepare(cwd: Project, id: unknown): Loose;
  setup(cwd: Project): Loose;
  readConfig(cwd: Project): Loose;
  writeConfig(cwd: Project, roles: unknown, version: unknown): Loose;
  loadDraft(cwd: Project, id: unknown): Loose;
  loadPlan(cwd: Project, id: unknown): Loose;
  setDraftState(cwd: Project, id: unknown, version: unknown, state: unknown): Loose;
  setDraftRoles(cwd: Project, id: unknown, version: unknown, roles: unknown): Loose;
  abandonDraft(cwd: Project, id: unknown, version: unknown): Loose;
  confirmDraft(cwd: Project, id: unknown, version: unknown, input: Loose): Loose;
  setSpecDoor(cwd: Project, id: unknown, version: unknown, specId: unknown, door: unknown, by: string): Loose;
  completeTask(cwd: Project, id: unknown, version: unknown): Loose;
};
export const dynamic = "force-dynamic";

async function cwdOf(value: unknown): Promise<Project> {
  if (typeof value !== "string" || !isAbsolute(value)) throw badRequest("Select a project directory");
  const cwd = await realpath(value);
  if (!isExistingFilePathAllowed(cwd, await getAllowedFileRoots())) throw new HttpError(403, "Open or select this project first");
  if (!(await stat(cwd)).isDirectory()) throw badRequest("Project directory must be a folder");
  // Records live in the main repository, so a worktree needs that repository opened too.
  // Resolved once here (cached for a few seconds) and handed to the store.
  const project = store.locateBase(cwd);
  if (!isExistingFilePathAllowed(project.base, await getAllowedFileRoots())) throw new HttpError(403, `请先打开主仓库 ${project.base}`);
  return project;
}
function failure(error: unknown) {
  if (error instanceof RequestBodyTooLargeError) return errorResponse(new HttpError(413, error.message));
  if (error instanceof SyntaxError) return errorResponse(badRequest("Expected valid JSON"));
  const status = error && typeof error === "object" && "status" in error ? Number(error.status) : 0;
  if ([400, 403, 404, 409].includes(status) && error instanceof Error) return errorResponse(new HttpError(status, error.message));
  if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return errorResponse(new HttpError(404, "Project or task file no longer exists"));
  return errorResponse(error);
}
export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const cwd = await cwdOf(params.get("cwd"));
    const id = params.get("id");
    const document = params.get("document");
    const headers = { "Cache-Control": "no-store" };
    const draftId = params.get("draftId");
    if (draftId) return NextResponse.json({ draft: store.loadDraft(cwd, draftId), ...store.loadPlan(cwd, draftId) }, { headers });
    if (params.get("config")) return NextResponse.json(store.readConfig(cwd), { headers });
    return NextResponse.json(document ? { file: store.readDocument(cwd, id, document) } : store.list(cwd), { headers });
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
    if (input.action === "confirm") return NextResponse.json({ task: store.confirmDraft(cwd, input.draftId, input.version, { doors: input.doors, approvedTestCases: input.approvedTestCases, rulings: input.rulings }) });
    if (input.action === "complete") return NextResponse.json({ task: store.completeTask(cwd, input.id, input.version) });
    if (input.action === "spec-door") return NextResponse.json({ task: store.setSpecDoor(cwd, input.id, input.version, input.specId, input.door, "user") });
    if (input.action === "draft-roles") return NextResponse.json({ draft: store.setDraftRoles(cwd, input.draftId, input.version, input.roles) });
    if (input.action === "draft-state") {
      if (input.state !== "reviewing" && input.state !== "planning") throw badRequest("Only reviewing or planning can be requested here");
      // Only the user's "send back" from awaiting_confirmation; forward moves belong to the agents.
      if ((store.loadDraft(cwd, input.draftId) as { state?: string }).state !== "awaiting_confirmation") throw badRequest("Only a draft awaiting confirmation can be sent back");
      return NextResponse.json({ draft: store.setDraftState(cwd, input.draftId, input.version, input.state) });
    }
    if (input.action === "config") return NextResponse.json({ config: store.writeConfig(cwd, input.roles, input.version) });
    if (input.action === "abandon") { store.abandonDraft(cwd, input.draftId, input.version); return NextResponse.json({ ok: true }); }
    if (input.action === "setup") return NextResponse.json({ workflow: store.setup(cwd) });
    if (input.action === "prepare") return NextResponse.json({ task: store.prepare(cwd, input.id) });
    if (input.action === "link") return NextResponse.json({ task: store.linkSession(cwd, input.id, input.session) });
    if (input.document !== undefined) return NextResponse.json({ file: store.writeDocument(cwd, input.id, input.document, input.content, input.version) });
    return NextResponse.json({ task: store.update(cwd, input.id, input.version, input.patch) });
  } catch (error) { return failure(error); }
}
export function POST() {
  return NextResponse.json({ error: "Creating tasks through POST is no longer supported; confirm a draft instead" }, { status: 405, headers: { Allow: "GET, PATCH" } });
}
export const PATCH = mutate;
