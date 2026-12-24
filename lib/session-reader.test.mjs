import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { sessionPathKey } = await jiti.import("./session-path.ts");
const {
  buildSessionContext,
  cacheSessionPath,
  invalidateSessionListCache,
  invalidateSessionPathCache,
  listAllSessions,
  paginateSessionContext,
  readSessionHeader,
  resolveSessionIdByPath,
  resolveSessionPath,
} = await jiti.import("./session-reader.ts");

test("paginates session messages backwards without breaking entry id alignment", () => {
  const context = {
    messages: Array.from({ length: 7 }, (_, index) => ({ role: "user", content: `message-${index}` })),
    entryIds: Array.from({ length: 7 }, (_, index) => `entry-${index}`),
    thinkingLevel: "medium",
    model: { provider: "test", modelId: "test-model" },
  };

  const latest = paginateSessionContext(context, 3);
  assert.deepEqual(latest.entryIds, ["entry-4", "entry-5", "entry-6"]);
  assert.deepEqual(latest.messages.map((message) => message.content), ["message-4", "message-5", "message-6"]);
  assert.deepEqual(latest.page, { hasMore: true, beforeEntryId: "entry-4", totalMessages: 7 });

  const older = paginateSessionContext(context, 3, latest.page.beforeEntryId);
  assert.deepEqual(older.entryIds, ["entry-1", "entry-2", "entry-3"]);
  assert.deepEqual(older.page, { hasMore: true, beforeEntryId: "entry-1", totalMessages: 7 });

  const oldest = paginateSessionContext(context, 3, older.page.beforeEntryId);
  assert.deepEqual(oldest.entryIds, ["entry-0"]);
  assert.deepEqual(oldest.page, { hasMore: false, beforeEntryId: null, totalMessages: 7 });

  // A reload keeps every page the client already shows; an unknown entry falls back to the plain page.
  const kept = paginateSessionContext(context, 3, null, "entry-1");
  assert.deepEqual(kept.entryIds, ["entry-1", "entry-2", "entry-3", "entry-4", "entry-5", "entry-6"]);
  assert.deepEqual(kept.page, { hasMore: true, beforeEntryId: "entry-1", totalMessages: 7 });
  assert.deepEqual(paginateSessionContext(context, 3, null, "entry-6").entryIds, latest.entryIds);
  assert.deepEqual(paginateSessionContext(context, 3, null, "gone").entryIds, latest.entryIds);
});

function userEntry(id, parentId, content, timestamp = "2026-01-01T00:00:00.000Z") {
  return {
    type: "message",
    id,
    parentId,
    timestamp,
    message: {
      role: "user",
      content,
    },
  };
}

function assistantEntry(id, parentId, text, timestamp = "2026-01-01T00:00:00.000Z") {
  return {
    type: "message",
    id,
    parentId,
    timestamp,
    message: {
      role: "assistant",
      provider: "test",
      model: "test-model",
      content: [{ type: "text", text }],
    },
  };
}

test("renders the SDK compaction-aware context with aligned entry IDs", () => {
  const entries = [
    userEntry("u1", null, "old user request"),
    assistantEntry("a1", "u1", "old assistant answer"),
    userEntry("u2", "a1", "kept user request"),
    {
      type: "compaction",
      id: "cmp",
      parentId: "u2",
      timestamp: "2026-01-01T00:00:03.000Z",
      summary: "old exchange summary",
      firstKeptEntryId: "u2",
      tokensBefore: 123,
    },
    userEntry("u3", "cmp", "after compaction"),
  ];

  const context = buildSessionContext(entries);

  assert.deepEqual(context.entryIds, ["cmp", "u2", "u3"]);
  assert.deepEqual(
    context.messages.map((message) => [message.role, message.customType, message.content]),
    [
      ["custom", "compaction", "old exchange summary"],
      ["user", undefined, "kept user request"],
      ["user", undefined, "after compaction"],
    ],
  );
});

test("uses only the latest compaction on the active path", () => {
  const entries = [
    userEntry("u1", null, "old request"),
    assistantEntry("a1", "u1", "old answer"),
    userEntry("u2", "a1", "first kept request"),
    {
      type: "compaction",
      id: "cmp1",
      parentId: "u2",
      timestamp: "2026-01-01T00:00:03.000Z",
      summary: "first summary",
      firstKeptEntryId: "u2",
      tokensBefore: 100,
    },
    assistantEntry("a2", "cmp1", "second kept answer"),
    userEntry("u3", "a2", "second kept request"),
    {
      type: "compaction",
      id: "cmp2",
      parentId: "u3",
      timestamp: "2026-01-01T00:00:06.000Z",
      summary: "latest summary",
      firstKeptEntryId: "a2",
      tokensBefore: 200,
    },
    assistantEntry("a3", "cmp2", "latest answer"),
  ];

  const context = buildSessionContext(entries);

  assert.deepEqual(context.entryIds, ["cmp2", "a2", "u3", "a3"]);
  assert.equal(context.messages[0].role, "custom");
  assert.equal(context.messages[0].content, "latest summary");
  assert.equal(context.messages.length, context.entryIds.length);
});

