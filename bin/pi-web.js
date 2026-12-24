#!/usr/bin/env node
"use strict";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getUnsupportedNodeVersionMessage, isNodeVersionSupported } = require("./node-version");

if (!isNodeVersionSupported(process.versions.node)) {
  console.error(getUnsupportedNodeVersionMessage(process.versions.node));
  process.exit(1);
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { spawn } = require("child_process");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("path");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("fs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { parseLaunchOptions, parseHubOptions } = require("./pi-web-options");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { serverNodeArgs } = require("../server/node-options.cjs");

const pkgDir = path.join(__dirname, "..");
const nextDir = path.join(pkgDir, ".next");

const isHub = process.argv[2] === "hub";
const serverPath = isHub ? path.join(pkgDir, "server", "hub", "hub-server.cjs") : path.join(pkgDir, "server", "pi-web-server.js");
const { port, hostname, openBrowser } = isHub ? parseHubOptions(process.argv.slice(3)) : parseLaunchOptions();
const loopbackHostnames = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

if (!fs.existsSync(nextDir)) {
  console.error("Build artifacts not found. Please report this issue.");
  process.exit(1);
}

// The hub checks its own password, and that it is not open to a network without HTTPS.
if (!isHub && !loopbackHostnames.has(hostname) && !process.env.PI_WEB_PASSWORD) {
  console.error("PI_WEB_PASSWORD must be set when TianForge pi listens on a non-loopback host.");
  process.exit(1);
}
const serverArgs = [...(isHub ? [] : serverNodeArgs()), serverPath, "start", "-p", port, "-H", hostname];

const child = spawn(process.execPath, serverArgs, {
  cwd: pkgDir,
  stdio: ["inherit", "pipe", "inherit"],
  env: { ...process.env },
});
// Only for the server, not for the browser opened below.
delete process.env.PI_WEB_HUB_PASSWORD;
delete process.env.PI_WEB_PASSWORD;

let browserOpened = false;
const isHttps = isHub && process.env.PI_WEB_HTTPS_CERT && process.env.PI_WEB_HTTPS_KEY;
const url = `${isHttps ? "https" : "http"}://${hostname}:${port}`;

child.stdout.on("data", (chunk) => {
  const text = chunk.toString();
  process.stdout.write(text);
  if (openBrowser && !browserOpened && text.includes("Ready")) {
    browserOpened = true;
    const isWindows = process.platform === "win32";
    const isMac = process.platform === "darwin";
    const openCmd = isWindows ? "start" : isMac ? "open" : "xdg-open";
    const opener = spawn(openCmd, [url], {
      shell: isWindows,
      stdio: "ignore",
      detached: true,
    });

    opener.on("error", (error) => {
      console.warn(`Could not open browser automatically: ${error.message}`);
    });

    opener.unref();
  }
});

child.on("exit", (code) => process.exit(code ?? 0));

// Forward termination signals so `kill <launcher>` does not orphan the server
// (which would keep the port, PTYs, and agent sessions alive).
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  });
}
