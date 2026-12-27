/* eslint-disable @typescript-eslint/no-require-imports */
const test = require("node:test");
const assert = require("node:assert/strict");
const { createPositions } = require("./device-positions.cjs");

test("cursor samples stay per machine and conversation, expire and never echo the requesting device", () => {
  let time = 0;
  const sample = createPositions(() => time);
  const first = { client: "a".repeat(36), key: "codex:thread", cursor: "turn:3", details: true };
  const other = { ...first, client: "b".repeat(36), cursor: "turn:5" };
  assert.deepEqual(sample("a", first, "Android").peers, []);
  assert.deepEqual(sample("b", other, "Macintosh").peers, []);
  assert.deepEqual(sample("a", { ...other, key: "pi:thread" }, "Macintosh").peers, []);
  time = 30;
  assert.deepEqual(sample("a", other, "Macintosh").peers, [{ device: "Android · aaaaa", age: 30, cursor: "turn:3" }]);
  assert.deepEqual(sample("a", { ...other, details: false }, "Macintosh").peers, []);
  time += 3600001;
  assert.deepEqual(sample("a", other, "Macintosh").peers, []);
  assert.equal(sample("a", { ...first, cursor: "x".repeat(257) }, "Android"), null);
  assert.equal(sample("a", { ...first, key: "invalid" }, "Android"), null);
});
