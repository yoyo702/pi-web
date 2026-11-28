import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const { ServerMemoryDetails } = await createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true }).import("./ServerMemoryNotice.tsx");
const props = { busy: false, error: null, onReclaim() {}, onRefresh() {} };
test("the global memory refusal stays selectable and provides cleanup and copied diagnostics", () => {
  const html = renderToStaticMarkup(React.createElement(ServerMemoryDetails, { ...props, memory: { heapUsedMB: 7618, heapLimitMB: 8384, acceptingNewWork: false, sampledAt: 1, restartRequired: true } }));
  assert.match(html, /role="alert"/);
  assert.match(html, /New tasks are paused/);
  assert.match(html, /91%/);
  assert.match(html, /Reclaim idle memory/);
  assert.match(html, /Refresh status/);
  assert.match(html, /Copy memory details/);
  assert.match(html, /user-select:text/);
  assert.match(html, /Restart the pi-web server/);
  assert.doesNotMatch(html, /Dismiss/);
});
test("healthy state removes the pressure banner and a cleanup error remains visible", () => {
  const memory = { heapUsedMB: 40, heapLimitMB: 100, acceptingNewWork: true, pressure: "normal", sampledAt: 2 };
  assert.equal(renderToStaticMarkup(React.createElement(ServerMemoryDetails, { ...props, memory })), "");
  const html = renderToStaticMarkup(React.createElement(ServerMemoryDetails, { ...props, memory, error: "Cleanup failed\n<script>" }));
  assert.match(html, /Cleanup failed\n&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
});
