/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");
const { isPiCliInvocation, resolvePiCli } = require("../pi-cli-dispatch.mjs");

test("recognizes Pi subprocess modes without confusing the web server's port arguments", () => {
  for (const mode of ["json", "rpc", "text"]) {
    assert.equal(isPiCliInvocation(["--mode", mode, "-p", "--no-session", "Task: update docs"]), true);
  }
  for (const args of [[], ["dev", "-p", "30141"], ["start", "-H", "0.0.0.0", "--port", "30141"],
    ["-p", "30141"], ["--mode"], ["--mode", "invalid"], ["dev", "--mode", "json"]]) {
    assert.equal(isPiCliInvocation(args), false);
  }
});

test("resolves the CLI declared by the installed SDK instead of the host's argv or global pi", () => {
  const cli = resolvePiCli();
  const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../node_modules/@earendil-works/pi-coding-agent/package.json"), "utf8"));
  assert.equal(cli.endsWith(manifest.bin.pi), true);
  assert.equal(fs.statSync(cli).isFile(), true);
  assert.notEqual(cli, path.resolve(__dirname, "../pi-web-server.js"));
});

test("the failing subagent command reaches the real Pi CLI without loading the web server", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cli-dispatch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const server = path.resolve(__dirname, "../pi-web-server.js");
  const version = JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(resolvePiCli())), "..", "package.json"), "utf8")).version;
  const output = execFileSync(process.execPath, [server, "--mode", "json", "-p", "--no-session", "--version"], {
    cwd: dir, encoding: "utf8", timeout: 20000,
    env: { ...process.env, PI_CODING_AGENT_DIR: path.join(dir, "agent"), NODE_DISABLE_COMPILE_CACHE: "1",
      // If the web path starts, these missing TLS files fail before listen().
      PI_WEB_HTTPS_CERT: path.join(dir, "must-not-load.pem"), PI_WEB_HTTPS_KEY: path.join(dir, "must-not-load-key.pem") },
  });
  assert.equal(output.trim(), version);
  assert.doesNotMatch(output, /memory-pressure|Ready on|ERR_SOCKET_BAD_PORT/);
  assert.equal(fs.existsSync(path.join(dir, ".next")), false);
});

test("dispatch retains PID, args, cwd, stdin/stdout and CLI exit status without an extra child", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cli-lifecycle-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = path.join(dir, "fixture-cli.mjs");
  fs.writeFileSync(cli, `import fs from "node:fs";
console.log(JSON.stringify({ pid: process.pid, argv: process.argv, cwd: process.cwd(), input: fs.readFileSync(0, "utf8") }));
process.exitCode = 7;
`);
  const dispatcher = path.resolve(__dirname, "../pi-cli-dispatch.mjs");
  const harness = path.join(dir, "harness.cjs");
  fs.writeFileSync(harness, `console.log(process.pid); require(${JSON.stringify(dispatcher)}).runPiCli(process.argv, ${JSON.stringify(cli)}).catch(() => { process.exitCode = 1; });`);
  assert.throws(() => execFileSync(process.execPath, [harness, "--mode", "json", "-p", "--no-session", "Task: punctuation ' $() \nkept"], {
    cwd: dir, input: "stdin preserved", encoding: "utf8", timeout: 5000,
  }), (error) => {
    assert.equal(error.status, 7);
    const [pid, result] = error.stdout.trim().split("\n");
    const actual = JSON.parse(result);
    assert.equal(actual.pid, Number(pid));
    assert.equal(actual.argv[1], cli);
    assert.deepEqual(actual.argv.slice(2), ["--mode", "json", "-p", "--no-session", "Task: punctuation ' $() \nkept"]);
    assert.equal(actual.cwd, fs.realpathSync(dir));
    assert.equal(actual.input, "stdin preserved");
    return true;
  });
});
