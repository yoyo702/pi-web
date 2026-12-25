/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { serverNodeArgs } = require("../node-options.cjs");
const { buildEnvironment, currentBuild, ensureProductionBuild, useBuild } = require("../production-build.cjs");
const { namedNode } = require("../production-launch.cjs");
const { hubPaths, linkCommand, loginEnvironment, openWork, serviceDefinition, servicePaths, stableNode, trimLog } = require("../service.cjs");

const modulePath = require.resolve("../child-environment.cjs");

/** Starts a "server" that sets NODE_ENV as Next does, and returns what its children see. */
function childEnvironments(env) {
  const script = `
    const { spawn, execFile } = require("node:child_process");
    const { install, isServerOnly } = require(${JSON.stringify(modulePath)});
    install(); install();
    process.env.NODE_ENV ||= "production";
    process.env.NEXT_DEPLOYMENT_ID = "";
    const show = ["-e", "console.log(JSON.stringify(process.env))"];
    let output = "";
    const child = spawn(process.execPath, show, { env: { ...process.env, KEPT: "a=b" } });
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.on("close", () => execFile(process.execPath, show, (_error, stdout) => console.log(JSON.stringify({
      spawn: JSON.parse(output), execFile: JSON.parse(stdout), own: process.env.NODE_ENV, terminalHides: isServerOnly("NODE_ENV") }))));`;
  const base = { ...process.env };
  delete base.NODE_ENV;
  const result = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", env: { ...base, PI_WEB_NEXT_DIST_DIR: ".next-prod", ...env } });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("commands started by a production server do not get its settings", () => {
  const seen = childEnvironments({});
  for (const env of [seen.spawn, seen.execFile]) {
    for (const name of ["NODE_ENV", "NEXT_DEPLOYMENT_ID", "PI_WEB_NEXT_DIST_DIR"]) assert.equal(name in env, false, name);
    assert.equal(env.PATH, process.env.PATH);
  }
  assert.equal(seen.spawn.KEPT, "a=b");
  assert.equal(seen.own, "production");
  assert.equal(seen.terminalHides, true);
});

test("a NODE_ENV the server was started with is passed on", () => {
  const seen = childEnvironments({ NODE_ENV: "test" });
  assert.equal(seen.spawn.NODE_ENV, "test");
  assert.equal(seen.terminalHides, false);
});

function temporaryDirectory(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tianforge-")));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("a changed source is built beside the build in use, which a failure leaves in place", (t) => {
  const root = temporaryDirectory(t);
  t.mock.method(console, "log", () => {});
  fs.mkdirSync(path.join(root, "app"));
  const page = path.join(root, "app", "page.tsx");
  fs.writeFileSync(page, "one");
  const built = [];
  const build = (_root, distDir) => {
    built.push(distDir);
    fs.mkdirSync(path.join(root, distDir), { recursive: true });
    fs.writeFileSync(path.join(root, distDir, "BUILD_ID"), "id");
    return true;
  };
  assert.equal(currentBuild(root), null);
  assert.equal(ensureProductionBuild(root, build).distDir, ".next-prod/a");
  fs.writeFileSync(path.join(root, "app", "page.test.mjs"), "a test");
  assert.equal(ensureProductionBuild(root, build).distDir, ".next-prod/a");
  fs.writeFileSync(page, "two");
  assert.throws(() => ensureProductionBuild(root, () => false), /build failed/);
  assert.equal(currentBuild(root).distDir, ".next-prod/a");
  assert.equal(ensureProductionBuild(root, build).distDir, ".next-prod/b");
  // One is still served, and one was until its process was killed.
  useBuild(root, ".next-prod/a");
  fs.mkdirSync(path.join(root, ".next-prod", "c.users"));
  fs.writeFileSync(path.join(root, ".next-prod", "c.users", "99999999"), "");
  fs.writeFileSync(page, "three");
  assert.equal(ensureProductionBuild(root, build).distDir, ".next-prod/c");
  useBuild(root, ".next-prod/b");
  fs.writeFileSync(page, "four");
  assert.throws(() => ensureProductionBuild(root, build), /in use/);
  assert.deepEqual(built, [".next-prod/a", ".next-prod/b", ".next-prod/c"]);
});

test("an installed package serves the build it came with", (t) => {
  assert.equal(ensureProductionBuild(temporaryDirectory(t), () => assert.fail("built")).distDir, ".next");
});

test("the build does not see keys", () => {
  assert.deepEqual(buildEnvironment({ PATH: "/bin", HTTPS_PROXY: "p", ANTHROPIC_API_KEY: "k", NODE_ENV: "development" }), { PATH: "/bin", HTTPS_PROXY: "p" });
});

test("the server's process has the product's name", { skip: process.platform !== "darwin" }, (t) => {
  const dir = temporaryDirectory(t);
  const node = namedNode({ dir });
  assert.equal(path.basename(node), "TianForge");
  assert.equal(spawnSync(node, ["-p", "process.version"], { encoding: "utf8" }).stdout.trim(), process.version);
  const { ino } = fs.statSync(node);
  assert.equal(namedNode({ dir }), node);
  assert.equal(fs.statSync(node).ino, ino);
  fs.writeFileSync(path.join(dir, "node.json"), "another version");
  namedNode({ dir });
  assert.notEqual(fs.statSync(node).ino, ino);
  assert.equal(namedNode({ dir, platform: "linux" }), process.execPath);
  assert.equal(path.basename(namedNode({ name: "TianForge Hub", dir: temporaryDirectory(t) })), "TianForge Hub");
});