test("uses the selected leaf's path before a later compaction", () => {
  const entries = [
    userEntry("u1", null, "root request"),
    assistantEntry("a1", "u1", "root answer"),
    userEntry("u2", "a1", "main branch"),
    {
      type: "compaction",
      id: "cmp",
      parentId: "u2",
      timestamp: "2026-01-01T00:00:03.000Z",
      summary: "main branch summary",
      firstKeptEntryId: "u2",
      tokensBefore: 100,
    },
    userEntry("alt", "a1", "alternate branch"),
  ];

  const context = buildSessionContext(entries, "alt");

  assert.deepEqual(context.entryIds, ["u1", "a1", "alt"]);
  assert.equal(context.messages.some((message) => message.role === "custom"), false);
});

test("returns an empty context for a null leaf", () => {
  const context = buildSessionContext([
    userEntry("u1", null, "not active"),
  ], null);

  assert.deepEqual(context.messages, []);
  assert.deepEqual(context.entryIds, []);
});

test("defers historical thinking without changing live-session content", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      ...assistantEntry("a1", "u1", "answer"),
      message: {
        role: "assistant",
        provider: "test",
        model: "test-model",
        content: [
          { type: "thinking", thinking: "large reasoning" },
          { type: "text", text: "answer" },
        ],
      },
    },
  ];

  const deferred = buildSessionContext(entries, undefined, { deferThinking: true });
  assert.deepEqual(deferred.messages[1].content[0], {
    type: "thinking",
    thinking: "",
    deferred: true,
  });

  const full = buildSessionContext(entries);
  assert.equal(full.messages[1].content[0].thinking, "large reasoning");
});

test("does not defer empty historical thinking blocks", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      ...assistantEntry("a1", "u1", "answer"),
      message: {
        role: "assistant",
        provider: "test",
        model: "test-model",
        content: [
          { type: "thinking", thinking: "" },
          { type: "text", text: "answer" },
        ],
      },
    },
  ];

  const context = buildSessionContext(entries, undefined, { deferThinking: true });
  assert.deepEqual(context.messages[1].content[0], { type: "thinking", thinking: "" });
});

test("defers only base64 images from historical tool results", () => {
  const userImage = {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "QUJDRA==" },
  };
  const toolImage = {
    type: "image",
    source: { type: "base64", media_type: "image/jpeg", data: "QUJDRA==" },
  };
  const toolUrlImage = {
    type: "image",
    source: { type: "url", url: "https://example.com/result.png" },
  };
  const flatToolImage = {
    type: "image",
    data: "QUJDRA==",
    mimeType: "image/png",
  };
  const entries = [
    userEntry("u1", null, [{ type: "text", text: "inspect this" }, userImage]),
    assistantEntry("a1", "u1", "reading"),
    {
      type: "message",
      id: "tr1",
      parentId: "a1",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: {
        role: "toolResult",
        toolCallId: "call1",
        content: [
          { type: "text", text: "Read image file" },
          toolImage,
          flatToolImage,
          toolUrlImage,
        ],
      },
    },
  ];

  const deferred = buildSessionContext(entries, undefined, { deferToolResultImages: true });
  assert.deepEqual(deferred.messages[0].content[1], userImage);
  assert.deepEqual(deferred.messages[2].content[0], { type: "text", text: "Read image file" });
  assert.deepEqual(deferred.messages[2].content[1], toolUrlImage);
  assert.match(deferred.messages[2].content[2].text, /2 tool result images omitted.*image\/jpeg, image\/png.*~8 bytes/);

  const full = buildSessionContext(entries);
  assert.deepEqual(full.messages[2].content[1], toolImage);
  assert.deepEqual(full.messages[2].content[2], flatToolImage);
  assert.deepEqual(full.messages[2].content[3], toolUrlImage);
});

test("preserves hidden custom messages so the UI can render them collapsed", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      type: "custom_message",
      id: "c1",
      parentId: "u1",
      timestamp: "2026-01-01T00:00:01.000Z",
      customType: "extension_debug",
      content: "hidden extension payload",
      display: false,
      details: { source: "test" },
    },
    assistantEntry("a1", "c1", "done"),
  ];

  const context = buildSessionContext(entries);

  assert.deepEqual(context.entryIds, ["u1", "c1", "a1"]);
  assert.deepEqual(context.stats, {
    userMessages: 1,
    assistantMessages: 1,
    toolCalls: 0,
    toolResults: 0,
    totalMessages: 3,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    cost: 0,
  });
  assert.equal(context.messages[1].role, "custom");
  assert.equal(context.messages[1].customType, "extension_debug");
  assert.equal(context.messages[1].display, false);
  assert.equal(context.messages[1].content, "hidden extension payload");
});

test("preserves valid epoch timestamps on synthetic UI messages", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      type: "compaction",
      id: "cmp",
      parentId: "u1",
      timestamp: "1970-01-01T00:00:00.000Z",
      summary: "epoch summary",
      firstKeptEntryId: "u1",
      tokensBefore: 10,
    },
  ];

  const context = buildSessionContext(entries);

  assert.equal(context.messages[0].role, "custom");
  assert.equal(context.messages[0].customType, "compaction");
  assert.equal(context.messages[0].timestamp, 0);
});

