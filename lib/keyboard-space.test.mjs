import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { keyboardSpace } = await createJiti(import.meta.url).import("./keyboard-space.ts");

test("the keyboard takes what the visual viewport lacks of the window", () => {
  assert.deepEqual(keyboardSpace(800, { height: 800, offsetTop: 0, scale: 1 }, 0), { top: 0, bottom: 0 });
  assert.deepEqual(keyboardSpace(800, { height: 480, offsetTop: 0, scale: 1 }, 0), { top: 0, bottom: 320 });
  // iPhones move the window up to show the field.
  assert.deepEqual(keyboardSpace(800, { height: 480, offsetTop: 120, scale: 1 }, 0), { top: 120, bottom: 200 });
  assert.deepEqual(keyboardSpace(800, { height: 480, offsetTop: 330, scale: 1 }, 0), { top: 320, bottom: 0 });
  assert.deepEqual(keyboardSpace(800, { height: 480, offsetTop: -20, scale: 1 }, 0), { top: 0, bottom: 320 });
  // Rounding.
  assert.deepEqual(keyboardSpace(800, { height: 799.4, offsetTop: 0, scale: 1 }, 0), { top: 0, bottom: 0 });
});

test("zooming changes nothing, with the keyboard or without", () => {
  assert.deepEqual(keyboardSpace(800, { height: 400, offsetTop: 300, scale: 2 }, 0), { top: 0, bottom: 0 });
  assert.deepEqual(keyboardSpace(800, { height: 266.67, offsetTop: 300, scale: 3 }, 0), { top: 0, bottom: 0 });
  // Where the window was when the zooming began.
  assert.deepEqual(keyboardSpace(800, { height: 240, offsetTop: 300, scale: 2 }, 120), { top: 120, bottom: 200 });
  // The keyboard opens or closes meanwhile.
  assert.deepEqual(keyboardSpace(800, { height: 240, offsetTop: 300, scale: 2 }, 0), { top: 0, bottom: 320 });
  assert.deepEqual(keyboardSpace(800, { height: 400, offsetTop: 300, scale: 2 }, 120), { top: 0, bottom: 0 });
});
