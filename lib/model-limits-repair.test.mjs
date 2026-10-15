import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("repair fills missing limits, backs up secrets privately, and is idempotent", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-model-repair-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "models.json");
  const original = JSON.stringify({ providers: {
    gpt: { api: "openai-responses", apiKey: "test-secret", models: [{ id: "gpt-5.5" }] },
    claude: { api: "anthropic-messages", models: [
      { id: "claude-sonnet-5-5" },
      { id: "claude-opus-4-8", contextWindow: 200000, maxTokens: 8192 },
    ] },
  } });
  fs.writeFileSync(file, original);
  const script = fileURLToPath(new URL("../scripts/repair-model-limits.mjs", import.meta.url));
  const output = execFileSync(process.execPath, [script, file], { encoding: "utf8" });
  assert.ok(!output.includes("test-secret"));
  const repaired = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(repaired.providers.gpt.apiKey, "test-secret");
  assert.equal(repaired.providers.gpt.models[0].contextWindow, 1050000);
  assert.equal(repaired.providers.gpt.models[0].maxTokens, 128000);
  assert.equal(repaired.providers.claude.models[0].contextWindow, 1000000);
  assert.equal(repaired.providers.claude.models[1].contextWindow, 200000);
  assert.equal(repaired.providers.claude.models[1].maxTokens, 8192);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const backups = fs.readdirSync(dir).filter((name) => name.includes("before-model-limits"));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), "utf8"), original);
  assert.equal(fs.statSync(path.join(dir, backups[0])).mode & 0o777, 0o600);
  assert.match(execFileSync(process.execPath, [script, file], { encoding: "utf8" }), /No model definitions need repair/);
  assert.equal(fs.readdirSync(dir).filter((name) => name.includes("before-model-limits")).length, 1);
});
