import { NextResponse } from "next/server";
import { stat, realpath } from "fs/promises";
import { isAbsolute, resolve } from "path";
import { badRequest, errorResponse } from "@/lib/http-error";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { readInstructions, saveInstructions } from "@/lib/instruction-files";
import { INSTRUCTION_ENGINES, type InstructionEngine, type InstructionsSnapshot } from "@/lib/instruction-types";
import { sessionRoots } from "@/lib/session-records";
import { getRpcSession } from "@/lib/rpc-manager";

export const dynamic = "force-dynamic";

function engineOf(value: unknown): InstructionEngine {
  if (!INSTRUCTION_ENGINES.includes(value as InstructionEngine)) throw badRequest("Choose Pi, Claude or Codex");
  return value as InstructionEngine;
}

async function cwdOf(value: unknown): Promise<string | null> {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || !isAbsolute(value)) throw badRequest("Project directory must be an absolute path");
  const cwd = resolve(value);
  if (!isExistingFilePathAllowed(cwd, await getAllowedFileRoots())) throw badRequest("Open or select this project before editing its instructions");
  if (!(await stat(cwd)).isDirectory()) throw badRequest("Project directory must be a folder");
  return cwd;
}

async function withRuntime(snapshot: InstructionsSnapshot, sessionId: unknown): Promise<InstructionsSnapshot> {
  if (snapshot.engine !== "pi") return { ...snapshot, runtime: { state: "restart-required", sources: [] } };
  const session = typeof sessionId === "string" ? getRpcSession(sessionId) : undefined;
  if (!session?.isAlive()) return { ...snapshot, runtime: { state: "not-loaded", sources: [] } };
  if (snapshot.cwd) {
    let sameProject = false;
    try { sameProject = await realpath(snapshot.cwd) === await realpath(session.inner.sessionManager.getCwd()); }
    catch { /* The runtime may refer to a removed/disconnected project. */ }
    if (!sameProject) return { ...snapshot, runtime: { state: "other-project", sources: [] } };
  }
  if (!session.isAlive()) return { ...snapshot, runtime: { state: "not-loaded", sources: [] } };
  const sources = session.inner.resourceLoader?.getAgentsFiles?.().agentsFiles.map((file) => file.path) ?? [];
  const state = session.forcesEmptySystemPrompt ? "tools-disabled" : session.resourcesChanged === false ? "loaded" : "pending";
  return { ...snapshot, runtime: { state, sources } };
}

export async function GET(req: Request) {
  try {
    const params = new URL(req.url).searchParams;
    const engine = engineOf(params.get("engine") ?? "pi");
    const cwd = await cwdOf(params.get("cwd"));
    return NextResponse.json(await withRuntime(readInstructions(engine, cwd, sessionRoots()), params.get("sessionId")), { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return errorResponse(error); }
}

export async function PUT(req: Request) {
  try {
    const body = await req.json();
    if (!body || typeof body !== "object") throw badRequest("Expected instruction settings");
    const engine = engineOf(body.engine);
    if (body.scope !== "global" && body.scope !== "project") throw badRequest("Choose global or project scope");
    if (typeof body.content !== "string" || typeof body.version !== "string") throw badRequest("Content and the loaded file version are required");
    const cwd = await cwdOf(body.cwd);
    const result = saveInstructions(engine, body.scope, cwd, sessionRoots(), body.content, body.version);
    return NextResponse.json({ ...result, snapshot: await withRuntime(result.snapshot, body.sessionId) });
  } catch (error) { return errorResponse(error); }
}
