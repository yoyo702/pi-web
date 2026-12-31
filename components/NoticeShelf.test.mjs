import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { NoticeLine, NoticeShelf } = await jiti.import("./NoticeShelf.tsx");

test("notices render full multiline text, accessible copy/dismiss actions and duplicate counts", () => {
  const message = `Server memory pressure\n${"detail ".repeat(1000)}\nLast error line`;
  const html = renderToStaticMarkup(React.createElement(NoticeShelf, {
    notices: [{ id: "1", type: "error", message, count: 3 }, { id: "2", type: "info", message: "Other information" }],
    onDismiss() {},
  }));
  assert.ok(html.includes(message));
  assert.match(html, /aria-label="Copy all notices"/);
  assert.match(html, /aria-label="Dismiss all notices"/);
  assert.equal((html.match(/aria-label="Copy notice"/g) ?? []).length, 2);
  assert.match(html, /aria-label="Repeated 3 times"/);
  assert.match(html, /aria-label="Scrollable notices"/);
  assert.doesNotMatch(html, /ellipsis|nowrap|height:60/);
});

test("a single notice has no heading of its own, and information is one line until it is opened", () => {
  const one = [{ id: "1", type: "warning", message: "Only one" }];
  assert.doesNotMatch(renderToStaticMarkup(React.createElement(NoticeShelf, { notices: one, onDismiss() {} })), /Copy all notices/);
  const html = renderToStaticMarkup(React.createElement(NoticeLine, { floating: true, onDismiss() {}, notices: [
    { id: "2", type: "info", message: "## Historian recovery\n\nRetrying after a restart" }, { id: "1", type: "info", message: "Older" },
  ] }));
  assert.match(html, /<span aria-live="polite">Historian recovery<\/span>/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /aria-label="1 more"/);
  assert.doesNotMatch(html, /Older|Retrying/);
});

test("untrusted provider errors remain plain text", () => {
  const html = renderToStaticMarkup(React.createElement(NoticeShelf, {
    notices: [{ id: "1", type: "error", message: "<script>alert('error')</script>" }], onDismiss() {},
  }));
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;script&gt;"));
});
