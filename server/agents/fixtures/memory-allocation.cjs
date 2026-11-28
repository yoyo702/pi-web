/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const { startProfile, stopProfile } = require("../../memory-attribution.cjs");
function allocateRetainedArrays() {
  const arrays = [];
  for (let index = 0; index < 8; index++) arrays.push(new Array(500_000).fill(index));
  return arrays;
}
(async () => {
  const inspector = require("node:inspector");
  await startProfile(5);
  globalThis.__memoryAllocationFixture = allocateRetainedArrays();
  const result = await stopProfile();
  if (inspector.url() !== undefined) throw new Error("Unexpected debugger port");
  process.stdout.write(JSON.stringify(result));
})().catch(() => { process.exitCode = 1; });
