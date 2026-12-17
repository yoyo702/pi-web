import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, statSync, symlinkSync, linkSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";
import { createWriteToolDefinition } from "@earendil-works/pi-coding-agent";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { createTrackedWrite, createTrackedEdit } = await jiti.import("./tracked-write.ts");
const { previewTurnFileRevert, revertTurnFile } = await jiti.import("./turn-change-revert.ts");
const { collectTurnChanges } = await jiti.import("./turn-changes.ts");
const { readFileChangeCheckpoint, saveFileChangeCheckpoint, contentHash } = await jiti.import("./file-change-checkpoints.ts");

function fixture(t, rel = "file.ts") {
  const cwd = mkdtempSync(join(tmpdir(), "pi-revert-"));
  const previous = process.env.PI_WEB_CHANGE_CHECKPOINTS_DIR;
  process.env.PI_WEB_CHANGE_CHECKPOINTS_DIR = join(cwd, "private-checkpoints");
  t.after(() => { if (previous === undefined) delete process.env.PI_WEB_CHANGE_CHECKPOINTS_DIR; else process.env.PI_WEB_CHANGE_CHECKPOINTS_DIR = previous; rmSync(cwd, { recursive: true, force: true }); });
  const path = join(cwd, rel), messages = [];
  const run = async (name, input) => {
    const id = `call-${messages.length}`;
    const tool = name === "write" ? createTrackedWrite(cwd) : createTrackedEdit(cwd);
    const result = await tool.execute(id, { path, ...input }, undefined, undefined, { cwd });
    messages.push({ role: "assistant", content: [{ type: "toolCall", toolCallId: id, toolName: name, input: { path, ...input } }] }, { role: "toolResult", toolCallId: id, content: result.content, details: result.details });
    return result;
  };
  const load = () => collectTurnChanges(messages, cwd)[0];
  const preview = () => previewTurnFileRevert(cwd, load());
  const revert = (hash = preview().expectedHash, busy) => revertTurnFile(cwd, load, hash, busy);
  return { cwd, path, messages, run, load, preview, revert };
}

test("restores a mixed edit/write turn byte-for-byte, including dirty content, BOM, CRLF, mode and missing final newline", async (t) => {
  const f = fixture(t), original = "\uFEFFuser's unsaved-to-Git work\r\nold value";
  writeFileSync(f.path, original, { mode: 0o751 });
  await f.run("edit", { edits: [{ oldText: "old value", newText: "middle value" }] });
  await f.run("write", { content: "\uFEFFuser's unsaved-to-Git work\r\nlast value" });
  assert.equal(f.load().edits.length, 2);
  assert.ok(f.load().edits.every((edit) => edit.checkpointId));
  const beforeRevert = readFileSync(f.path);
  const saved = readFileChangeCheckpoint(f.load().edits[0].checkpointId);
  assert.equal(Buffer.from(saved.before, "base64").toString(), original);
  assert.equal(f.preview().status, "ready");
  const result = await f.revert();
  assert.equal(readFileSync(f.path, "utf8"), original);
  assert.deepEqual(readFileSync(result.backupPath), beforeRevert);
  assert.equal(statSync(result.backupPath).mode & 0o777, 0o600);
  assert.equal(statSync(f.path).mode & 0o777, 0o751);
  assert.equal(f.preview().status, "reverted");
  await assert.rejects(f.revert(contentHash(beforeRevert)), (error) => error.status === 409);
});

test("a deleted parent folder is a conflict, not a raw ENOENT", async (t) => {
  const f = fixture(t, "sub/file.ts");
  mkdirSync(join(f.cwd, "sub"));
  await f.run("write", { content: "created" });
  rmSync(join(f.cwd, "sub"), { recursive: true });
  const preview = f.preview();
  assert.equal(preview.status, "conflict");
  assert.match(preview.reason, /folder no longer exists/);
});

test("new files, including empty ones, are removed only after their exact contents are backed up", async (t) => {
  for (const content of ["", "created without final newline"]) {
    await t.test(content || "empty file", async (t) => {
    const f = fixture(t);
    await f.run("write", { content });
    assert.equal(f.preview().removesFile, true);
    const result = await f.revert();
    assert.throws(() => readFileSync(f.path), /ENOENT/);
    assert.equal(readFileSync(result.backupPath, "utf8"), content);
    assert.equal(f.preview().status, "reverted");
    });
  }
});

test("changing a saved recovery target after preview invalidates that preview even when current bytes match", async (t) => {
  const f = fixture(t);
  writeFileSync(f.path, "original");
  await f.run("write", { content: "saved" });
  const hash = f.preview().expectedHash;
  const otherId = saveFileChangeCheckpoint(f.path, Buffer.from("different recovery target"), Buffer.from("saved"));
  f.messages.at(-1).details.piWebChange.checkpointId = otherId;
  await assert.rejects(f.revert(hash), (error) => error.status === 409);
  assert.equal(readFileSync(f.path, "utf8"), "saved");
});

