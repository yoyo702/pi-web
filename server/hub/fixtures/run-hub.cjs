/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

// The hub as its own process with its real entry point, but without Next: pages
// are answered with { next: <url> }, or with the environment a child process
// gets for /hub?env. `/hub?log` prints every URL that reached "Next" so far.
const { execFileSync } = require("node:child_process");
const { main } = require("../hub-server.cjs");

require("./listeners.cjs");
const urls = [];

void main(process.argv.slice(2), {
  nextHandler(req, res) {
    urls.push(`${req.method} ${req.url}`);
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/hub?env") return res.end(JSON.stringify({ own: process.env, child: JSON.parse(execFileSync(process.execPath, ["-p", "JSON.stringify(process.env)"], { encoding: "utf8" })) }));
    if (req.url === "/hub?log") return res.end(JSON.stringify(urls));
    res.end(JSON.stringify({ next: req.url }));
  },
  nextUpgrade(req, socket) {
    socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nhmr");
    return true;
  },
});
