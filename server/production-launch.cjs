/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { serverNodeArgs } = require("./node-options.cjs");
const { ensureCertificate, lanAddresses, localPassword } = require("./https-setup.cjs");
const { useBuild } = require("./production-build.cjs");

const PRODUCT_NAME = "TianForge";
const HUB_NAME = "TianForge Hub";
const DEFAULT_PORT = "30141";
const HUB_PORT = "30140";
const PRODUCTION_HEAP_MB = 4096;

/** macOS names a process after its executable file, so a server runs from a copy of Node with the product's name. */
function namedNode({ name = PRODUCT_NAME, node = process.execPath, dir = path.join(os.homedir(), ".pi-web", name === PRODUCT_NAME ? "runtime" : "runtime-hub"), platform = process.platform } = {}) {
  if (platform !== "darwin") return node;
  try {
    const source = fs.realpathSync(node);
    const target = path.join(dir, "bin", name);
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

function prepareHttps(root, port) {
  const ips = lanAddresses();
  const certificate = ensureCertificate(root, ips);
  console.log("Addresses:");
  for (const ip of ["127.0.0.1", ...ips]) console.log(`  https://${ip}:${port}`);
  return certificate;
}

/** Starts the HTTPS server from the build in `distDir` and ends with it. */
function launchProduction(root, distDir, { port = process.env.PORT || DEFAULT_PORT, supervised = false, dev = false } = {}) {
  const { cert, key } = prepareHttps(root, port);
  const password = localPassword();
  const child = spawn(namedNode(), [...serverNodeArgs(process.env, process.execArgv, dev ? undefined : PRODUCTION_HEAP_MB), path.join(root, "server", "pi-web-server.js"), dev ? "dev" : "start", "-H", "0.0.0.0", "-p", port, ...(supervised ? ["--supervised-dev"] : [])], {
    cwd: root, stdio: "inherit",
    env: { ...process.env, PI_WEB_PASSWORD: password, PI_WEB_HTTPS_CERT: cert, PI_WEB_HTTPS_KEY: key, PI_WEB_NEXT_DIST_DIR: distDir },
  });
  endWith(child, root, dev ? null : distDir);
}

/** mkcert's root certificate, which signs this computer's TianForge. Its server certificate is renewed with every new network address. */
function localAuthority(home = os.homedir()) {
  const directory = process.env.CAROOT || (process.platform === "darwin" ? path.join(home, "Library", "Application Support", "mkcert") : path.join(process.env.XDG_DATA_HOME || path.join(home, ".local", "share"), "mkcert"));
  const file = path.join(directory, "rootCA.pem");
  return fs.existsSync(file) ? file : null;
}

/** Starts the hub (server/hub/hub-server.cjs), reached like TianForge: from the local network, over HTTPS and with the same password unless it has its own. `args` can change port and host. */
function launchHub(root, distDir, { port = HUB_PORT, args = [], dev = false } = {}) {
  const { cert, key } = prepareHttps(root, port);
  const authority = process.env.NODE_EXTRA_CA_CERTS || localAuthority();
  const child = spawn(namedNode({ name: HUB_NAME }), [path.join(root, "server", "hub", "hub-server.cjs"), dev ? "dev" : "start", "-H", "0.0.0.0", "-p", port, ...args], {
    cwd: root, stdio: "inherit",
    env: { ...process.env, PI_WEB_HUB_PASSWORD: process.env.PI_WEB_HUB_PASSWORD || localPassword(), PI_WEB_HTTPS_CERT: cert, PI_WEB_HTTPS_KEY: key, PI_WEB_NEXT_DIST_DIR: distDir, ...(authority && { NODE_EXTRA_CA_CERTS: authority }) },
  });
  endWith(child, root, dev ? null : distDir);
}

function endWith(child, root, distDir) {
  if (distDir) useBuild(root, distDir);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => { if (child.exitCode === null && child.signalCode === null) child.kill(signal); });
  child.on("error", (error) => { console.error(`TianForge could not start: ${error.message}`); process.exit(1); });
  child.on("exit", (code, signal) => process.exit(code ?? 128 + (os.constants.signals[signal] || 1)));
}

module.exports = { DEFAULT_PORT, HUB_NAME, HUB_PORT, PRODUCT_NAME, launchHub, launchProduction, namedNode };
