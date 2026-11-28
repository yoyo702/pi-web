#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const { spawn } = require("node:child_process");
const { join } = require("node:path");
const { constants } = require("node:os");
const { serverNodeArgs } = require("./node-options.cjs");

const child = spawn(process.execPath, [...serverNodeArgs(), join(__dirname, "pi-web-server.js"), ...process.argv.slice(2)], {
  stdio: "inherit", env: process.env,
});
child.on("error", (error) => { console.error(`Unable to start pi-web: ${error.message}`); process.exitCode = 1; });
child.on("exit", (code, signal) => { process.exitCode = code ?? 128 + (constants.signals[signal] || 1); });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => { if (child.exitCode === null && child.signalCode === null) child.kill(signal); });
}
