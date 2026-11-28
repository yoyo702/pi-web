import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const { saveRecoveryStatus, readRecoveryStatus } = await jiti.import("./context-recovery-status-store.ts");
const { createContextRecovery } = await jiti.import("./context-recovery.ts");

function useDirectory(t, directory) {
  const previous = process.env.PI_WEB_CONTEXT_RECOVERY_STATUS_DIR;
  process.env.PI_WEB_CONTEXT_RECOVERY_STATUS_DIR = directory;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_WEB_CONTEXT_RECOVERY_STATUS_DIR;
    else process.env.PI_WEB_CONTEXT_RECOVERY_STATUS_DIR = previous;
    rmSync(directory, { recursive: true, force: true });
  });
}

test("terminal errors survive runtime release, are session-scoped and exclude transcript fields", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-recovery-diagnostics-"));
  useDirectory(t, dir);
  const failure = { status: "failed", phase: "summarizing", startedAt: 1, updatedAt: 2,
    totalBytes: 500000, completedBytes: 200000, segmentsCompleted: 1,
    error: "Summary timed out\nProvider did not respond", model: "test/model", requestStage: "requesting", requestErrorCode: "ECONNRESET", summaryAttempt: 3, summary: "private transcript", apiKey: "secret",
    requestIdleTimeoutMs: 120000, requestMaxDurationMs: 600000, outputChars: 12976, requestEndedAt: 123456 };
  saveRecoveryStatus("/unused", "../session-a", failure);
  const saved = readRecoveryStatus("/unused", "../session-a");
  assert.equal(saved.error, failure.error);
  assert.equal(saved.segmentsCompleted, 1);
  assert.equal(saved.model, "test/model");
  assert.equal(saved.requestErrorCode, "ECONNRESET");
  assert.equal(saved.summaryAttempt, 3);
  assert.equal(saved.requestIdleTimeoutMs, 120000);
  assert.equal(saved.requestMaxDurationMs, 600000);
  assert.equal(saved.outputChars, 12976);
  assert.equal(saved.requestEndedAt, 123456);
  assert.equal(saved.apiKey, undefined);
  assert.equal(saved.summary, undefined);
  assert.equal(readRecoveryStatus("/unused", "session-b"), null);
  const [name] = readdirSync(dir);
  assert.match(name, /^[a-f0-9]{64}\.json$/);
  assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(join(dir, name), "utf8"), /private transcript|secret/);
  saveRecoveryStatus("/unused", "../session-a", { ...failure, status: "running", phase: "preparing" });
  assert.equal(readRecoveryStatus("/unused", "../session-a"), null);
});

test("oversized errors are bounded and corrupt diagnostic files do not break state reads", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-recovery-diagnostics-"));
  useDirectory(t, dir);
  saveRecoveryStatus("/unused", "a", { status: "failed", phase: "preparing", startedAt: 1, updatedAt: 2, totalBytes: 0, completedBytes: 0, segmentsCompleted: 0, error: "x".repeat(100000) });
  assert.equal(readRecoveryStatus("/unused", "a").error.length, 16000);
  writeFileSync(join(dir, readdirSync(dir)[0]), "broken JSON");
  assert.equal(readRecoveryStatus("/unused", "a"), null);
});

test("native automatic compaction exposes its failure without requiring manual Recover context", () => {
  const seen = [];
  const recovery = createContextRecovery({}, { onProgress: (value) => seen.push(value) });
  recovery.observeCompaction({ type: "compaction_start" });
  recovery.observeCompaction({ type: "compaction_end", errorMessage: "Auto-compaction failed: connection reset" });
  assert.equal(recovery.getStatus().status, "failed");
  assert.equal(recovery.getStatus().error, "Auto-compaction failed: connection reset");
  recovery.observeCompaction({ type: "auto_compaction_start" });
  assert.equal(recovery.getStatus().error, undefined);
  recovery.observeCompaction({ type: "auto_compaction_end", aborted: true });
  assert.equal(recovery.getStatus().status, "cancelled");
  assert.equal(seen.length, 4);
});

test("a read-only state request restores the saved error without creating a runtime", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-recovery-diagnostics-"));
  useDirectory(t, dir);
  const { GET } = await jiti.import("../app/api/agent/[id]/route.ts");
  const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map();
  t.after(() => { globalThis.__piSessions = previous; });
  saveRecoveryStatus(getAgentDir(), "released", { status: "failed", phase: "summarizing", startedAt: 1, updatedAt: 2,
    totalBytes: 0, completedBytes: 0, segmentsCompleted: 1, error: "Summary request timed out" });
  const response = await GET(new Request("http://localhost/api/agent/released"), { params: Promise.resolve({ id: "released" }) });
  const body = await response.json();
  assert.equal(body.running, false);
  assert.equal(body.state.contextRecovery.error, "Summary request timed out");
  assert.deepEqual(body.state.pendingExtensionUiRequests, []);
  assert.deepEqual(body.state.queuedMessages, { steering: [], followUp: [] });
  assert.equal(globalThis.__piSessions.size, 0);
});
