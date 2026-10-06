import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { SessionManager } from "@earendil-works/pi-coding-agent";
const jiti = createJiti(import.meta.url);
const { forkCurrentSession } = await jiti.import("./session-fork.ts");
const { writeUnflushedSession } = await jiti.import("./session-write.ts");
const reply = (text) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: 1, api: "x", provider: "x", model: "x", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop" });

test("fork current includes the latest reply and preserves the source file and active branch", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-fork-current-"));
  try {
    const source = SessionManager.create("/workspace", dir);
    source.appendMessage({ role: "user", content: "First question", timestamp: 0 });
    source.appendMessage(reply("First answer"));
    source.appendMessage({ role: "user", content: "Latest question", timestamp: 2 });
    const tip = source.appendMessage(reply("Latest answer"));
    const sourcePath = source.getSessionFile();
    const original = readFileSync(sourcePath, "utf8");
    const result = forkCurrentSession(source);
    const fork = SessionManager.open(result.newSessionFile, dir);
    assert.notEqual(result.newSessionId, source.getSessionId());
    assert.equal(fork.getHeader().parentSession, sourcePath);
    assert.equal(fork.getLeafId(), tip);
    assert.equal(fork.getEntries().filter(e => e.type === "message").length, 4);
    assert.equal(fork.getEntry(tip).message.content[0].text, "Latest answer");
    assert.equal(source.getLeafId(), tip);
    assert.equal(source.getSessionFile(), sourcePath);
    assert.equal(readFileSync(sourcePath, "utf8"), original);
    // A selected historical branch must win over newer entries elsewhere.
    const firstAnswer = source.getEntries()[1].id;
    const selected = forkCurrentSession(source, firstAnswer);
    assert.equal(SessionManager.open(selected.newSessionFile, dir).getLeafId(), firstAnswer);
    assert.equal(source.getLeafId(), tip);
    source.branch(firstAnswer);
    const historical = forkCurrentSession(source);
    const branch = SessionManager.open(historical.newSessionFile, dir);
    assert.equal(branch.getLeafId(), firstAnswer);
    assert.equal(branch.getEntries().filter(e => e.type === "message").length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("fork current rejects an empty session without creating a branch", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-fork-empty-"));
  try {
    const source = SessionManager.create("/workspace", dir);
    writeUnflushedSession(source);
    assert.throws(() => forkCurrentSession(source), /No saved conversation/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
