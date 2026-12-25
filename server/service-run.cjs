#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
// What launchd runs, see service.cjs. Never builds: a build that fails would be repeated without end.
const fs = require("node:fs");
const path = require("node:path");
const { currentBuild } = require("./production-build.cjs");
const { launchHub, launchProduction } = require("./production-launch.cjs");
const { hubPaths, loginEnvironment, servicePaths, trimLog } = require("./service.cjs");

const root = path.resolve(__dirname, "..");
const isHub = process.argv[2] === "hub";
const service = isHub ? hubPaths() : servicePaths();
try { trimLog(service.log); } catch (error) { console.warn(`The log could not be shortened: ${error.message}`); }
console.log(`\n[${new Date().toISOString()}] ${service.name} is starting`);
// launchd knows neither the user's PATH nor the variables that models and agents use.
const environment = loginEnvironment();
// The hub runs neither, and only needs the tools for its certificate.
Object.assign(process.env, isHub ? { PATH: environment.PATH ?? process.env.PATH } : environment);
const build = currentBuild(root);
if (!build || !fs.existsSync(path.join(root, build.distDir))) {
  console.error(`There is no production build. Run \`${service.command} restart\`.`);
  // Success, so that launchd does not try again.
  process.exit(0);
}
if (isHub) launchHub(root, build.distDir, { port: service.port });
else launchProduction(root, build.distDir);
