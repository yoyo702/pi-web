import assert from "node:assert/strict";
import { mkdtemp, writeFile, appendFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { readSentHistory } = await jiti.import("./sent-history.ts");
const { sameRevision } = await jiti.import("./node-capabilities.ts");
const signal = new AbortController().signal;
test("revision matches require mtime, and compare sizes whenever both are present", () => {
  const meta = { modified: "now", size: 123 };
  assert.ok(sameRevision(meta, { modified: "now" }));
  assert.ok(sameRevision({ modified: "now" }, meta));
  assert.ok(!sameRevision(meta, { ...meta, size: 122 }));
  assert.ok(!sameRevision(meta, { modified: "before" }));
  assert.ok(!sameRevision({}, {}));
});
test("history preserves long original text, refreshes appended files and reports unreadable or malformed records", async t => {
  const root = await mkdtemp(join(tmpdir(), "sent-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "thread.jsonl");
  const file = { provider: "codex", path, updated: 1 };
  const line = message => JSON.stringify({ type: "event_msg", payload: { type: "user_message", message } }) + "\n";
  const original = "line one\n    " + "x".repeat(40000);
  await writeFile(path, line(original));
  assert.deepEqual((await readSentHistory([file], signal)).messages, [original]);
  await appendFile(path, line("next") + "{");
  const result = await readSentHistory([file, { ...file, path: path + ".missing" }], signal);
  assert.deepEqual(result.messages, ["next", original]);
  assert.equal(result.failed, 2);
});
test("Claude history isolates colliding encoded workspace names and excludes injected turns", async t => {
  const root = await mkdtemp(join(tmpdir(), "claude-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "session.jsonl");
  const line = (cwd, content, isMeta = false) => JSON.stringify({ type: "user", cwd, isMeta, message: { role: "user", content } });
  await writeFile(path, [line("/a-b", "one"), line("/a/b", "two"), line("/a/b", "injected", true)].join("\n"));
  for (const [cwd, expected] of [["/a-b", "one"], ["/a/b", "two"]]) {
    assert.deepEqual((await readSentHistory([{ provider: "claude", path, cwd, updated: 1 }], signal)).messages, [expected]);
  }
});
