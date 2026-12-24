"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

const assert = require("node:assert/strict");
const { once } = require("node:events");
const http = require("node:http");
const net = require("node:net");
const test = require("node:test");

process.env.PI_WEB_PASSWORD = "hub-password";
const auth = require("../auth.cjs");
const { createHubApi } = require("./api.cjs");

/** The event stream with a status the test drives, and a browser that is connected but reads nothing. */
async function useStalledBrowser(t) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const listeners = new Set();
  const status = {
    viewers: 0,
    state: () => ({ machines: [], bar: [] }),
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    viewerJoined() { let joined = true; status.viewers += 1; return () => { if (joined) status.viewers -= 1; joined = false; }; },
  };
  const api = createHubApi({ store: null, status, ports: null });
  const server = http.createServer((req, res) => { server.emit("answer", res); void api.handle(req, res, "/api/hub/events"); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const req = { headers: { cookie: `${auth.COOKIE_NAME}=${encodeURIComponent(auth.createSession().token)}` } };
  const browser = net.connect(server.address().port, "127.0.0.1").on("error", () => {});
  t.after(() => browser.destroy());
  browser.pause();
  browser.write(`GET /api/hub/events HTTP/1.1\r\nHost: hub\r\nCookie: ${req.headers.cookie}\r\n\r\n`);
  const [res] = await once(server, "answer");
  const change = (size) => { for (const listener of [...listeners]) listener({ machines: [], bar: [], filler: "x".repeat(size) }); };
  // Until the system takes no more, but Node still says it is ready for more.
  while (!res.socket.writableLength) { change(8 * 1024); await new Promise((resolve) => setImmediate(resolve)); }
  assert.equal(res.writableNeedDrain, false);
  return { status, listeners, res, browser, change, expire: () => auth.revokeSessionFromRequest(req) };
}

test("an expired sign-in ends the stream of a browser that reads nothing, and only that", async (t) => {
  const { status, listeners, res, change, expire } = await useStalledBrowser(t);
  t.mock.timers.tick(30_000);
  assert.equal(res.writableEnded || res.destroyed, false);
  expire();
  const over = once(res, "close");
  t.mock.timers.tick(30_000);
  // An error nobody listens to would end the hub, and here the test.
  change(1024);
  await over;
  assert.deepEqual([listeners.size, status.viewers], [0, 0]);
});

test("a stream that fails is given up, not the hub", async (t) => {
  const { status, listeners, res, change } = await useStalledBrowser(t);
  res.end();
  change(1024);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([listeners.size, status.viewers], [0, 0]);
});
