import assert from "node:assert/strict";
import test from "node:test";
import { parseMultiSelectQuestion, formatQuestionSelection, invalidQuestionText } from "./extension-question.ts";

const title = '[部署范围] 部署功能首期要覆盖哪些操作？\n\n1. 注入 (Recommended) — 更新 Shadow 地址。\n2. 全量发布 — 发布所有 Lua 资源。\n3. 一致性检查 — 检查每桶差异。\n\nEnter the numbers of all that apply, comma-separated.';

test("RPC multi-select choices keep their original numbering, labels and descriptions", () => {
  const question = parseMultiSelectQuestion(title, "1,3");
  assert.equal(question.title, "[部署范围] 部署功能首期要覆盖哪些操作？");
  assert.deepEqual(question.options, [
    { number: 1, label: "注入 (Recommended)", description: "更新 Shadow 地址。" },
    { number: 2, label: "全量发布", description: "发布所有 Lua 资源。" },
    { number: 3, label: "一致性检查", description: "检查每桶差异。" },
  ]);
  assert.equal(formatQuestionSelection(question.options, new Set([3, 1])), "1,3");
  assert.equal(formatQuestionSelection(question.options, new Set()), "");
});

test("unrecognized or multiline descriptions retain the complete original prompt", () => {
  assert.equal(parseMultiSelectQuestion(title, ""), null);
  assert.equal(parseMultiSelectQuestion(title.replace("2. 全量", "4. 全量"), "1,3"), null);
  assert.equal(parseMultiSelectQuestion(title.replace("发布所有 Lua 资源。", "发布所有 Lua 资源。\n包括详细步骤。"), "1,3"), null);
  assert.equal(parseMultiSelectQuestion(title.replace("检查每桶差异。", "检查每桶差异。\n包括最后一项的详细步骤。"), "1,3"), null);
  assert.equal(parseMultiSelectQuestion(`${title}\n额外的重要说明。`, "1,3"), null);
});

test("unreadable Unicode in question options is detected without guessing the lost character", () => {
  const input = { questions: [{ header: "部署范围", question: "覆盖哪些操作？", options: [{ label: "注入", description: "正常" }, { label: "一���性检查", description: "检查差异" }] }] };
  assert.equal(invalidQuestionText(input), "questions[0].options[1].label");
  assert.equal(input.questions[0].options[1].label, "一���性检查");
  assert.equal(invalidQuestionText({ questions: [{ question: "正常询问", options: [{ label: "一致性检查" }] }] }), null);
});
