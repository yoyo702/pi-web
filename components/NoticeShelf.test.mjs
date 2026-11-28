import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { NoticeShelf } = await jiti.import("./NoticeShelf.tsx");

test("notices render full multiline text, accessible copy/dismiss actions and duplicate counts", () => {
  const message = `Server memory pressure\n${"detail ".repeat(1000)}\nLast error line`;
  const html = renderToStaticMarkup(React.createElement(NoticeShelf, {
    notices: [{ id: "1", type: "error", message, count: 3 }, { id: "2", type: "info", message: "Other information" }],
    onDismiss() {}, onClear() {},
  }));
  assert.ok(html.includes(message));
  assert.match(html, /aria-label="Copy all notices"/);
  assert.match(html, /aria-label="Dismiss all notices"/);
  assert.equal((html.match(/aria-label="Copy notice"/g) ?? []).length, 2);
  assert.match(html, /aria-label="Repeated 3 times"/);
  assert.match(html, /aria-label="Scrollable notices"/);
  assert.doesNotMatch(html, /ellipsis|nowrap|height:60/);
});

test("untrusted provider errors remain plain text", () => {
  const html = renderToStaticMarkup(React.createElement(NoticeShelf, {
    notices: [{ id: "1", type: "error", message: "<script>alert('error')</script>" }], onDismiss() {}, onClear() {},
  }));
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;script&gt;"));
});
