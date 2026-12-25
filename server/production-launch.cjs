/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { serverNodeArgs } = require("./node-options.cjs");
const { ensureCertificate, lanAddresses, localPassword } = require("./https-setup.cjs");

const PRODUCT_NAME = "TianForge";
const DEFAULT_PORT = "30141";
const PRODUCTION_HEAP_MB = 4096;

/** macOS names a process after its executable file, so the server runs from a copy of Node with the product's name. */
function namedNode({ node = process.execPath, dir = path.join(os.homedir(), ".pi-web", "runtime"), platform = process.platform } = {}) {
  if (platform !== "darwin") return node;
  try {
    const source = fs.realpathSync(node);
    const target = path.join(dir, "bin", PRODUCT_NAME);
    if (source === target) return target;
    const lib = path.join(dir, "lib");
    const sourceLib = path.resolve(path.dirname(source), "..", "lib");
    const { size, mtimeMs } = fs.statSync(source);
    const version = JSON.stringify({ source, size, mtimeMs });
    const versionFile = path.join(dir, "node.json");
    let copied = null;
    try { copied = fs.readFileSync(versionFile, "utf8"); } catch { /* not copied yet */ }
    if (copied === version && fs.existsSync(target)) return target;
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    // Renamed into place: a server may still run from the former copy.
    fs.copyFileSync(source, `${target}.new`, fs.constants.COPYFILE_FICLONE);
    fs.chmodSync(`${target}.new`, 0o755);
    // Homebrew's node loads ../lib/libnode.
    fs.rmSync(lib, { force: true });
    fs.symlinkSync(sourceLib, lib);
    fs.renameSync(`${target}.new`, target);
    fs.writeFileSync(versionFile, version);
    return target;
  } catch (error) {
    console.warn(`The process will be called node: ${error.message}`);
    return node;
  }
}

/** Starts the HTTPS server from the build in `distDir` and ends with it. */
function launchProduction(root, distDir, { port = process.env.PORT || DEFAULT_PORT } = {}) {
  const ips = lanAddresses();
  const { cert, key } = ensureCertificate(root, ips);
  const password = localPassword();
  console.log("TianForge addresses:");
  for (const ip of ["127.0.0.1", ...ips]) console.log(`  https://${ip}:${port}`);
  const child = spawn(namedNode(), [...serverNodeArgs(process.env, process.execArgv, PRODUCTION_HEAP_MB), path.join(root, "server", "pi-web-server.js"), "start", "-H", "0.0.0.0", "-p", port], {
    cwd: root, stdio: "inherit",
    env: { ...process.env, PI_WEB_PASSWORD: password, PI_WEB_HTTPS_CERT: cert, PI_WEB_HTTPS_KEY: key, PI_WEB_NEXT_DIST_DIR: distDir },
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => { if (child.exitCode === null && child.signalCode === null) child.kill(signal); });
  child.on("error", (error) => { console.error(`TianForge could not start: ${error.message}`); process.exit(1); });
  child.on("exit", (code, signal) => process.exit(code ?? 128 + (os.constants.signals[signal] || 1)));
}

module.exports = { DEFAULT_PORT, PRODUCT_NAME, launchProduction, namedNode };
