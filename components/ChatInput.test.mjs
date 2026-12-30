import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

import { registerHooks } from "node:module";

// Node does not load the composer's stylesheet.
registerHooks({ load(url, context, nextLoad) {
  return url.endsWith(".css") ? { format: "module", shortCircuit: true, source: "" } : nextLoad(url, context);
} });

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { ChatInput, ModelErrorBanner } = await jiti.import("./ChatInput.tsx");
const { UiLanguageProvider } = await jiti.import("@/hooks/useUiLanguage.ts");
const en = await jiti.import("@/server/locales/en.json", { default: true });
const renderInput = props => renderToStaticMarkup(React.createElement(
  UiLanguageProvider, { catalog: { en } }, React.createElement(ChatInput, props),
));

test("renders the upstream model error", () => {
  const html = renderToStaticMarkup(
    React.createElement(ModelErrorBanner, {
      error: "Invalid models.json schema:\nproviders.custom.models.0.id must not be empty",
    }),
  );

  assert.match(html, /role="alert"/);
  assert.match(html, /Model error/);
  assert.match(html, /providers\.custom\.models\.0\.id must not be empty/);
});

test("does not render an empty model error", () => {
  assert.equal(renderToStaticMarkup(React.createElement(ModelErrorBanner, { error: null })), "");
});

test("keeps the model selector visible when a model error leaves no options", () => {
  const html = renderInput({
    onSend() {},
    onAbort() {},
    onModelChange() {},
    isStreaming: false,
    modelError: "Invalid models.json schema",
    modelList: [],
    modelNames: {},
  });

  assert.match(html, />No models</);
  assert.match(html, /title="No available models"/);
});

test("keeps the reasoning selector enabled during a run and explains when it applies", () => {
  const html = renderInput({
    onSend() {}, onAbort() {}, onThinkingLevelChange() {}, isStreaming: true, thinkingLevel: "high",
  });
  const button = html.match(/<button[^>]*aria-label="Change reasoning level"[^>]*>/)?.[0];
  assert.ok(button, "the control must remain present while running");
  assert.doesNotMatch(button, /disabled/);
  assert.match(button, /next model request/);
  assert.match(html, />Stop</);
});
