import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { implementationTarget } = await jiti.import("./dev-tasks-implementation.ts");
const { targetNotice } = await jiti.import("./dev-tasks-implementation-notice.ts");
const { specWaves } = await jiti.import("./dev-tasks-parallel.ts");

const temp = (t) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-dev-tasks-impl-"))); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.email=a@b.c", "-c", "user.name=T", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
function repo(dir) { mkdirSync(dir, { recursive: true }); git(dir, "init", "-q", "-b", "main"); return dir; }
function commit(dir) { writeFileSync(join(dir, "a.txt"), "a"); git(dir, "add", "a.txt"); git(dir, "commit", "-q", "-m", "init"); }

test("a repository with a commit runs the pipeline on its branch", (t) => {
  const dir = repo(temp(t)); commit(dir);
  assert.deepEqual(implementationTarget(dir), { mode: "pipeline", branch: "main" });
  assert.equal(targetNotice(implementationTarget(dir)), null);
});

test("a folder that is not a repository falls back to the main agent and names the repositories inside it", (t) => {
  const dir = temp(t);
  commit(repo(join(dir, "server"))); repo(join(dir, "tool")); mkdirSync(join(dir, "plain")); mkdirSync(join(dir, ".hidden"));
  const target = implementationTarget(dir);
  assert.equal(target.mode, "main");
  assert.match(target.reason, /outside a Git repository/);
  assert.deepEqual(target.repositories, ["server", "tool"]);
  const notice = targetNotice(target);
  assert.match(notice, /main agent works in the main workspace[\s\S]*without subagents/);
  assert.match(notice, /server, tool/);
  assert.match(notice, /Open the repository itself as a project/);
});

test("a repository without commits, and a detached HEAD, are named", (t) => {
  const dir = repo(temp(t));
  const unborn = implementationTarget(dir);
  assert.equal(unborn.mode, "main");
  assert.match(unborn.reason, /has no commits/);
  assert.equal(unborn.repositories, undefined);
  commit(dir); git(dir, "checkout", "-q", "--detach");
  const detached = implementationTarget(dir);
  assert.equal(detached.mode, "detached");
  assert.match(targetNotice(detached), /Detached HEAD/);
});

test("specWaves groups specs by dependency depth", () => {
  const spec = (id, ...dependsOn) => ({ id, dependsOn });
  assert.deepEqual(specWaves([spec("a"), spec("b"), spec("c", "a", "b"), spec("d", "c")]), [["a", "b"], ["c"], ["d"]]);
  assert.deepEqual(specWaves([spec("a"), spec("b", "a"), spec("c", "b")]), [["a"], ["b"], ["c"]], "a chain has nothing to run together");
  assert.deepEqual(specWaves([]), []);
  assert.deepEqual(specWaves([spec("a", "missing")]), [["a"]], "an unknown dependency does not block");
  assert.deepEqual(specWaves([spec("a", "b"), spec("b", "a")]), [["a", "b"]], "a cycle ends instead of looping");
});

test("the modules the task tab imports stay free of Node-only imports (the browser bundle cannot load them)", async () => {
  const { readFileSync } = await import("node:fs");
  for (const file of ["dev-tasks-implementation-notice.ts", "dev-tasks-parallel.ts"]) {
    assert.doesNotMatch(readFileSync(new URL(`./${file}`, import.meta.url), "utf8"), /from "node:|require\(/, file);
  }
  const tab = readFileSync(new URL("../components/DevTasksTab.tsx", import.meta.url), "utf8");
  assert.ok(!tab.includes('from "@/lib/dev-tasks-implementation"'), "the git-running module is server only");
});
