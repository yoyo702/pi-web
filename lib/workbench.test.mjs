import { test } from "node:test";
import assert from "node:assert/strict";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url);
const { gitNext, reviewRemote } = await jiti.import("./git-journey.ts");
const { parsePlan, ready, handoffText, step, builtins } = await jiti.import("./workflow-plan.ts");
const { watchShell, runText } = await jiti.import("./terminal-runs.ts");

test("git prioritizes conflicts and divergence and only accepts supported origins", () => {
  const base = { files: [], branch: "topic", upstream: "origin/topic", ahead: 2 };
  assert.match(gitNext(base), /Push/);
  assert.match(gitNext({ ...base, behind: 2 }), /diverged/);
  assert.match(gitNext({ ...base, files: [{ status: "conflict" }] }), /conflict/);
  assert.deepEqual(reviewRemote("git@github.com:example/demo.git"), { host: "github.com", repo: "example/demo" });
  assert.equal(reviewRemote("https://gitlab.com/example/group/demo.git").repo, "example/group/demo");
  for (const remote of [
    "https://github.com.invalid/a/b",
    "https://gitlab.com/a/../b",
    "file:///repo",
    "https://key@github.com/a/b",
  ])
    assert.equal(reviewRemote(remote), null);
});
test("templates contain no targets, execution state or commands and have bounded acyclic dependencies", () => {
  for (const plan of builtins) assert.deepEqual(parsePlan(plan), plan);
  const base = step("Inspect");
  const parse = (s) => parsePlan({ name: "plan", steps: [s] });
  assert.deepEqual(parse({ ...base, command: "bad", target: "machine", result: "completed" }).steps, [base]);
  for (const change of [
    { after: [0] },
    { retries: 4 },
    { minutes: 0 },
    { when: "failure" },
    { kind: "shell" },
    { text: " " },
    { model: "--flag" },
  ])
    assert.throws(() => parse({ ...base, ...change }));
});
test("workflow gates require every outcome and pass bounded excerpts from dependencies only", () => {
  const s = step("Report", [0, 2]);
  assert.equal(ready(s, ["completed", "completed"]), false);
  assert.equal(ready(s, ["completed", undefined, "completed"]), true);
  assert.equal(ready({ ...s, when: "failure" }, ["failed"]), false);
  assert.equal(ready({ ...s, when: "failure" }, ["failed", undefined, "completed"]), true);
  const text = handoffText(s, ["X".repeat(16000), "private", "report"]);
  assert.ok(text.length < 7100 && !text.includes("private") && text.endsWith("report"));
});
test("terminal markers invalidate output when scrollback is discarded", () => {
  let handler,
    rows,
    n = 1;
  const buffer = { type: "normal", getLine: (i) => ({ translateToString: () => String(i) }) };
  const term = {
    parser: {
      registerOscHandler: (id, fn) => {
        assert.equal(id, 133);
        handler = fn;
        return { dispose() {} };
      },
    },
    buffer: { active: buffer },
    registerMarker: () => ({
      line: n++,
      dispose() {
        this.isDisposed = true;
      },
    }),
  };
  const stop = watchShell(term, (r) => (rows = r));
  handler("C");
  handler("D;2");
  assert.equal(rows[0].code, 2);
  assert.equal(runText(term, rows[0]), "0\n1\n2");
  stop();
  assert.equal(runText(term, rows[0]), "");
});

