/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const https = require("node:https");
const { createCertificate } = require("../hub/fixtures/fake-machine.cjs");

test("pair CLI shows a scannable ticket, requires matching input, then signs out", { timeout: 18000 }, async t => {
  process.env.PI_WEB_PASSWORD = "test-only";
  const api = require("../hub-link-api.cjs");
  const { handleAuthRequest } = require("../auth-http.cjs");
  let signedOut = false;
  const server = https.createServer(createCertificate(), (req, res) => {
    const url = new URL(req.url, "https://localhost");
    if (url.pathname === "/api/auth/logout") signedOut = true;
    if (api.isPath(url.pathname)) return api.handle(req, res, url);
    return handleAuthRequest(req, res, url);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  const child = spawn(process.execPath, ["-e", `
    process.stdin.isTTY = process.stdout.isTTY = true;
    process.argv = ["node", "tianforge", "pair", "--address", "https://machine.example.com:30141"];
    require("./bin/tianforge.js");
  `], { env: { PI_WEB_PASSWORD: "test-only", PORT: String(port) } });
  t.after(() => child.kill());
  const exit = once(child, "exit");
  let output = "";
  child.stdout.on("data", bytes => { output += bytes; });
  child.stderr.on("data", bytes => process.stderr.write(bytes));
  const wait = async predicate => {
    for (let i = 0; i < 100; i++) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    assert.fail("CLI did not reach expected step");
  };
  await wait(() => output.includes("#token=pair_"));
  const token = /#token=([\w-]+)/.exec(output)[1];
  const redeem = () => new Promise((resolve, reject) => {
    const req = https.request({ host: "127.0.0.1", port, path: "/api/hub-link/redeem", method: "POST", rejectUnauthorized: false,
      headers: { "content-type": "application/json" } }, res => {
      let text = "";
      res.on("data", bytes => { text += bytes; }).on("end", () => resolve(JSON.parse(text)));
    });
    req.on("error", reject).end(JSON.stringify({ token, proof: "x".repeat(43), hubName: "testing" }));
  });
  const { pending } = await redeem();
  assert.match(pending, /^\d{6}$/);
  await wait(() => output.includes("Enter cancels"));
  assert.ok(output.includes(pending));
  child.stdin.write(pending + "\n");
  await wait(() => output.includes("Approved."));
  assert.ok((await redeem()).grantId);
  assert.equal((await exit)[0], 0);
  assert.ok(signedOut && output.includes("Hub authorized."));
});
