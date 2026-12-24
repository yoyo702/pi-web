import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const dir = mkdtempSync(join(tmpdir(), "pi-web-cwd-validate-"));
process.env.PI_WEB_ALLOWED_ROOTS_FILE = join(dir, "allowed.json");
const locked = join(dir, "locked");
mkdirSync(join(locked, "project"), { recursive: true });
mkdirSync(join(dir, "project"));
writeFileSync(join(dir, "file.txt"), "");
process.once("exit", () => { chmodSync(locked, 0o700); rmSync(dir, { recursive: true, force: true }); });
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { POST } = await jiti.import("../app/api/cwd/validate/route.ts");
const post = async (body) => {
  const response = await POST(new Request("http://localhost/api/cwd/validate", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
  return { status: response.status, body: await response.json() };
};

test("a folder is granted, and one that is gone or no folder is a 400", async () => {
  const cwd = join(dir, "project");
  assert.deepEqual(await post({ cwd }), { status: 200, body: { success: true, cwd } });
  for (const [path, error] of [[join(dir, "missing"), "Directory does not exist"], [join(dir, "file.txt", "inside"), "Directory does not exist"], [join(dir, "file.txt"), "Path is not a directory"]]) {
    assert.deepEqual(await post({ cwd: path }), { status: 400, body: { error: `${error}: ${path}` } });
  }
});

test("a folder that cannot be read right now is not reported as gone", { skip: process.getuid?.() === 0 && "root reads everything" }, async () => {
  chmodSync(locked, 0o000);
  const cwd = join(locked, "project");
  assert.deepEqual(await post({ cwd }), { status: 500, body: { error: `Directory cannot be read: ${cwd} (EACCES)` } });
  // The background check still answers for the others.
  assert.deepEqual(await post({ cwds: [cwd, join(dir, "project"), join(dir, "missing")] }), { status: 200, body: { granted: [join(dir, "project")] } });
});
