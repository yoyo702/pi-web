/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { createHash } = require("node:crypto");
const { scan } = require("./voice-packs.cjs");

test("local Hub voices publish only matching input and completion WAVs", async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), "hub-voices-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const base = join(dir,"pack");
  await fs.mkdir(join(base,"sounds"), { recursive: true });
  const data = Buffer.from("RIFF0000WAVE");
  const sha256 = createHash("sha256").update(data).digest("hex");
  const file = join(base,"sounds","a.wav");
  await fs.writeFile(file, data);
  await fs.symlink(file, join(base,"sounds","link.wav"));
  const sounds = ["../a.wav","sounds/link.wav","sounds/a.wav"].map(file => ({ file, sha256, label:"A" }));
  await fs.writeFile(join(base,"openpeon.json"), JSON.stringify({ categories: {
    "task.complete": { sounds }, "input.required": { sounds }, "task.error": { sounds },
  } }));
  const entry = [{ id:sha256, label:"A" }];
  assert.deepEqual(await scan(dir), [{ id:"pack", name:"pack", clips:{ approval:entry, completed:entry } }]);
  assert.deepEqual(await scan(dir, sha256), data);
  await fs.writeFile(file, "RIFF0000WAVEchanged");
  assert.equal(await scan(dir, sha256), null);
});
