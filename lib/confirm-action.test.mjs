import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { confirmAction, setConfirmHandler } = await jiti.import("./confirm-action.ts");

test("uses the native dialog without a handler", async () => {
  globalThis.window = { confirm: (m) => m === "ok?" };
  assert.equal(await confirmAction("ok?"), true);
  assert.equal(await confirmAction("other"), false);
});

test("a handler replaces the native dialog, and its failure means cancel", async () => {
  globalThis.window = { confirm: () => { throw new Error("must not be called"); } };
  setConfirmHandler(async () => true);
  assert.equal(await confirmAction("x"), true);
  setConfirmHandler(async () => { throw new Error("gone"); });
  assert.equal(await confirmAction("x"), false);
  setConfirmHandler(null);
});

test("a second confirmation while a handler dialog is open is cancelled", async () => {
  let answer;
  setConfirmHandler(() => new Promise((resolve) => { answer = resolve; }));
  const first = confirmAction("a");
  assert.equal(await confirmAction("b"), false);
  answer(true);
  assert.equal(await first, true);
  setConfirmHandler(async () => true);
  assert.equal(await confirmAction("c"), true);
  setConfirmHandler(null);
});
