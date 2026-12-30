import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { PiReplyNotice } = await jiti.import("./ReplyReminder.tsx");
const { ReplyQuestion } = await jiti.import("./ReplyQuestion.tsx");
const question = "要我现在把第 1、3 两项改好吗？改完我会补上单元测试。";
const messages = [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: question }] }];
const render = (extra = {}) => renderToStaticMarkup(React.createElement(PiReplyNotice, { sessionId: "shadow", messages, busy: false, onView() {}, ...extra }));

test("an existing conversation without notification metadata shows its question above the composer", () => {
  const html = render();
  assert.ok(html.includes(question));
  assert.match(html, /aria-label="Reply requested"/);
  assert.match(html, /View question/);
  assert.match(html, /Dismiss reminder/);
});

test("the local fallback does not turn future confirmation into a reply banner", () => {
  const content = "两个任务做完后，我分别核对，再请你确认合并。\n\n现在不需要你操作，可以继续试玩。";
  assert.equal(render({ messages: [{ role: "assistant", stopReason: "stop", content }] }), "");
});

test("running work and a newly submitted user response do not keep an old question on screen", () => {
  assert.equal(render({ busy: true }), "");
  assert.equal(render({ messages: [...messages, { role: "user", content: "ok" }] }), "");
});

test("reply summaries render numbered choices, bold text and inline code, including old flattened summaries", () => {
  for (const separator of ["\n", " "]) {
    const text = `1. **要不要 push 到远程**（\`example/repo\`）？${separator}2. **要不要重新构建一次**，让线上 \`/version\` 显示新版本？`;
    const html = renderToStaticMarkup(React.createElement(ReplyQuestion, { text }));
    assert.match(html, /<ol>/);
    assert.equal((html.match(/<li>/g) || []).length, 2);
    assert.match(html, /<strong>要不要 push 到远程<\/strong>/);
    assert.match(html, /<code[^>]*>\/version<\/code>/);
    assert.ok(!html.includes("**"));
  }
  const html = renderToStaticMarkup(React.createElement(ReplyQuestion, { text: "[link](javascript:alert(1)) ![image](https://example.com/a.png) <script>alert(1)</script>" }));
  assert.doesNotMatch(html, /<a\b|<img\b|<script\b/);
});