test(
  "branch review checks the authorized checkout and maps gh and glab responses",
  { skip: process.platform === "win32" },
  async (t) => {
    const { mkdtempSync, realpathSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const { execFileSync } = await import("node:child_process");
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "branch-review-")));
    const oldPath = process.env.PATH,
      cache = globalThis.__piAllowedRootsCache;
    t.after(() => {
      process.env.PATH = oldPath;
      globalThis.__piAllowedRootsCache = cache;
      rmSync(cwd, { recursive: true, force: true });
    });
    const loader = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
    const { POST } = await loader.import("../app/api/git/branch-review/route.ts");
    const git = (...args) => execFileSync("git", args, { cwd });
    git("init", "-q", "-b", "topic");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-m",
      "test",
    );
    const sha = git("rev-parse", "HEAD").toString().trim();
    git("update-ref", "refs/remotes/origin/main", sha);
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git("remote", "add", "origin", "https://github.com/example/sample.git");
    globalThis.__piAllowedRootsCache = { roots: new Set([cwd]), expiresAt: Date.now() + 60000 };
    writeFileSync(
      join(cwd, "gh"),
      `#!/bin/sh
if [ "$1" = api ]; then
 case "$5:$6" in
 GET:*/git/ref/*) echo '{"object":{"sha":"${sha}"}}';;
 POST:*/pulls) echo '{"number":4,"state":"open"}';;
 GET:*/pulls/4) echo '{"state":"open","head":{"ref":"topic","sha":"${sha}","repo":{"full_name":"example/sample"}},"base":{"ref":"main","repo":{"full_name":"example/sample"}}}';;
 PUT:*/merge) echo '{"merged":true}';;
 *) exit 1;;
 esac
 exit
fi
echo '[{"number":2,"headRefName":"topic","isCrossRepository":true},{"number":4,"headRefName":"topic","state":"OPEN","isCrossRepository":false,"mergeable":"MERGEABLE","statusCheckRollup":[{"conclusion":"SUCCESS"}]}]'
`,
      { mode: 0o700 },
    );
    writeFileSync(
      join(cwd, "glab"),
      `#!/bin/sh
case "$4" in
 */merge_requests/7) echo '{"state":"merged","head_pipeline":{"status":"passed"}}';;
 *) echo '[{"iid":7,"source_project_id":1,"target_project_id":1}]';;
esac
`,
      { mode: 0o700 },
    );
    process.env.PATH = cwd + ":" + oldPath;
    const check = (branch = "topic", path = cwd) =>
      POST(
        new Request("http://localhost/api/git/branch-review", {
          method: "POST",
          body: JSON.stringify({ cwd: path, branch, action: "check" }),
        }),
      );
    assert.equal((await check("stale")).status, 409);
    assert.equal((await check("topic", tmpdir())).status, 403);
    const gh = await (await check()).json();
    assert.equal(gh.ci, "SUCCESS");
    assert.equal(gh.url, "https://github.com/example/sample/pull/4");
    const write = (fields) =>
      POST(
        new Request("http://localhost/api/git/branch-review", {
          method: "POST",
          body: JSON.stringify({
            cwd,
            branch: "topic",
            action: "create",
            origin: "https://github.com/example/sample",
            target: "main",
            sha,
            confirm: true,
            draft: "Test",
            ...fields,
          }),
        }),
      );
    assert.equal((await write({ confirm: false })).status, 409);
    assert.equal((await write({ sha: "invalid" })).status, 409);
    assert.equal((await (await write({})).json()).number, 4);
    assert.equal((await write({ action: "merge", number: 4, target: "other" })).status, 409);
    assert.equal((await (await write({ action: "merge", number: 4 })).json()).state, "merged");
    git("remote", "set-url", "origin", "git@gitlab.com:example/group/sample.git");
    const gl = await (await check()).json();
    assert.equal(gl.ci, "passed");
    assert.equal(gl.state, "merged");
  },
);
const { captureOutput, firstConflict } = await jiti.import("./workbench-files.ts");
test("only explicitly enabled outputs record distinct versions up to eight", () => {
  let raw = JSON.stringify([{ path: "a", versions: [] }]);
  const store = {
    getItem: () => raw,
    setItem: (_, v) => {
      raw = v;
    },
  };
  const add = (v) => captureOutput(store, "/work", "a", v);
  add("ignored");
  assert.equal(JSON.parse(raw)[0].versions.length, 0);
  raw = JSON.stringify([{ path: "a", versions: [], automatic: true }]);
  for (let i = 0; i < 10; i++) add(String(i));
  add("9");
  add("x".repeat(80001));
  assert.deepEqual(
    JSON.parse(raw)[0].versions.map((v) => v.text),
    ["9", "8", "7", "6", "5", "4", "3", "2"],
  );
});
test("conflict edits preserve context, skip diff3 ancestors and leave remaining conflicts intact", () => {
  const body = "<<<<<<< ours\nleft\n||||||| base\nold\n=======\nright\n>>>>>>> theirs\n";
  const c = firstConflict("start\n" + body + body);
  assert.equal(c.replace(c.current + c.incoming), "start\nleft\nright\n" + body);
  assert.equal(firstConflict(body.slice(0, 25)), undefined);
  assert.equal(firstConflict("<<<<<<< a\n" + body), undefined);
});
test(
  "real shell output through xterm requires OSC 133 markers for a run",
  { skip: process.platform === "win32" },
  async () => {
    const { createRequire } = await import("node:module");
    const { execFileSync } = await import("node:child_process");
    const { Terminal } = createRequire(import.meta.url)("@xterm/xterm");
    const term = new Terminal();
    let runs = [];
    const dispose = watchShell(term, (next) => (runs = next));
    const send = (command) => new Promise((resolve) => term.write(execFileSync("/bin/sh", ["-c", command]), resolve));
    try {
      await send("printf 'ordinary output\\r\\n'");
      assert.equal(runs.length, 0);
      await send("printf '\\033]133;C\\007'; printf 'marked output\\r\\n'; false; printf '\\033]133;D;%s\\007' \"$?\"");
      assert.equal(runs[0].code, 1);
      assert.match(runText(term, runs[0]), /marked output/);
    } finally {
      dispose();
      term.dispose();
    }
  },
);
