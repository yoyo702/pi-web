import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const { rememberedOrigin, rememberWorkOrigin, workOrigin } = await createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } }).import("./bot-work-origin.ts");

test("a worker links to its own originating engine and chat, not the Bot default", () => {
  const work = { id: "w", title: "Fix", engine: "codex", sessionId: "session", chatEngine: "claude", chatId: "source" };
  const bot = { name: "Lead", workspace: "/bot", works: [work] };
  const source = workOrigin("home", "codex", "session", [bot]);
  assert.equal(source.chatId, "source");
  assert.equal(source.engine, "claude");
  assert.equal(workOrigin("home", "pi", "session", [bot]), undefined);
  assert.equal(workOrigin("home", "codex", null, [bot]), undefined);
  assert.equal(workOrigin("home", "codex", "session", [{ ...bot, works: [{ ...work, machine: { id: "lab" } }] }]), undefined);
});

test("an explicit remote open remembers the source only for that node and engine", () => {
  const bot = { name: "Editor", workspace: "/bot" };
  const work = { id: "w", title: "Docs", engine: "claude", sessionId: "session", chatId: "first", machine: { id: "lab" } };
  rememberWorkOrigin("home", bot, work);
  assert.equal(rememberedOrigin("home", "claude", "session"), undefined);
  assert.equal(rememberedOrigin("lab", "codex", "session"), undefined);
  const remembered = rememberedOrigin("lab", "claude", "session");
  assert.equal(remembered.engine, "pi");
  assert.equal(workOrigin("lab", "claude", "session", [], remembered).machine, "home");
  rememberWorkOrigin("home", bot, { ...work, chatId: "second" });
  assert.equal(rememberedOrigin("lab", "claude", "session").chatId, "second");
});
