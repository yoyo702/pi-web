import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { keepSame, sameFields } = await createJiti(import.meta.url).import("./same-fields.ts");

test("items that did not change stay the same objects", () => {
  const input = {}, before = [{ id: "a", text: "x", input }, { id: "b", text: "y" }];
  const next = keepSame(before, [{ id: "a", text: "x", input }, { id: "b", text: "z" }, { id: "c", text: "" }]);
  assert.equal(next[0], before[0]);
  assert.deepEqual(next[1], { id: "b", text: "z" });
  assert.equal(next.length, 3);
  assert.equal(sameFields({ a: 1 }, { a: 1, b: undefined }), false);
  assert.equal(sameFields(undefined, null), false);
  assert.equal(sameFields([before[0]], [next[0]]), true);
});