test("reads only a bounded session header, including headers larger than 4 KiB", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-header-"));
  const filePath = join(dir, "session.jsonl");
  const parentSession = `/tmp/${"p".repeat(5_000)}.jsonl`;
  writeFileSync(filePath, `${JSON.stringify({
    type: "session",
    version: 3,
    id: "session",
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: dir,
    parentSession,
  })}\n${JSON.stringify(userEntry("u1", null, "message"))}\n`);

  try {
    assert.equal(readSessionHeader(filePath)?.parentSession, parentSession);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("returns null for malformed or unbounded session headers", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-header-invalid-"));
  const malformedPath = join(dir, "malformed.jsonl");
  const oversizedPath = join(dir, "oversized.jsonl");
  writeFileSync(malformedPath, "{not-json}\n");
  writeFileSync(oversizedPath, "x".repeat(64 * 1024));

  try {
    assert.equal(readSessionHeader(malformedPath), null);
    assert.equal(readSessionHeader(oversizedPath), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("keeps forward and reverse session path caches in sync", async () => {
  const sessionId = "cache-test-session";
  const filePath = join(tmpdir(), "pi-web-cache-test", "..", "cache-test", "session.jsonl");

  cacheSessionPath(sessionId, filePath);
  try {
    assert.equal(
      await resolveSessionIdByPath(filePath),
      sessionId,
    );
  } finally {
    invalidateSessionPathCache(sessionId);
  }

  assert.equal(globalThis.__piSessionPathCache?.has(sessionId), false);
  assert.equal(globalThis.__piPathToSessionIdCache?.has(sessionPathKey(filePath)), false);
});

test("finds a session's file by id, and its id by path, without parsing the conversations", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "pi-web-session-path-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  const saved = [globalThis.__piSessionPathCache, globalThis.__piPathToSessionIdCache, globalThis.__piSessionListCache];
  process.env.PI_CODING_AGENT_DIR = base;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    [globalThis.__piSessionPathCache, globalThis.__piPathToSessionIdCache, globalThis.__piSessionListCache] = saved;
    rmSync(base, { recursive: true, force: true });
  });
  const reset = () => { globalThis.__piSessionPathCache = globalThis.__piPathToSessionIdCache = globalThis.__piSessionListCache = undefined; };
  const dir = join(base, "sessions", "--project--");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "renamed.jsonl");
  writeFileSync(join(dir, "broken.jsonl"), "not json\n");
  writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: "wanted", timestamp: "2026-01-01T00:00:00.000Z", cwd: base })}\n`);

  reset();
  assert.equal(await resolveSessionPath("wanted"), file);
  assert.equal(await resolveSessionPath("missing"), null);
  assert.equal(globalThis.__piSessionListCache, undefined);
  reset();
  assert.equal(await resolveSessionIdByPath(file), "wanted");
  assert.equal(globalThis.__piSessionListCache, undefined);
});

test("lists sessions from the saved session info after a restart", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "pi-web-session-list-"));
  const previous = [process.env.PI_CODING_AGENT_DIR, process.env.PI_WEB_SESSION_INFO_FILE];
  process.env.PI_CODING_AGENT_DIR = base;
  const cacheFile = process.env.PI_WEB_SESSION_INFO_FILE = join(base, "session-info.json");
  const restart = () => { invalidateSessionListCache(); globalThis.__piSessionInfoCache = undefined; };
  t.after(() => {
    ["PI_CODING_AGENT_DIR", "PI_WEB_SESSION_INFO_FILE"].forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    });
    restart();
    ["list-parent", "list-child"].forEach(invalidateSessionPathCache);
    rmSync(base, { recursive: true, force: true });
  });
  const dir = join(base, "sessions", "--project--");
  mkdirSync(dir, { recursive: true });
  const parent = join(dir, "parent.jsonl");
  const write = (file, id, text, timestamp, extra) => writeFileSync(file, [
    { type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd: base, ...extra },
    userEntry("u1", null, text, timestamp),
  ].map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  write(parent, "list-parent", "original", "2026-01-01T00:00:01.000Z");
  write(join(dir, "child.jsonl"), "list-child", "fork", "2026-01-01T00:00:02.000Z", { parentSession: parent });

  restart();
  const sessions = await listAllSessions();
  assert.deepEqual(sessions.map(({ id, parentSessionId, firstMessage, messageCount, modified }) => ({ id, parentSessionId, firstMessage, messageCount, modified })), [
    { id: "list-child", parentSessionId: "list-parent", firstMessage: "fork", messageCount: 1, modified: "2026-01-01T00:00:02.000Z" },
    { id: "list-parent", parentSessionId: undefined, firstMessage: "original", messageCount: 1, modified: "2026-01-01T00:00:01.000Z" },
  ]);
  writeFileSync(cacheFile, readFileSync(cacheFile, "utf8").replace("original", "from cache"));
  restart();
  assert.equal((await listAllSessions())[1].firstMessage, "from cache");
});
