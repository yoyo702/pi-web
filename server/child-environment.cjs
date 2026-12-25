/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const { ChildProcess } = require("node:child_process");

// A production server's own settings. In a command run by an agent they would
// make `npm install` skip devDependencies, or let a build of this repository
// overwrite the one being served.
const SERVER_ONLY = /^(?:NEXT_DEPLOYMENT_ID|PI_WEB_NEXT_DIST_DIR|__NEXT_.*)$/;
const state = global.__piWebChildEnvironment ||= { installed: false, hidesNodeEnv: false };

function isServerOnly(name) {
  return state.installed && (SERVER_ONLY.test(name) || (name === "NODE_ENV" && state.hidesNodeEnv));
}

/** Call before loading Next, which sets NODE_ENV. A NODE_ENV the user started the server with is passed on.
 * Covers spawn, execFile, exec and fork; node-pty takes its environment from terminal-manager.cjs. */
function install() {
  if (state.installed) return;
  state.installed = true;
  state.hidesNodeEnv = process.env.NODE_ENV === undefined;
  const original = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function spawn(options) {
    if (Array.isArray(options?.envPairs)) options.envPairs = options.envPairs.filter((pair) => !isServerOnly(pair.slice(0, pair.indexOf("="))));
    return original.call(this, options);
  };
}

module.exports = { install, isServerOnly };
