/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { chooseServices } = require("../../start");
const { serviceDefinition, serviceMode, servicePaths, hubPaths } = require("../service.cjs");

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "start-menu-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("menu keeps unselected services intact and requires explicit confirmation", async (t) => {
  const dir = directory(t);
  const server = { ...servicePaths(), plist: path.join(dir, "server.plist") };
  const hub = { ...hubPaths(), plist: path.join(dir, "hub.plist") };
  fs.writeFileSync(server.plist, serviceDefinition(dir, server));
  t.mock.method(console, "log", () => {});
  const select = (...answers) => chooseServices([server, hub], () => answers.shift());
  assert.deepEqual(await select("0", "3"), []);
  assert.deepEqual(await select("1", "q"), []);
  assert.deepEqual(await select("1", "1", ""), []);
  assert.deepEqual(await select("", "bad", "1", "y"), [{ service: { ...hub, mode: "dev" }, command: "install" }]);
  assert.deepEqual(await select("1", "2", "yes"), [
    { service: { ...server, mode: "dev" }, command: "restart" },
    { service: { ...hub, mode: "prod" }, command: "install" },
  ]);
  fs.writeFileSync(hub.plist, serviceDefinition(dir, hub));
  assert.deepEqual(await select("3", "3", "n"), []);
  assert.deepEqual(await select("0", "3", "y"), [{ service: hub, command: "stop" }]);
  assert.deepEqual(await select("3", "3", "y"), [
    { service: server, command: "stop" },
    { service: hub, command: "stop" },
  ]);
});

test("both launch agents remember development and can switch back", (t) => {
  const dir = directory(t);
  for (const service of [servicePaths(), hubPaths()]) {
    const plist = path.join(dir, service.kind + ".plist");
    for (const mode of [undefined, "dev", "prod"]) {
      fs.writeFileSync(plist, serviceDefinition(dir, { ...service, mode }));
      assert.equal(serviceMode({ plist }), mode ?? "prod");
    }
  }
});

test("development agents launch HTTPS with separate caches and no production build", (t) => {
  const dir = directory(t);
  for (const file of ["service-run.cjs", "production-launch.cjs", "node-options.cjs"]) {
    fs.copyFileSync(path.join(__dirname, "..", file), path.join(dir, file));
  }
  fs.writeFileSync(path.join(dir, "service.cjs"), `
    exports.loginEnvironment = () => ({});
    exports.servicePaths = () => ({port: "30141"});
    exports.hubPaths = () => ({port: "30140"});
    exports.trimLog = () => {};
  `);
  fs.writeFileSync(path.join(dir, "production-build.cjs"), "module.exports = {};");
  fs.writeFileSync(path.join(dir, "https-setup.cjs"), `
    exports.lanAddresses = () => [];
    exports.ensureCertificate = () => ({cert:"cert",key:"key"});
    exports.localPassword = () => "test";
  `);
  const stub = path.join(dir, "stub.cjs");
  fs.writeFileSync(stub, `
    Object.defineProperty(process, "platform", {value: "linux"});
    require("node:child_process").spawn = (_, args, {env}) => {
      console.log(JSON.stringify([args.slice(-5), env.PI_WEB_NEXT_DIST_DIR, env.PI_WEB_HTTPS_CERT,
        env.PI_WEB_HTTPS_KEY, process.argv[2] === "hub" ? env.PI_WEB_HUB_PASSWORD : env.PI_WEB_PASSWORD]));
      return new (require("node:events").EventEmitter)();
    };
  `);
  for (const [kind, port, dist] of [["server", "30141", ".next"], ["hub", "30140", ".next-hub"]]) {
    const result = spawnSync(process.execPath, ["--require", stub, "service-run.cjs", kind, "--dev"], {
      cwd: dir, encoding: "utf8", env: { HOME: dir },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout.trim().split("\n").at(-1)),
      [["dev", "-H", "0.0.0.0", "-p", port], dist, "cert", "key", "test"]);
  }
});
