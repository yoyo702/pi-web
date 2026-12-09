import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, writeFile, rm, utimes } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createJiti } from "jiti";
import { createWriteToolDefinition, generateUnifiedPatch } from "@earendil-works/pi-coding-agent";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { createTrackedWrite, installTrackedWrite, installWriteScope } = await jiti.import("./tracked-write.ts");

test("the next RPC prompt tracks writes after an external session reload replaced tool definitions", { timeout: 10000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-reloaded-write-"));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(cwd, "agent");
  const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
  let wrapper;
  t.after(async () => { await wrapper?.destroy(); if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldAgentDir; await rm(cwd, { recursive: true, force: true }); });
  const sessionFile = join(cwd, "session.jsonl"), file = join(cwd, "file.ts");
  await writeFile(sessionFile, "initial session\n");
  await writeFile(file, "before\n");
  let definition = createWriteToolDefinition(cwd), reloads = 0, resolvePrompt, rejectPrompt;
  const completed = new Promise((resolve, reject) => { resolvePrompt = resolve; rejectPrompt = reject; });
  const inner = {
    sessionId: "reloaded-write", sessionFile, sessionManager: { getCwd: () => cwd },
    extensionRunner: { setUIContext() {} }, subscribe: () => () => {}, dispose() {},
    getAllTools: () => [{ name: "write", sourceInfo: { source: "builtin" } }], getToolDefinition: () => definition,
    async reload() { reloads++; definition = createWriteToolDefinition(cwd); },
    async prompt() { try { resolvePrompt(await definition.execute("call", { path: "file.ts", content: "after\n" }, undefined, undefined, { cwd })); } catch (cause) { rejectPrompt(cause); throw cause; } },
  };
  wrapper = new AgentSessionWrapper(inner); wrapper.start();
  await writeFile(sessionFile, "changed externally\n");
  const future = new Date(Date.now() + 2000); await utimes(sessionFile, future, future);
  await wrapper.send({ type: "prompt", message: "/write" });
  const result = await completed;
  assert.equal(reloads, 1);
  assert.equal(await readFile(file, "utf8"), "after\n");
  assert.equal(result.details?.piWebChange?.patch, generateUnifiedPatch(file, "before\n", "after\n"));
});

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-tracked-write-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const execute = (name, content, signal) => createTrackedWrite(cwd).execute(name, { path: "file.ts", content }, signal, undefined, { cwd });
  return { cwd, file: join(cwd, "file.ts"), execute };
}

test("uses the SDK write and captures existing dirty content without attributing preexisting changes", async (t) => {
  const { file, execute } = await fixture(t);
  await writeFile(file, "user's existing line\nold\n");
  const result = await execute("call", "user's existing line\nnew\n");
  assert.equal(await readFile(file, "utf8"), "user's existing line\nnew\n");
  assert.equal(result.details.piWebChange.kind, "modified");
  assert.equal(result.details.piWebChange.patch, generateUnifiedPatch(file, "user's existing line\nold\n", "user's existing line\nnew\n"));
});

test("same-file concurrent writes capture their own serialized preimages", async (t) => {
  const { file, execute } = await fixture(t);
  await writeFile(file, "start\n");
  const results = await Promise.all([execute("one", "first\n"), execute("two", "second\n")]);
  assert.equal(results[0].details.piWebChange.patch, generateUnifiedPatch(file, "start\n", "first\n"));
  assert.equal(results[1].details.piWebChange.patch, generateUnifiedPatch(file, "first\n", "second\n"));
});

test("records creation and no-op writes, bounds large/binary captures, and preserves aborts", async (t) => {
  const { file, execute } = await fixture(t);
  assert.equal((await execute("create", "new\n")).details.piWebChange.kind, "added");
  assert.equal((await execute("same", "new\n")).details.piWebChange.unchanged, true);
  await writeFile(file, "x".repeat(300 * 1024));
  assert.equal((await execute("large", "small\n")).details.piWebChange.unavailable, "large-file");
  await writeFile(file, Buffer.from([0, 1, 2]));
  assert.equal((await execute("binary", "text\n")).details.piWebChange.unavailable, "binary-file");
  await assert.rejects(execute("abort", "not written", AbortSignal.abort()), /aborted/i);
  assert.equal(await readFile(file, "utf8"), "text\n");
});

test("installation decorates the definition once and leaves extension tools untouched", () => {
  const definition = createWriteToolDefinition("/tmp");
  const original = definition.execute;
  let source = "extension";
  const session = { getAllTools: () => [{ name: "write", sourceInfo: { source } }], getToolDefinition: () => definition };
  installTrackedWrite(session, "/tmp");
  assert.equal(definition.execute, original);
  source = "builtin";
  installTrackedWrite(session, "/tmp");
  assert.notEqual(definition.execute, original);
  const installed = definition.execute;
  installTrackedWrite(session, "/tmp");
  assert.equal(definition.execute, installed);
});

// A parent that replaced edit with an extension's own tool still gives its children `edit` by name (the role-based tool
// policy); a child with a write scope must hold that replacement to the scope, whoever implemented it.
test("an extension's replacement for edit is held to the write scope: paths inside run, outside are refused", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-scope-ext-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls = [];
  const definition = { name: "edit", parameters: { type: "object", properties: { path: { type: "string" }, edits: { type: "array" } } }, async execute(_id, input) { calls.push(input.path); return { content: [{ type: "text", text: "edited" }] }; } };
  const session = { sessionManager: { getCwd: () => root }, getAllTools: () => [{ name: "edit", sourceInfo: { source: "extension" }, parameters: definition.parameters }], getToolDefinition: () => definition };
  const report = installWriteScope(session, root);
  assert.deepEqual(report.wrapped, ["edit"]);
  assert.deepEqual(report.refused, []);
  await definition.execute("1", { path: "inside.ts", edits: [] }, undefined, undefined, { cwd: root });
  await assert.rejects(definition.execute("2", { path: "/etc/hosts", edits: [] }, undefined, undefined, { cwd: root }));
  await assert.rejects(definition.execute("3", { path: "../escape.ts", edits: [] }, undefined, undefined, { cwd: root }));
  assert.deepEqual(calls, ["inside.ts"], "only the in-scope call reached the extension's implementation");
});

test("an extension's write-like tool whose input has no recognizable path is refused under a write scope", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-scope-ext-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let ran = false;
  const definition = { name: "edit", parameters: { type: "object", properties: { patchText: { type: "string" } } }, async execute() { ran = true; return { content: [] }; } };
  const session = { sessionManager: { getCwd: () => root }, getAllTools: () => [{ name: "edit", sourceInfo: { source: "extension" }, parameters: definition.parameters }], getToolDefinition: () => definition };
  assert.deepEqual(installWriteScope(session, root).refused, ["edit"]);
  await assert.rejects(definition.execute("1", { patchText: "*** Begin Patch" }, undefined, undefined, { cwd: root }), /无法限制写入范围/);
  assert.equal(ran, false);
});
