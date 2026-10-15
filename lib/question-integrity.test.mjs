import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
const { createQuestionIntegrityExtension } = await createJiti(import.meta.url).import("./question-integrity.ts");

test("malformed questions are blocked before asking the user and readable questions still run", async () => {
  let handler;
  await createQuestionIntegrityExtension().factory({ on(event, callback) { if (event === "tool_call") handler = callback; } });
  const event = { toolName: "ask_user_question", input: { questions: [{ question: "选择？", options: [{ label: "一���性检查" }] }] } };
  assert.deepEqual(handler(event), {
    block: true,
    reason: "Question text contains Unicode replacement characters in questions[0].options[0].label. Regenerate the questions with readable text and the original option order before asking the user.",
  });
  event.input.questions[0].options[0].label = "一致性检查";
  assert.equal(handler(event), undefined);
  assert.equal(handler({ toolName: "bash", input: { questions: [{ question: "�" }] } }), undefined);
});
