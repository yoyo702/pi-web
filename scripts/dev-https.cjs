#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const path = require("node:path");
const { spawn } = require("node:child_process");
const { serverNodeArgs } = require("../server/node-options.cjs");
const { ensureCertificate, lanAddresses, localPassword } = require("../server/https-setup.cjs");

const root = path.resolve(__dirname, "..");
const ips = lanAddresses();
if (!ips.length) throw new Error("No LAN IPv4 address was found");
const { cert, key } = ensureCertificate(root, ips);
const password = localPassword();
console.log("TianForge pi LAN addresses:");
for (const ip of ips) console.log(`  https://${ip}:30141`);
const child = spawn(process.execPath, [...serverNodeArgs(), "server/pi-web-server.js", "dev", "-H", "0.0.0.0", "-p", "30141"], { cwd: root, stdio: "inherit", env: { ...process.env, PI_WEB_PASSWORD: password, PI_WEB_HTTPS_CERT: cert, PI_WEB_HTTPS_KEY: key } });
child.on("exit", (code) => process.exit(code ?? 0));
