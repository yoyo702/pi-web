import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { ExtensionDialog } = await jiti.import("./ExtensionDialog.tsx");

test("multi-select fallback renders ordered checkboxes and separate descriptions", () => {
  const request = { id: "q1", method: "input", title: "[部署范围] 选择？\n\n1. 注入 — 修改地址\n2. 一致性检查 — 只读检查\n\nEnter numbers", placeholder: "1,3" };
  const html = renderToStaticMarkup(React.createElement(ExtensionDialog, { request, onRespond() {}, onRetryQuestion: async () => null }));
  assert.equal((html.match(/type="checkbox"/g) ?? []).length, 2);
  assert.ok(html.indexOf("1. 注入") < html.indexOf("2. 一致性检查"));
  assert.match(html, /Or write your own answer/);
  assert.ok(!html.includes("Enter numbers"));
});

test("an already pending malformed question shows a way to ask it again", () => {
  const request = { id: "q1", method: "input", title: "选择一���性检查？" };
  const html = renderToStaticMarkup(React.createElement(ExtensionDialog, { request, onRespond() {}, onRetryQuestion: async () => null }));
  assert.match(html, /role="alert"/);
  assert.match(html, /Ask again/);
});
