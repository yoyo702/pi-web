/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const { createConnection, isIP } = require("node:net");
const { homedir } = require("node:os");
const { join } = require("node:path");

// Optional per-user host socket. Never mount the tailscaled control socket in the app.
function lookupPath(address, socketPath = join(homedir(), ".pi-web", "network-path.sock")) {
  const ip = (address || "").replace(/^::ffff:/, "");
  if (!isIP(ip) || !/^(100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|fd7a:115c:a1e0:)/i.test(ip)) {
    return Promise.resolve({ path: "unknown", reason: "not-tailnet" });
  }
  return new Promise(resolve => {
    const socket = createConnection(socketPath);
    const timer = setTimeout(() => socket.destroy(), 1600);
    let answer = "";
    socket.on("connect", () => socket.write(ip + "\n"));
    socket.on("data", chunk => {
      answer += chunk;
      if (answer.length > 32) socket.destroy();
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      clearTimeout(timer);
      const path = answer.trim();
      resolve(["direct", "derp", "peer-relay"].includes(path) ? { path }
        : { path: "unknown", reason: path === "unknown" ? "inactive" : "unavailable" });
    });
  });
}
module.exports = { lookupPath };
