import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { checkSessionFile, repairSessionFile, SessionRepairConflict } = await jiti.import("./session-file-repair.ts");

const header = JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-09-28T00:00:00.000Z", cwd: "/tmp/p" });
const entry = (id, parentId) => JSON.stringify({ type: "message", id, parentId, timestamp: "2026-09-28T00:00:01.000Z", message: { role: "user", content: id } });

function sessionFile(content) {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-session-repair-"));
  const file = join(dir, "session.jsonl");
  writeFileSync(file, content);
  return { dir, file, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("repair rewrites the file and keeps the original as a .bak", (t) => {
  const damaged = `${header}\n${entry("a", null)}\n{"type":"mess`;
  const { dir, file, cleanup } = sessionFile(damaged);
  t.after(cleanup);
  assert.deepEqual(checkSessionFile(file).issues.map((issue) => issue.kind), ["truncated-last-line"]);

  const result = repairSessionFile(file, { now: 1790000000000 });
  assert.equal(result.backup, `${file}.1790000000000.bak`);
  assert.deepEqual(result.issues, []);
  assert.equal(readFileSync(file, "utf8"), `${header}\n${entry("a", null)}\n`);
  assert.equal(readFileSync(result.backup, "utf8"), damaged);
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".jsonl")), ["session.jsonl"]);
  assert.equal(readdirSync(dir).some((name) => name.endsWith(".tmp")), false);
});

test("a healthy or unrepairable file is left alone", (t) => {
  const healthy = sessionFile(`${header}\n${entry("a", null)}\n`);
  const headless = sessionFile(`garbage\n${entry("a", null)}\n`);
  t.after(() => { healthy.cleanup(); headless.cleanup(); });
  assert.throws(() => repairSessionFile(healthy.file), (error) => error instanceof SessionRepairConflict && /Nothing to repair/.test(error.message));
  assert.throws(() => repairSessionFile(headless.file), (error) => error instanceof SessionRepairConflict && /cannot be repaired/.test(error.message));
  assert.deepEqual(readdirSync(healthy.dir), ["session.jsonl"]);
  assert.deepEqual(readdirSync(headless.dir), ["session.jsonl"]);
});

test("a write during repair aborts it and leaves no backup or temp file", (t) => {
  const damaged = `${header}\n{bad\n${entry("a", null)}\n`;
  const { dir, file, cleanup } = sessionFile(damaged);
  t.after(cleanup);
  const appended = `${damaged}${entry("b", "a")}\n`;
  assert.throws(
    () => repairSessionFile(file, { beforeCommit: () => writeFileSync(file, appended) }),
    (error) => error instanceof SessionRepairConflict && /changed while repairing/.test(error.message),
  );
  assert.equal(readFileSync(file, "utf8"), appended);
  assert.deepEqual(readdirSync(dir), ["session.jsonl"]);
});
