import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { countToolCall, countHandsOnCall } = await jiti.import("./dev-tasks-progress-nudge.ts");

test("per-chat counters stay bounded when many chats call tools once", () => {
  for (let index = 0; index < 500; index++) { countToolCall(`chat-${index}`); countHandsOnCall(`chat-${index}`); }
  assert.ok(globalThis.__devTaskProgressNudge.size <= 200);
  assert.ok(globalThis.__devTaskCoordinatorRuns.size <= 200);
});
