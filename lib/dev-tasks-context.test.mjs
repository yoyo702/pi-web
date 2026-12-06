import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const { contextBlock, CONTEXT_FILE_BYTES } = await createJiti(import.meta.url).import("./dev-tasks-context.ts");

function repo(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-dev-tasks-context-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("no entries give no block", (t) => {
  assert.equal(contextBlock(repo(t), undefined), "");
  assert.equal(contextBlock(repo(t), []), "");
});

test("a file is inlined with its reason; a missing one is named as possibly new", (t) => {
  const root = repo(t);
  writeFileSync(join(root, "AGENTS.md"), "# Rules\nuse tabs\n");
  const block = contextBlock(root, [{ path: "AGENTS.md", reason: "conventions" }, { path: "lib/new.ts", reason: "to create" }]);
  assert.match(block, /### AGENTS\.md（conventions）\n```\n# Rules\nuse tabs\n```/);
  assert.match(block, /### lib\/new\.ts（to create）\n（不存在/);
});

test("an oversized file is cut at the per-file budget, on a character boundary, with a notice", (t) => {
  const root = repo(t);
  writeFileSync(join(root, "big.md"), "天".repeat(CONTEXT_FILE_BYTES));
  const block = contextBlock(root, [{ path: "big.md", reason: "big" }]);
  assert.match(block, /只内联了前 \d+ 字节/);
  assert.ok(!block.includes("\uFFFD"));
  assert.ok(Buffer.byteLength(block) < CONTEXT_FILE_BYTES + 800);
});

test("the total budget leaves later files as notices, never silently dropped", (t) => {
  const root = repo(t);
  for (const name of ["a", "b", "c"]) writeFileSync(join(root, `${name}.md`), `${name}\n`.repeat(2000));
  const block = contextBlock(root, ["a", "b", "c"].map((name) => ({ path: `${name}.md`, reason: name })), 3000, 4000);
  assert.match(block, /### a\.md/); assert.match(block, /### b\.md/);
  assert.match(block, /### c\.md（c）\n（超出上下文总预算/);
});

test("directories list names only, binary files are skipped, and paths leaving the repository are refused", (t) => {
  const root = repo(t), outside = repo(t);
  mkdirSync(join(root, "lib")); writeFileSync(join(root, "lib", "x.ts"), "export {}\n"); writeFileSync(join(root, "lib", ".hidden"), "h");
  writeFileSync(join(root, "image.bin"), Buffer.from([1, 2, 0, 3]));
  writeFileSync(join(outside, "secret.txt"), "TOP SECRET");
  symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"));
  const block = contextBlock(root, [{ path: "lib/", reason: "layout" }, { path: "image.bin", reason: "bin" }, { path: "link.txt", reason: "link" }]);
  assert.match(block, /目录，只列出名称[^]*x\.ts/);
  assert.ok(!block.includes(".hidden"));
  assert.match(block, /二进制文件，未内联/);
  assert.match(block, /在仓库之外，已跳过/);
  assert.ok(!block.includes("TOP SECRET"));
});
