import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";

// SessionSidebar.tsx (components/SessionSidebar.tsx) renders its own clear
// (X) button next to the <input type="search"> session search box; without
// this rule the browser's native WebKit/Blink search-cancel control would
// also render, showing two clear affordances side by side. Chromium doesn't
// support querying `getComputedStyle(el, "::-webkit-search-cancel-button")`
// (see e2e/navigation.spec.ts's "session search filters the sidebar by
// title" test, which explains why that check can't live there instead), so
// this is asserted directly against the stylesheet source.
const globalsCssPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "app", "globals.css");

test("the hub's styles do without color-mix, which Safari 14 does not know", () => {
  const css = readFileSync(globalsCssPath, "utf8");
  const [, supported] = /@supports \(color: color-mix\([^{]*\{\n((?: {2}\.hub.*\n)+)\}/.exec(css) ?? [];
  assert.ok(supported, "color-mix is behind @supports: with var() in it, a plain declaration before it would be lost too");
  const plain = css.split("\n").filter((line) => line.startsWith(".hub"));
  assert.deepEqual(plain.filter((line) => line.includes("color-mix")), []);
  for (const [, selector, property] of supported.matchAll(/^ {2}(\.hub[\w-]+) \{ ([\w-]+):/gm)) {
    assert.ok(plain.some((line) => line.startsWith(`${selector} {`) && line.includes(property.split("-")[0])), `${selector} has a plain ${property}`);
  }
  assert.match(plain.find((line) => line.startsWith(".hub-page-cover {")), /background: rgb\(/);
});

test("pages take the lower safe area from a variable that is 0 in the hub", () => {
  const css = readFileSync(globalsCssPath, "utf8");
  assert.match(css, /--safe-area-bottom: env\(safe-area-inset-bottom, 0px\);/);
  assert.match(css, /^html\.in-hub \{ --safe-area-bottom: 0px; \}$/m);
  // The hub's own page is around it, and the variable's own line.
  const direct = css.split("\n").filter((line) => line.includes("env(safe-area-inset-bottom") && !/^\s*(\.hub-|--safe-area-bottom)/.test(line));
  assert.deepEqual(direct, []);
});

test("globals.css hides the native search input cancel/decoration controls", () => {
  const css = readFileSync(globalsCssPath, "utf8");
  assert.match(css, /input\[type="search"\]::-webkit-search-cancel-button\s*,?\s*\n?\s*input\[type="search"\]::-webkit-search-decoration\s*\{[^}]*appearance:\s*none/);
});
