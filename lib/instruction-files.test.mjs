import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { readInstructions, saveInstructions, MAX_INSTRUCTION_BYTES } = await jiti.import("./instruction-files.ts");

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-web-instructions-"));
  const cwd = join(root, "project");
  const roots = Object.fromEntries(["pi", "claude", "codex"].map((engine) => [engine, join(root, engine)]));
  for (const dir of [cwd, ...Object.values(roots)]) mkdirSync(dir);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, cwd, roots };
}

test("global settings use each agent's home and project instructions share native files", (t) => {
  const { cwd, roots } = fixture(t);
  for (const engine of ["pi", "claude", "codex"]) {
    const before = readInstructions(engine, cwd, roots);
    const name = engine === "claude" ? "CLAUDE.md" : "AGENTS.md";
    assert.equal(before.documents.global.path, join(roots[engine], name));
    assert.equal(before.documents.project.path, join(cwd, name));
    assert.equal(before.documents.global.exists, false);
    const result = saveInstructions(engine, "global", cwd, roots, `# ${engine}\n中文回复\n`, before.documents.global.version);
    assert.equal(result.backupPath, null);
    assert.equal(readFileSync(join(roots[engine], name), "utf8"), `# ${engine}\n中文回复\n`);
    assert.equal(statSync(join(roots[engine], name)).mode & 0o777, 0o600);
  }
  const before = readInstructions("pi", cwd, roots);
  saveInstructions("pi", "project", cwd, roots, "Shared project rules\n", before.documents.project.version);
  assert.equal(readInstructions("codex", cwd, roots).documents.project.content, "Shared project rules\n");
  assert.equal(readInstructions("claude", cwd, roots).documents.project.exists, false);
});

test("existing fallback/override files are edited without shadowing or erasing them", (t) => {
  const { cwd, roots } = fixture(t);
  const file = join(cwd, "CLAUDE.md");
  const original = "# Existing project\r\nKeep all conventions.\r\n";
  writeFileSync(file, original);
  const before = readInstructions("pi", cwd, roots);
  assert.equal(before.documents.project.path, file);
  const result = saveInstructions("pi", "project", cwd, roots, `${original}\nNew preference.`, before.documents.project.version);
  assert.equal(existsSync(join(cwd, "AGENTS.md")), false);
  assert.equal(readFileSync(result.backupPath, "utf8"), original);
  assert.equal(statSync(result.backupPath).mode & 0o777, 0o600);
  assert.equal(result.backupPath.startsWith(join(roots.pi, "instruction-backups")), true);
  assert.equal(readdirSync(cwd).some((name) => name.includes("backup")), false);
  assert.match(readFileSync(file, "utf8"), /Keep all conventions/);
  writeFileSync(join(cwd, "AGENTS.override.md"), "Scoped override");
  assert.equal(readInstructions("pi", cwd, roots).documents.project.content, "Scoped override");
});

test("concurrent external edits are refused and no backup is created for unchanged saves", (t) => {
  const { cwd, roots } = fixture(t);
  const file = join(cwd, "AGENTS.md");
  writeFileSync(file, "Original");
  const before = readInstructions("pi", cwd, roots);
  assert.equal(saveInstructions("pi", "project", cwd, roots, "Original", before.documents.project.version).backupPath, null);
  assert.deepEqual(readdirSync(cwd), ["AGENTS.md"]);
  writeFileSync(file, "Changed by another editor");
  assert.throws(() => saveInstructions("pi", "project", cwd, roots, "Old browser draft", before.documents.project.version), (error) => error.status === 409);
  assert.equal(readFileSync(file, "utf8"), "Changed by another editor");
  assert.deepEqual(readdirSync(cwd), ["AGENTS.md"]);
});

test("editing a symlink preserves it and backs up its real target", (t) => {
  const { root, cwd, roots } = fixture(t);
  const target = join(root, "shared.md");
  const file = join(cwd, "AGENTS.md");
  writeFileSync(target, "Shared original");
  symlinkSync(target, file);
  const before = readInstructions("pi", cwd, roots);
  assert.equal(before.documents.project.targetPath, realpathSync(target));
  const result = saveInstructions("pi", "project", cwd, roots, "Updated shared rules", before.documents.project.version);
  assert.equal(lstatSync(file).isSymbolicLink(), true);
  assert.equal(readFileSync(target, "utf8"), "Updated shared rules");
  assert.equal(readFileSync(result.backupPath, "utf8"), "Shared original");
});

test("oversized/non-file/broken-link instructions are errors rather than empty editable files", (t) => {
  const { cwd, roots } = fixture(t);
  const file = join(cwd, "AGENTS.md");
  writeFileSync(file, "x".repeat(MAX_INSTRUCTION_BYTES + 1));
  assert.throws(() => readInstructions("pi", cwd, roots), /exceeds/);
  rmSync(file);
  mkdirSync(file);
  assert.throws(() => readInstructions("pi", cwd, roots), /regular file/);
  rmSync(file, { recursive: true });
  symlinkSync(join(cwd, "missing.md"), file);
  assert.throws(() => readInstructions("pi", cwd, roots), /broken symlink/);
  const global = readInstructions("pi", null, roots).documents.global;
  assert.throws(() => saveInstructions("pi", "global", null, roots, "中".repeat(MAX_INSTRUCTION_BYTES), global.version), /at most/);
  assert.throws(() => saveInstructions("pi", "project", null, roots, "rules", global.version), /Open a project/);
});

test("source discovery respects Codex's repo boundary and empty overrides", (t) => {
  const { root, cwd, roots } = fixture(t);
  const child = join(cwd, "src");
  mkdirSync(child);
  mkdirSync(join(cwd, ".git"));
  writeFileSync(join(root, "AGENTS.md"), "Outside repository");
  writeFileSync(join(cwd, "AGENTS.md"), "Project");
  writeFileSync(join(cwd, "AGENTS.override.md"), "  \n");
  const codex = readInstructions("codex", child, roots);
  assert.equal(codex.sources.some((source) => source.path === join(root, "AGENTS.md")), false);
  assert.equal(codex.sources.some((source) => source.path === join(cwd, "AGENTS.md")), true);
  assert.equal(readInstructions("codex", cwd, roots).documents.project.path, join(cwd, "AGENTS.md"));
  assert.equal(readInstructions("pi", child, roots).sources.some((source) => source.path === join(root, "AGENTS.md")), true);
  writeFileSync(join(cwd, "AGENTS.override.md"), "Temporary override");
  const before = readInstructions("codex", cwd, roots);
  const cleared = saveInstructions("codex", "project", cwd, roots, "", before.documents.project.version);
  assert.equal(cleared.snapshot.documents.project.path, join(cwd, "AGENTS.md"));
  assert.equal(cleared.snapshot.documents.project.content, "Project");
  assert.equal(readFileSync(join(cwd, "AGENTS.override.md"), "utf8"), "");
  assert.equal(readFileSync(join(cwd, "AGENTS.md"), "utf8"), "Project");
});
