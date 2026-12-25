#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const net = require("node:net");
const path = require("node:path");
const { getUnsupportedNodeVersionMessage, isNodeVersionSupported } = require("./node-version");

if (!isNodeVersionSupported(process.versions.node)) {
  console.error(getUnsupportedNodeVersionMessage(process.versions.node));
  process.exit(1);
}

const root = path.resolve(__dirname, "..");
const HELP = `Usage: tianforge <command>

  status      Whether it runs, its process, memory and address
  logs        Follow the log
  restart     Restart, after building changed code
  stop        Stop until the next login or start
  start       Start again
  install     Start at login and in the background
  uninstall   No longer start at login
  run         Run in this terminal instead
  hub         Run the hub for several machines in this terminal; -p port, -H host

restart, stop and uninstall ask before they end running work; --force does not ask.`;

function assertPortFree(port) {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", (error) => reject(error.code === "EADDRINUSE" ? new Error(`Port ${port} is in use. Stop the server that runs there first.`) : error));
    probe.listen(Number(port), "0.0.0.0", () => probe.close(resolve));
  });
}

async function main([command = "help", ...args]) {
  const { COMMANDS, runService } = require("../server/service.cjs");
  if (COMMANDS.has(command)) return runService(command, args, root);
  if (command === "hub") {
    const { launchHub } = require("../server/production-launch.cjs");
    const { ensureProductionBuild } = require("../server/production-build.cjs");
    if (!process.env.PI_WEB_HUB_PASSWORD) throw new Error("PI_WEB_HUB_PASSWORD must be set to start the hub.");
    return launchHub(root, ensureProductionBuild(root).distDir, args);
  }
  if (command === "run") {
    const { DEFAULT_PORT, launchProduction } = require("../server/production-launch.cjs");
    const { ensureProductionBuild } = require("../server/production-build.cjs");
    await assertPortFree(process.env.PORT || DEFAULT_PORT);
    return launchProduction(root, ensureProductionBuild(root).distDir);
  }
  console.log(HELP);
  if (!["help", "--help", "-h"].includes(command)) process.exitCode = 1;
}

main(process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = 1; });
