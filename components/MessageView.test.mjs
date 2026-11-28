import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { MessageView } = await jiti.import("./MessageView.tsx");

test("an empty assistant error still displays its detail with a Copy error action", () => {
  const html = renderToStaticMarkup(React.createElement(MessageView, { isCoarsePointer: false,
    message: { role: "assistant", content: [], stopReason: "error", errorMessage: '400 {"error":{"message":"Long provider error\\nFinal detail"}}', timestamp: 0 },
  }));
  assert.match(html, /Request failed/);
  assert.match(html, /Final detail/);
  assert.match(html, /aria-label="Copy error"/);
  assert.match(html, /View request/);
});