test("launchd starts the service at login and after a crash only", { skip: process.platform !== "darwin" }, (t) => {
  const file = path.join(temporaryDirectory(t), "service.plist");
  const service = servicePaths("30141", "/Users/a & b");
  fs.writeFileSync(file, serviceDefinition("/work/<root>", service, { node: "/opt/homebrew/bin/node", home: "/Users/a & b", userHome: "/Users/a & b" }));
  const definition = JSON.parse(spawnSync("plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" }).stdout);
  assert.equal(definition.Label, "com.tianforge.server");
  assert.deepEqual(definition.ProgramArguments, ["/opt/homebrew/bin/node", "/work/<root>/server/service-run.cjs", "server"]);
  assert.equal(definition.RunAtLoad, true);
  assert.deepEqual(definition.KeepAlive, { SuccessfulExit: false });
  assert.deepEqual(definition.EnvironmentVariables, { PORT: "30141" });
  assert.equal(definition.StandardOutPath, "/Users/a & b/Library/Logs/TianForge/server.log");
  assert.equal(servicePaths("30744", "/h").label, "com.tianforge.server.30744");
  const hub = hubPaths("30140", "/h");
  assert.deepEqual([hub.label, hub.url, hub.log], ["com.tianforge.hub", "https://127.0.0.1:30140", "/h/Library/Logs/TianForge/hub.log"]);
  fs.writeFileSync(file, serviceDefinition("/r", hub));
  assert.equal(JSON.parse(spawnSync("plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" }).stdout).ProgramArguments[2], "hub");
});

test("the service gets what the user's shell sets, whatever that prints", { skip: process.platform === "win32" }, (t) => {
  const shell = path.join(temporaryDirectory(t), "shell");
  fs.writeFileSync(shell, '#!/bin/sh\necho welcome\nexport MODEL_KEY="a\nb" PORT=1\neval "$2"\necho bye\n', { mode: 0o755 });
  const env = loginEnvironment({ shell });
  assert.equal(env.MODEL_KEY, "a\nb");
  for (const name of ["PORT", "PWD", "SHLVL"]) assert.equal(name in env, false, name);
  t.mock.method(console, "warn", () => {});
  assert.deepEqual(loginEnvironment({ shell: "/bin/false" }), {});
});

test("the service uses the path to Node that outlives an update", (t) => {
  const directory = temporaryDirectory(t);
  fs.symlinkSync(process.execPath, path.join(directory, "node"));
  assert.equal(stableNode(process.execPath, `/nowhere${path.delimiter}${directory}`), path.join(directory, "node"));
  assert.equal(stableNode(process.execPath, "/nowhere"), process.execPath);
});

test("the tianforge command never replaces something else", (t) => {
  const home = temporaryDirectory(t);
  const bin = path.join(home, ".local", "bin");
  assert.equal(linkCommand("/repo", home, "/bin"), null);
  assert.equal(linkCommand("/old", home, bin), path.join(bin, "tianforge"));
  linkCommand("/repo", home, bin);
  assert.equal(fs.readlinkSync(path.join(bin, "tianforge")), "/repo/bin/tianforge.js");
  fs.rmSync(path.join(bin, "tianforge"));
  fs.writeFileSync(path.join(bin, "tianforge"), "mine");
  assert.equal(linkCommand("/repo", home, bin), null);
  assert.equal(fs.readFileSync(path.join(bin, "tianforge"), "utf8"), "mine");
});

test("names the work that stopping would end", () => {
  assert.equal(openWork([{ type: "running", runningSessionIds: [] }, { type: "terminals", terminals: [{ state: "exited" }] }]), "");
  assert.equal(openWork([
    { type: "running", runningSessionIds: ["a"] },
    { type: "terminals", terminals: [{ state: "running" }] },
    { type: "claude_runtimes", runtimes: [{ state: "approval" }, { state: "idle" }] },
  ]), "2 running agent tasks and 1 open terminal");
});

test("a long log is emptied in place and kept once", (t) => {
  const log = path.join(temporaryDirectory(t), "server.log");
  trimLog(log, 3);
  fs.writeFileSync(log, "abcd");
  trimLog(log, 4);
  assert.equal(fs.readFileSync(log, "utf8"), "abcd");
  trimLog(log, 3);
  assert.equal(fs.readFileSync(log, "utf8"), "");
  assert.equal(fs.readFileSync(`${log}.1`, "utf8"), "abcd");
});

test("the heap limit can be lowered by a launcher but not over the user's own", () => {
  assert.deepEqual(serverNodeArgs({}, [], 4096), ["--expose-gc", "--max-old-space-size=4096"]);
  assert.deepEqual(serverNodeArgs({}, []), ["--expose-gc", "--max-old-space-size=8192"]);
  assert.deepEqual(serverNodeArgs({ NODE_OPTIONS: "--max-old-space-size=2048" }, [], 4096), ["--expose-gc"]);
});
