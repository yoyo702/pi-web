#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
// What launchd runs, see service.cjs. Never builds: a build that fails would be repeated without end.
const fs = require("node:fs");
const path = require("node:path");
const { currentBuild } = require("./production-build.cjs");
const { launchProduction } = require("./production-launch.cjs");
const { loginEnvironment, servicePaths, trimLog } = require("./service.cjs");

const root = path.resolve(__dirname, "..");
try { trimLog(servicePaths().log); } catch (error) { console.warn(`The log could not be shortened: ${error.message}`); }
console.log(`\n[${new Date().toISOString()}] TianForge service is starting`);
// launchd knows neither the user's PATH nor the variables that models and agents use.
Object.assign(process.env, loginEnvironment());
const build = currentBuild(root);
if (!build || !fs.existsSync(path.join(root, build.distDir))) {
  console.error("There is no production build. Run `tianforge restart`.");
  // Success, so that launchd does not try again.
  process.exit(0);
}
launchProduction(root, build.distDir);
