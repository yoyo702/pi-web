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
const HELP = `Usage: tianforge <command>          this computer's TianForge
       tianforge hub <command>      the hub: this and other computers in one page

  pair        Pair this machine with a hub by QR code [--address https://machine:30141]
  status      Whether it runs, its process, memory and address
  logs        Follow the log
  restart     Restart, after building changed code
  stop        Stop until the next login or start
  start       Start again
  install     Start at login and in the background; the hub also connects this computer
  uninstall   No longer start at login
  run         Run in this terminal instead; the hub takes -p port and -H host

Stopping TianForge ends its agents and terminals, so it asks first; --force does not ask.
Stopping the hub ends nothing.`;

function assertPortFree(port) {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", (error) => reject(error.code === "EADDRINUSE" ? new Error(`Port ${port} is in use. Stop the server that runs there first.`) : error));
    probe.listen(Number(port), "0.0.0.0", () => probe.close(resolve));
  });
}

async function main(words) {
  const isHub = words[0] === "hub";
  const [command = "help", ...args] = isHub ? words.slice(1) : words;
  const { COMMANDS, hubPaths, runService, servicePaths } = require("../server/service.cjs");
  const service = isHub ? hubPaths() : servicePaths();
  if (!isHub && command === "pair") return require("../server/pair-cli.cjs").pair(service, args);
  if (COMMANDS.has(command)) return runService(command, args, root, service);
  if (command === "run") {
    const { launchHub, launchProduction } = require("../server/production-launch.cjs");
    const { ensureProductionBuild } = require("../server/production-build.cjs");
    // The hub has its own message, as it can get another port.
    if (!isHub) await assertPortFree(service.port);
    const { distDir } = ensureProductionBuild(root);
    return isHub ? launchHub(root, distDir, { port: service.port, args }) : launchProduction(root, distDir);
  }
  console.log(HELP);
  if (!["help", "--help", "-h"].includes(command)) process.exitCode = 1;
}

main(process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = 1; });