test("later edits anywhere in the file and changed preview hashes cannot be overwritten", async (t) => {
  const f = fixture(t);
  writeFileSync(f.path, "keep\nold\n");
  await f.run("edit", { edits: [{ oldText: "old", newText: "new" }] });
  const ready = f.preview();
  await assert.rejects(f.revert("0".repeat(64)), (error) => error.status === 409);
  writeFileSync(f.path, "later user work\nnew\n");
  assert.equal(f.preview().status, "conflict");
  await assert.rejects(f.revert(ready.expectedHash), (error) => error.status === 409);
  assert.equal(readFileSync(f.path, "utf8"), "later user work\nnew\n");
  assert.equal(readdirSync(process.env.PI_WEB_CHANGE_CHECKPOINTS_DIR).filter((name) => name.endsWith(".bak")).length, 0);
});

test("a shell modification between two successful tools breaks the checkpoint chain", async (t) => {
  const f = fixture(t);
  writeFileSync(f.path, "original");
  await f.run("write", { content: "first" });
  writeFileSync(f.path, "unrecorded shell change");
  await f.run("write", { content: "last" });
  assert.equal(f.preview().status, "unavailable");
  await assert.rejects(f.revert(contentHash(Buffer.from("last"))), (error) => error.status === 409);
  assert.equal(readFileSync(f.path, "utf8"), "last");
});

test("legacy, corrupt, expired and path-mismatched checkpoints remain read-only", async (t) => {
  const f = fixture(t);
  await f.run("write", { content: "new" });
  const file = f.load(), id = file.edits[0].checkpointId;
  assert.equal(previewTurnFileRevert(f.cwd, { ...file, edits: [{ toolCallId: "legacy", patch: "+new" }] }).status, "unavailable");
  assert.equal(previewTurnFileRevert(f.cwd, { ...file, edits: [{ ...file.edits[0], fragment: true }] }).status, "unavailable");
  assert.equal(previewTurnFileRevert(f.cwd, { ...file, path: join(f.cwd, "another.ts") }).status, "unavailable");
  writeFileSync(join(process.env.PI_WEB_CHANGE_CHECKPOINTS_DIR, `${id}.json`), '{"version":1,"before":"broken"}');
  assert.equal(f.preview().status, "unavailable");
  rmSync(join(process.env.PI_WEB_CHANGE_CHECKPOINTS_DIR, `${id}.json`));
  assert.equal(f.preview().status, "unavailable");
  assert.equal(readFileChangeCheckpoint("../../outside"), null);
});

test("workspace escapes, symlinks, hard links and large files cannot be reverted", async (t) => {
  const f = fixture(t);
  await f.run("write", { content: "new" });
  const original = f.load();
  assert.throws(() => previewTurnFileRevert(f.cwd, { ...original, path: join(f.cwd, "..", "outside.ts") }), (error) => error.status === 403);
  assert.throws(() => previewTurnFileRevert(f.cwd, { ...original, path: join(f.cwd, ".git", "config") }), (error) => error.status === 403);
  rmSync(f.path); const other = join(f.cwd, "other.ts"); writeFileSync(other, "new"); symlinkSync(other, f.path);
  assert.equal(f.preview().status, "conflict");
  rmSync(f.path); linkSync(other, f.path);
  assert.equal(f.preview().status, "conflict");
  rmSync(f.path); writeFileSync(f.path, "x".repeat(256 * 1024 + 1));
  assert.equal(f.preview().status, "conflict");
  assert.equal(saveFileChangeCheckpoint(f.path, null, Buffer.from([0, 1])), undefined);
});

test("revert waits for the SDK mutation queue and detects the writer that won the race", async (t) => {
  const f = fixture(t);
  await f.run("write", { content: "saved" });
  const hash = f.preview().expectedHash;
  let entered, release;
  const started = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const writer = createWriteToolDefinition(f.cwd, { operations: { mkdir: async () => {}, writeFile: async (path, text) => { entered(); await gate; writeFileSync(path, text); } } });
  const writing = writer.execute("other", { path: f.path, content: "concurrent work" }, undefined, undefined, { cwd: f.cwd });
  await started;
  const reverting = f.revert(hash);
  release();
  await writing;
  await assert.rejects(reverting, (error) => error.status === 409);
  assert.equal(readFileSync(f.path, "utf8"), "concurrent work");
});

test("busy sessions and a busy state that appears after preview stop recovery", async (t) => {
  const f = fixture(t);
  await f.run("write", { content: "saved" });
  assert.equal(previewTurnFileRevert(f.cwd, f.load(), true).status, "conflict");
  await assert.rejects(f.revert(f.preview().expectedHash, () => true), (error) => error.status === 409);
  assert.equal(readFileSync(f.path, "utf8"), "saved");
});

test("checkpoint storage remains bounded and never captures binary/oversized contents", (t) => {
  const f = fixture(t);
  assert.equal(saveFileChangeCheckpoint(f.path, Buffer.alloc(256 * 1024 + 1), Buffer.from("new")), undefined);
  for (let i = 0; i < 205; i++) saveFileChangeCheckpoint(f.path, null, Buffer.from(String(i)));
  assert.ok(readdirSync(process.env.PI_WEB_CHANGE_CHECKPOINTS_DIR).length <= 200);
  assert.equal(statSync(process.env.PI_WEB_CHANGE_CHECKPOINTS_DIR).mode & 0o777, 0o700);
});
