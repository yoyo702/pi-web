import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createJiti } from "jiti";

async function loadSubject() {
  return import("./path-security.ts");
}

test("rejects an existing path that escapes an allowed root through a symlink", async (t) => {
  const { isExistingPathWithinRoots, isPathWithinRoots } = await loadSubject();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-file-access-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const allowed = path.join(base, "allowed");
  const outside = path.join(base, "outside");
  fs.mkdirSync(allowed);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
  const link = path.join(allowed, "link");
  fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
  const target = path.join(link, "secret.txt");
  const roots = new Set([allowed]);

  assert.equal(isPathWithinRoots(target, roots), true);
  assert.equal(isExistingPathWithinRoots(target, roots), false);
});

test("reads allowed roots from session headers without parsing the conversations", async (t) => {
  const jiti = createJiti(import.meta.url, { alias: { "@": path.resolve(import.meta.dirname, "..") } });
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-session-roots-")));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousRootsFile = process.env.PI_WEB_ALLOWED_ROOTS_FILE;
  process.env.PI_CODING_AGENT_DIR = base;
  process.env.PI_WEB_ALLOWED_ROOTS_FILE = path.join(base, "allowed-roots.json");
  const resetCaches = () => {
    delete globalThis.__piAllowedRootsCache;
    delete globalThis.__piSessionListCache;
  };
  resetCaches();
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousRootsFile === undefined) delete process.env.PI_WEB_ALLOWED_ROOTS_FILE;
    else process.env.PI_WEB_ALLOWED_ROOTS_FILE = previousRootsFile;
    resetCaches();
    fs.rmSync(base, { recursive: true, force: true });
  });

  const plain = path.join(base, "plain");
  const repo = path.join(base, "repo");
  const worktree = path.join(base, "elsewhere");
  for (const dir of [plain, repo]) fs.mkdirSync(dir);
  const git = (...args) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "--no-verify", "-m", "init");
  git("worktree", "add", "-q", "-b", "side", worktree);

  const sessions = path.join(base, "sessions", "--project--");
  fs.mkdirSync(sessions, { recursive: true });
  const session = (name, cwd) => fs.writeFileSync(path.join(sessions, name), `${JSON.stringify({ type: "session", version: 3, id: name, timestamp: "2026-01-01T00:00:00.000Z", cwd })}\n`);
  session("plain.jsonl", plain);
  session("worktree.jsonl", worktree);
  fs.writeFileSync(path.join(sessions, "broken.jsonl"), "not a session\n");

  const { getAllowedFileRoots } = await jiti.import("./file-access.ts");
  const [roots, shared] = await Promise.all([getAllowedFileRoots(), getAllowedFileRoots()]);
  assert.ok(roots.has(plain));
  assert.ok(roots.has(worktree));
  assert.ok(roots.has(repo), "the main repository of a worktree session is browsable too");
  assert.equal(shared, roots, "simultaneous requests share one read");
  assert.equal(globalThis.__piSessionListCache, undefined, "authorization must not wait for the full session list");

  // A deleted session's folder is no longer granted once the short cache expires.
  fs.rmSync(path.join(sessions, "plain.jsonl"));
  globalThis.__piAllowedRootsCache.expiresAt = 0;
  assert.equal((await getAllowedFileRoots()).has(plain), false);
});
