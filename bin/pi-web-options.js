"use strict";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { parseArgs } = require("util");

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);

function isEnabled(value) {
  return typeof value === "string" && TRUE_VALUES.has(value.trim().toLowerCase());
}

function parseCliArgs(args) {
  return parseArgs({
    args,
    options: {
      port:      { type: "string", short: "p" },
      hostname:  { type: "string", short: "H" },
      "no-open": { type: "boolean" },
    },
    strict: false,
  }).values;
}

function parseLaunchOptions(args = process.argv.slice(2), env = process.env) {
  const cliArgs = parseCliArgs(args);

  return {
    port: cliArgs.port ?? env.PORT ?? "30141",
    hostname: cliArgs.hostname ?? env.PI_WEB_HOSTNAME ?? "127.0.0.1",
    openBrowser: !cliArgs["no-open"] && !isEnabled(env.PI_WEB_NO_OPEN),
  };
}

/** `pi-web hub`. PORT and PI_WEB_HOSTNAME are for a pi-web on the same machine. */
function parseHubOptions(args, env = process.env) {
  const cliArgs = parseCliArgs(args);

  return {
    port: cliArgs.port ?? "30140",
    hostname: cliArgs.hostname ?? "127.0.0.1",
    openBrowser: !cliArgs["no-open"] && !isEnabled(env.PI_WEB_NO_OPEN),
  };
}

module.exports = { parseLaunchOptions, parseHubOptions };
