import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const { CompactionFailure } = await createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true }).import("./CompactionFailure.tsx");

test("a restored failure renders a multiline selectable reason and copy/dismiss controls", () => {
  const html = renderToStaticMarkup(React.createElement(CompactionFailure, { error: null, progress: {
    status: "failed", startedAt: 1, error: "Summary timed out\n<script>do not execute</script>",
    model: "test/model", requestStage: "requesting", segmentsCompleted: 1, responseStatus: 502, requestErrorCode: "ECONNRESET", summaryAttempt: 3,
    outputChars: 12976, requestIdleTimeoutMs: 120000, requestMaxDurationMs: 600000, requestStartedAt: 1, requestEndedAt: 120001, lastActivityAt: 119764,
  } }));
  assert.match(html, /role="alert"/);
  assert.match(html, /Summary timed out\n/);
  assert.match(html, /white-space:pre-wrap/);
  assert.match(html, /user-select:text/);
  assert.match(html, /Copy compaction error/);
  assert.match(html, /Dismiss/);
  assert.match(html, /Completed summary segments: 1/);
  assert.match(html, /Provider HTTP status: 502/);
  assert.match(html, /Connection error code: ECONNRESET/);
  assert.match(html, /Summary attempt: 3/);
  assert.match(html, /Summary output received: 12976 characters/);
  assert.match(html, /No-output timeout: 120 seconds/);
  assert.match(html, /Maximum request duration: 600 seconds/);
  assert.match(html, /Request elapsed: 120 seconds/);
  assert.match(html, /Last activity before failure: 0 seconds/);
  assert.doesNotMatch(html, /<script>/);
});

test("successful and cancelled recoveries do not show an old failure", () => {
  for (const status of ["completed", "cancelled", "running"]) {
    assert.equal(renderToStaticMarkup(React.createElement(CompactionFailure, { error: null, progress: { status, error: "old" } })), "");
  }
});
