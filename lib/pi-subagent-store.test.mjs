import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID, createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url);
const { savePiSubagents, readPiSubagents } = await jiti.import("./pi-subagent-store.ts");
const { mergePiSubagents } = await jiti.import("./pi-subagent-types.ts");
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-child-store-")), previous = process.env.PI_WEB_SUBAGENTS_DIR;
  const dir = join(root, "private"); process.env.PI_WEB_SUBAGENTS_DIR = dir;
  t.after(() => { process.env.PI_WEB_SUBAGENTS_DIR = previous; rmSync(root, { recursive: true, force: true }); });
  const job = () => ({ id: randomUUID(), name: "Audit", model: "m", provider: "p", modelSource: "reported", thinkingLevel: "off", thinkingSource: "reported", status: "completed", startedAt: 1, updatedAt: 2, tools: ["read"], timeoutSeconds: 600, turns: 1, task: "Task", result: "Result", truncated: false });
  const path = (id) => join(dir, createHash("sha256").update(id).digest("hex") + ".json");
  return { dir, job, path };
}
test("atomic private snapshots retain at most twenty jobs and validate bounded stored data", (t) => {
  const f = fixture(t), rows = Array.from({ length: 30 }, f.job);
  savePiSubagents("private-parent", rows);
  assert.equal(readPiSubagents("private-parent").length, 20);
  assert.equal(readPiSubagents("private-parent")[0].id, rows[10].id);
  assert.equal(statSync(f.dir).mode & 0o777, 0o700);
  assert.equal(statSync(f.path("private-parent")).mode & 0o777, 0o600);
  assert.equal(readdirSync(f.dir).some((path) => path.endsWith(".tmp")), false);
  writeFileSync(f.path("private-parent"), "x".repeat(2 * 1024 * 1024));
  assert.deepEqual(readPiSubagents("private-parent"), []);
});
test("worst-case encoded results evict older ended records within the file budget", (t) => {
  const f = fixture(t), rows = Array.from({ length: 20 }, () => ({ ...f.job(), task: "\u0001".repeat(16000), result: "\u0001".repeat(32768) }));
  savePiSubagents("large", rows);
  const saved = readPiSubagents("large");
  assert.ok(saved.length > 0 && saved.length < 20);
  assert.equal(saved.at(-1).id, rows.at(-1).id);
  assert.ok(statSync(f.path("large")).size <= 1200 * 1024);
});
test("global retention keeps a live owner and newest results within the file limit even on equal mtimes", (t) => {
  const f = fixture(t), previous = globalThis.__piWebActiveSubagentOwners;
  globalThis.__piWebActiveSubagentOwners = new Set(["live-owner"]);
  t.after(() => { globalThis.__piWebActiveSubagentOwners = previous; });
  savePiSubagents("live-owner", [{ ...f.job(), status: "running" }]);
  for (let i = 0; i < 105; i++) savePiSubagents(`owner-${i}`, [f.job()]);
  assert.equal(readdirSync(f.dir).length, 100);
  assert.equal(readPiSubagents("live-owner").length, 1);
  assert.equal(readPiSubagents("owner-104").length, 1);
});

test("late HTTP snapshots preserve a newer pushed completion and newly created tasks", (t) => {
  const f = fixture(t), old = { ...f.job(), status: "running", updatedAt: 10 };
  const completed = { ...old, status: "completed", updatedAt: 20 }, created = { ...f.job(), updatedAt: 30 };
  assert.equal(mergePiSubagents([completed], [old])[0].status, "completed");
  assert.equal(mergePiSubagents([{ ...completed, updatedAt: 10 }], [old])[0].status, "completed");
  assert.equal(mergePiSubagents([completed, created], [old]).length, 2);
});

test("stored steps restore interrupted work and discard malformed or unbounded fields", async (t) => {
  const f = fixture(t);
  const { interruptedPiSubagents } = await jiti.import("./pi-subagent-store.ts");
  const row = { ...f.job(), status: "running", stepsVersion: 1, steps: [
    { id: "r", tool: "read", status: "completed", startedAt: 1, completedAt: 2, output: "PRIVATE" },
    { id: "w", tool: "write", status: "running", startedAt: 2, args: "PRIVATE" },
    { id: "broken", tool: "read", status: "unknown", startedAt: 1 },
  ] };
  savePiSubagents("restore", [row]);
  const job = interruptedPiSubagents("restore")[0];
  assert.equal(job.status, "interrupted");
  assert.equal(job.steps.length, 2);
  assert.equal(job.steps[1].status, "interrupted");
  assert.equal(job.steps[1].completedAt, undefined, "a process disappearance has no known completion time");
  assert.equal(JSON.stringify(job.steps).includes("PRIVATE"), false);
  savePiSubagents("bounded-steps", [{ ...f.job(), steps: Array.from({ length: 100 }, (_, i) => ({ id: `id-${i}`, tool: "t".repeat(10000), status: "completed", startedAt: 1, completedAt: null })) }]);
  const bounded = readPiSubagents("bounded-steps")[0].steps;
  assert.equal(bounded.length, 50);
  assert.equal(bounded[0].id, "id-50");
  assert.equal(bounded[0].tool.length, 80);
  assert.equal(bounded[0].completedAt, undefined);
});

test("same-timestamp revisions and delayed detail reads cannot erase newer tool steps", async (t) => {
  const f = fixture(t);
  const { mergePiSubagentResult } = await jiti.import("./pi-subagent-types.ts");
  const current = { ...f.job(), stepsVersion: 4, steps: [{ id: "x", tool: "read", status: "completed", startedAt: 1, completedAt: 2 }] };
  const stale = { ...current, stepsVersion: 1, steps: [] };
  assert.equal(mergePiSubagents([current], [stale])[0].stepsVersion, 4);
  assert.deepEqual(mergePiSubagentResult(current, stale).steps, current.steps);
  assert.equal(mergePiSubagentResult(current, { ...stale, status: "running", updatedAt: 5 }).status, "completed");
});
