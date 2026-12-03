import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { getResourceConfigFingerprint } = await jiti.import("./resource-config-fingerprint.ts");

test("detects global and project Pi resource changes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tianforge-resource-fingerprint-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  await mkdir(cwd, { recursive: true });
  await mkdir(agentDir, { recursive: true });

  const initial = getResourceConfigFingerprint(cwd, agentDir);
  await writeFile(join(agentDir, "settings.json"), "{}", "utf8");
  const globalChanged = getResourceConfigFingerprint(cwd, agentDir);
  assert.notEqual(globalChanged, initial);

  await mkdir(join(cwd, ".pi", "npm"), { recursive: true });
  await writeFile(join(cwd, ".pi", "npm", "package-lock.json"), '{"lockfileVersion":3}', "utf8");
  const projectChanged = getResourceConfigFingerprint(cwd, agentDir);
  assert.notEqual(projectChanged, globalChanged);
  assert.equal(getResourceConfigFingerprint(cwd, agentDir), projectChanged);
  await writeFile(join(root, "AGENTS.md"), "Parent project rules", "utf8");
  const inherited = getResourceConfigFingerprint(cwd, agentDir);
  assert.notEqual(inherited, projectChanged);
  await writeFile(join(cwd, "AGENTS.md"), "Local rules", "utf8");
  const local = getResourceConfigFingerprint(cwd, agentDir);
  assert.notEqual(local, inherited);
  await writeFile(join(agentDir, "APPEND_SYSTEM.md"), "Global extra instructions", "utf8");
  assert.notEqual(getResourceConfigFingerprint(cwd, agentDir), local);
  const beforeSkill = getResourceConfigFingerprint(cwd, agentDir);
  const skillFolder = join(cwd, ".agents", "skills", "development-tasks");
  await mkdir(skillFolder, { recursive: true });
  await writeFile(join(skillFolder, "SKILL.md"), "Initial task planning rules", "utf8");
  const installed = getResourceConfigFingerprint(cwd, agentDir);
  assert.notEqual(installed, beforeSkill);
  await writeFile(join(skillFolder, "SKILL.md"), "Updated task planning and confirmation rules", "utf8");
  assert.notEqual(getResourceConfigFingerprint(cwd, agentDir), installed);
});
