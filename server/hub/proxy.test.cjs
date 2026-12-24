"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

const assert = require("node:assert/strict");
const http = require("node:http");
const net = require("node:net");
const test = require("node:test");
const { WebSocket } = require("ws");

process.env.PI_WEB_SESSION_COOKIE = "pi_web_hub_session";
process.env.PI_WEB_PASSWORD = "hub-password";
const auth = require("../auth.cjs");
const { startFakeMachine, createCertificate } = require("./fixtures/fake-machine.cjs");
const { createUpstream } = require("./upstream.cjs");
const { createMachineProxy } = require("./proxy.cjs");

const HUB_PORT = 30140;
const HUB_ORIGIN = `http://127.0.0.1:${HUB_PORT}`;
const until = async (condition, ms = 1000) => {
  const deadline = Date.now() + ms;
  while (!condition()) {
    assert.ok(Date.now() < deadline, `not within ${ms} ms: ${condition}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

/** A machine, its proxy port and a signed-in browser. */
async function useHub(t, { certificate, fields, protocol = "http" } = {}) {
  const machine = await startFakeMachine({ certificate });
  t.after(() => machine.close());
  const saved = { id: "m1", name: "dev1", address: machine.address, port: 30151, ...machine.grant, fingerprint: null, plainHttpAccepted: false, ...fields };
  const upstream = createUpstream(saved);
  const proxy = createMachineProxy({ machine: saved, upstream, hubPort: HUB_PORT, protocol, isAllowedHost: (host) => /^(127\.0\.0\.1|hub\.test)(:\d+)?$/.test(host || "") });
  const server = http.createServer(proxy.handle).on("upgrade", proxy.upgrade);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { upstream.destroy(); server.closeAllConnections(); server.close(); });
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  const session = auth.createSession().token;
  const cookie = `pi_web_hub_session=${encodeURIComponent(session)}`;
  /** The request and its response head; the caller reads the body. */
  const open = (method, path, { headers = {}, body } = {}) => {
    const request = http.request({ host: "127.0.0.1", port, method, path, agent: false, headers: { cookie, ...headers } });
    const response = new Promise((resolve, reject) => request.on("response", resolve).on("error", reject));
    response.catch(() => {});
    // Node's client stops listening once it has the answer, even if it is still sending.
    request.on("socket", (socket) => socket.on("error", () => {}));
    if (body !== null) request.end(body);
    return { request, response };
  };
  const call = async (method, path, options) => {
    const response = await open(method, path, options).response;
    const chunks = [];
    for await (const chunk of response) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString("utf8");
    let body = text;
    try { body = JSON.parse(text); } catch { /* text */ }
    return { status: response.statusCode, headers: response.headers, body, text };
  };
  const get = (path, headers) => call("GET", path, { headers });
  const post = (path, body, headers) => call("POST", path, { headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  /** Everything the port answers to these bytes until it closes the connection. */
  const raw = (text, { end = false } = {}) => new Promise((resolve, reject) => {
    let answer = "";
    const socket = net.connect(port, "127.0.0.1", () => { if (end) socket.end(text); else socket.write(text); });
    socket.setEncoding("latin1").on("data", (chunk) => { answer += chunk; }).on("close", () => resolve(answer)).on("error", reject);
  });
  const upgradeRequest = (path, headers = {}) => [`GET ${path} HTTP/1.1`, ...Object.entries({
    Host: `127.0.0.1:${port}`, Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", Cookie: cookie, ...headers,
  }).filter(([, value]) => value !== null).map(([name, value]) => `${name}: ${value}`), "", ""].join("\r\n");
  const upgradeStatus = async (path, headers) => Number(/^HTTP\/1\.1 (\d+)/.exec(await raw(upgradeRequest(path, headers)))[1]);
  const webSocket = (path, headers = {}) => new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: { cookie, origin, ...headers } });
  return { machine, saved, upstream, proxy, server, port, origin, session, cookie, open, call, get, post, raw, upgradeRequest, upgradeStatus, webSocket };
}

const message = (ws) => new Promise((resolve, reject) => ws.once("message", (data) => resolve(data.toString())).once("error", reject));

test("the hub's cookie is its own", () => {
  assert.equal(auth.COOKIE_NAME, "pi_web_hub_session");
  assert.match(auth.cookieValue("t", Date.now(), false), /^pi_web_hub_session=t;/);
});

test("createMachineProxy refuses to run without a Host check", () => {
  assert.throws(() => createMachineProxy({ machine: {}, upstream: {}, hubPort: HUB_PORT, protocol: "http" }), TypeError);
});

test("requests reach the machine as its own, without anything of the hub", async (t) => {
  const { machine, session, cookie, origin, port, call } = await useHub(t);
  const { status, body } = await call("POST", "/api/agent/x?a=1&b=%20", {
    body: "hello",
    headers: {
      origin, referer: `${origin}/?cwd=%2Fx`, cookie: ["theme=dark", cookie, "pi_web_session=h1.stolen", " pi_web_session =x; other=1"],
      connection: "keep-alive, X-Listed, cookie, content-length", "x-listed": "1", "keep-alive": "timeout=5", te: "trailers", "proxy-authorization": "secret", expect: "100-continue",
      "x-forwarded-for": "1.2.3.4", "x-forwarded-host": "evil", "x-forwarded-proto": "https", "x-pi-web-internal": "guess", "X-Pi-Web-Hub-Origin": "https://evil",
      "content-length": 5, "x-kept": "yes", "sec-fetch-site": "same-origin",
    },
  });
  assert.deepEqual([status, body], [200, { method: "POST", url: "/api/agent/x?a=1&b=%20", body: "hello" }]);
  const { headers } = machine.requests[0];
  assert.equal(headers.host, `127.0.0.1:${machine.port}`);
  assert.equal(headers.origin, machine.address);
  assert.equal(headers.referer, `${machine.address}/?cwd=%2Fx`);
  assert.match(headers.cookie, /^theme=dark; other=1; pi_web_session=h1\.[\w-]+$/);
  // As said by the loopback peer, a TLS proxy.
  assert.equal(headers["x-pi-web-hub-origin"], `https://127.0.0.1:${HUB_PORT}`);
  assert.equal(headers["x-kept"], "yes");
  for (const name of ["x-listed", "keep-alive", "te", "proxy-authorization", "expect", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-pi-web-internal"]) assert.equal(name in headers, false, name);
  assert.doesNotMatch(JSON.stringify(machine.requests), new RegExp(`pi_web_hub_session|h1\\.stolen|${port}|${session.slice(0, 20)}`));
});

test("other cookies are kept, a foreign referer is not", async (t) => {
  const { machine, get, cookie } = await useHub(t);
  await get("/api/x", { cookie: `a=1; pi_web_session=old; ${cookie}; b=2;;`, referer: `${HUB_ORIGIN}/hub`, accept: "text/html" });
  const { headers } = machine.requests[0];
  assert.match(headers.cookie, /^a=1; b=2; pi_web_session=h1\.[\w-]+$/);
  assert.equal("referer" in headers, false);
  assert.equal("origin" in headers, false);
  assert.equal(headers["x-pi-web-hub-origin"], HUB_ORIGIN);
});

test("without a hub session only the sign-in state is answered", async (t) => {
  const { machine, get, post, open, upgradeStatus, session, call } = await useHub(t);
  const cookie = "pi_web_session=x; pi_web_hub_session=v1.wrong";
  for (const path of ["/api/sessions", "/api/hub-link/session", "/api/auth/devices"]) assert.equal((await get(path, { cookie })).status, 401, path);
  assert.equal((await post("/", {}, { cookie })).status, 401);
  for (const path of ["/", "/?cwd=%2Fx", "/_next/static/chunks/a.js", "/pair?token=x"]) {
    const { status, headers } = await get(path, { cookie });
    assert.deepEqual([status, headers.location], [303, `${HUB_ORIGIN}/login`], path);
  }
  assert.equal(await upgradeStatus("/api/terminals/t/stream", { Cookie: cookie }), 401);
  assert.deepEqual((await get("/api/auth/session", { cookie })).body, { authenticated: false, passwordRequired: true });
  assert.deepEqual((await get("/api/auth/session")).body, { authenticated: true, passwordRequired: true });
  auth.revokeSessionFromRequest({ headers: { cookie: `pi_web_hub_session=${session}` } });
  assert.equal((await get("/api/sessions")).status, 401);
  assert.equal((await open("HEAD", "/").response).statusCode, 303);
  assert.equal((await call("POST", "/api/auth/session")).status, 405);
  assert.deepEqual([machine.connections, machine.requests.length], [0, 0]);
});

test("an unknown or malformed Host is refused before anything else", async (t) => {
  const { machine, get, upgradeStatus, raw, cookie } = await useHub(t);
  for (const host of ["evil.test", "evil.test:30151", "[::1]x", "127.0.0.1:30151@evil.test", "127.0.0.1/x"]) {
    assert.equal((await get("/api/auth/session", { host })).status, 421, host);
    assert.equal(await upgradeStatus("/api/terminals/t/stream", { Host: host }), 421, host);
  }
  for (const head of ["HTTP/1.0", "HTTP/1.1\r\nHost: \r\nConnection: close"]) assert.match(await raw(`GET / ${head}\r\nCookie: ${cookie}\r\n\r\n`), /^HTTP\/1\.1 421/);
  assert.equal(machine.connections, 0);
});

test("another machine's port cannot send requests or open sockets", async (t) => {
  const { machine, port, get, post, upgradeStatus } = await useHub(t);
  const headers = { Origin: `http://127.0.0.1:${port + 1}`, "Sec-Fetch-Site": "same-site" };
  assert.equal((await post("/api/agent/x", {}, headers)).status, 403);
  assert.equal(await upgradeStatus("/api/terminals/t/stream", headers), 403);
  assert.equal((await get("/api/sessions", headers)).status, 403);
  assert.deepEqual([machine.connections, machine.requests.length], [0, 0]);
});

test("the request's origin decides what may pass", async (t) => {
  const { machine, origin, port, call, upgradeStatus, open } = await useHub(t);
  const status = async (method, headers) => (await call(method, "/api/x", { headers })).status;
  const site = (value, mode) => ({ "sec-fetch-site": value, ...(mode ? { "sec-fetch-mode": mode } : {}) });
  for (const [method, headers] of [
    ["GET", {}], ["GET", site("same-origin")], ["GET", site("none", "navigate")], ["GET", { origin }], ["GET", site("same-site", "navigate")], ["GET", site("cross-site", "navigate")],
    ["POST", {}], ["POST", { origin, ...site("same-origin") }], ["DELETE", { origin }], ["POST", { origin: "null", ...site("same-origin") }], ["PATCH", { referer: `${origin}/` }],
  ]) assert.equal(await status(method, headers), 200, `${method} ${JSON.stringify(headers)}`);
  const accepted = machine.requests.length;
  for (const [method, headers] of [
    ["GET", site("same-site", "cors")], ["GET", site("same-site", "no-cors")], ["GET", site("cross-site")], ["GET", site("same-origin, cross-site")], ["GET", site("anything")],
    ["GET", { origin: "https://evil.test" }], ["GET", { origin: `${origin}, https://evil.test` }], ["GET", { origin: "null" }], ["GET", { origin: HUB_ORIGIN, ...site("same-site", "navigate") }],
    ["GET", { origin: "null", ...site("cross-site", "cors") }], ["HEAD", site("same-site", "navigate")],
    ["POST", site("same-site", "navigate")], ["POST", site("cross-site")], ["POST", { origin: "null" }], ["POST", { referer: `http://127.0.0.1:${port + 1}/` }],
    ["OPTIONS", { origin: HUB_ORIGIN }], ["DELETE", { origin: "nonsense" }],
  ]) assert.equal(await status(method, headers), 403, `${method} ${JSON.stringify(headers)}`);
  assert.equal(await upgradeStatus("/api/terminals/t/stream", { Origin: "null" }), 403);
  assert.equal(await upgradeStatus("/api/terminals/t/stream", site("same-site", "navigate")), 403);
  assert.equal((await open("TRACE", "/").response).statusCode, 405);
  assert.equal(machine.requests.length, accepted);
});

test("without Sec-Fetch headers a read is judged by its Referer, except for opening a page", async (t) => {
  const { machine, origin, port, call } = await useHub(t);
  const status = async (method, headers) => (await call(method, "/api/x", { headers })).status;
  const page = { accept: "text/html,application/xhtml+xml,*/*;q=0.8" };
  const other = `http://127.0.0.1:${port + 1}/`;
  for (const [method, headers] of [
    ["GET", { referer: `${origin}/?cwd=%2Fx` }], ["HEAD", { referer: `${origin}/` }],
    // A page that hides the Referer looks like this too.
    ["GET", { accept: "*/*" }],
    ["GET", page], ["GET", { ...page, referer: `${HUB_ORIGIN}/hub` }], ["GET", { ...page, referer: "https://elsewhere.test/a" }],
    // With them they decide.
    ["GET", { referer: other, "sec-fetch-site": "same-origin" }],
  ]) assert.equal(await status(method, headers), 200, `${method} ${JSON.stringify(headers)}`);
  const accepted = machine.requests.length;
  for (const [method, headers] of [
    ["GET", { referer: other }], ["GET", { accept: "*/*", referer: other }], ["GET", { referer: "https://elsewhere.test/a" }], ["GET", { referer: "nonsense" }],
    ["HEAD", { ...page, referer: other }], ["GET", { ...page, referer: other, "sec-fetch-mode": "no-cors" }],
    ["GET", { ...page, referer: `${origin}/`, "sec-fetch-site": "same-site" }],
  ]) assert.equal(await status(method, headers), 403, `${method} ${JSON.stringify(headers)}`);
  assert.equal(machine.requests.length, accepted);
});

test("paths that belong to the hub are answered here", async (t) => {
  const { machine, get, post, call, upgradeStatus } = await useHub(t);
  for (const path of ["/login", "/login?next=x"]) {
    const { status, headers } = await get(path);
    assert.deepEqual([status, headers.location], [303, `${HUB_ORIGIN}/login`]);
  }
  assert.equal((await post("/login", {})).status, 403);
  assert.equal((await get("/pair?token=x")).status, 404);
  for (const path of ["/api/auth/logout", "/api/auth/login", "/api/hub-link/create", "/api/hub-link/session", "/api/hub-link/grant", "/api/hub-link/status", "/api/hub-link", "/api/hub-link/%73tatus", "/api/%68ub-link/status", "/x/../api/auth/logout", "/x/%2e%2e/api/auth/logout"]) {
    const { status, body } = await post(path, {});
    assert.equal(status, 403, path);
    assert.equal(typeof body.error, "string");
  }
  assert.equal((await get("/api/hub-link/status")).status, 403);
  assert.equal((await call("DELETE", "/api/hub-link/grant")).status, 403);
  assert.equal(await upgradeStatus("/api/hub-link/status"), 403);
  assert.equal(machine.connections, 0);
  // Pi's own provider sign-ins only look alike.
  assert.equal((await post("/api/auth/logout/anthropic", {})).status, 200);
  assert.equal((await get("/api/auth/login/anthropic")).status, 200);
});

test("the hub cannot be signed out of the machine from inside it", async (t) => {
  const { machine, post, call } = await useHub(t);
  const own = await post("/api/auth/devices/revoke", { id: "hub:grant-1" });
  assert.deepEqual([own.status, own.body.error], [409, "Remove this machine from the hub instead."]);
  assert.equal((await call("POST", "/api/auth/devices/revoke", { body: '{"id":"x","\\u0069d":"hub:grant-1"}' })).status, 409);
  assert.equal((await call("POST", "/api/auth/devices/revoke", { body: "{" })).status, 400);
  assert.equal((await post("/api/auth/devices/revoke", { id: "x".repeat(5000) })).status, 400);
  assert.equal(machine.requests.length, 0);
  const other = await post("/api/auth/devices/revoke", { id: "hub:grant-2" });
  assert.deepEqual([other.status, other.body.body], [200, '{"id":"hub:grant-2"}']);
  machine.restart();
  assert.equal((await post("/api/auth/devices/revoke", { id: "hub:grant-2" })).status, 503);
  assert.equal(machine.accepted("POST", "/api/auth/devices/revoke"), 1);
  assert.equal((await post("/api/auth/devices/revoke-others", {})).status, 200);
});

test("a malformed target never leaves the hub, and no target names another host", async (t) => {
  const { machine, raw, cookie, port } = await useHub(t);
  let contacted = 0;
  const other = net.createServer((socket) => { contacted += 1; socket.destroy(); });
  await new Promise((resolve) => other.listen(0, "127.0.0.1", resolve));
  t.after(() => other.close());
  const evil = `127.0.0.1:${other.address().port}`;
  for (const target of [`http://${evil}/api/x`, `http://127.0.0.1:${port}/api/x`, `//${evil}/api/x`, `/\\${evil}/api/x`, `/..//${evil}/api/x`, "*", "api/x", "//", "/%2e//x"]) {
    for (const extra of ["", "Connection: Upgrade\r\nUpgrade: websocket\r\n"]) {
      const answer = await raw(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: ${cookie}\r\n${extra || "Connection: close\r\n"}\r\n`);
      assert.match(answer, /^HTTP\/1\.1 400/, target);
    }
  }
  assert.doesNotMatch(await raw(`CONNECT ${evil} HTTP/1.1\r\nHost: ${evil}\r\n\r\n`), /^HTTP\/1\.1 2/);
  assert.deepEqual([contacted, machine.connections], [0, 0]);
});

test("response headers of the machine that would act on the hub are changed", async (t) => {
  const { machine, get, call, origin } = await useHub(t);
  const reply = (status, headers) => machine.route("/api/r", (req, res) => { res.writeHead(status, headers); res.end(); });
  reply(200, {
    "Set-Cookie": ["pi_web_session=h1.x; Path=/", "a=1; Path=/", " pi_web_hub_session=evil", "=pi_web_hub_session=evil", "pi_web_hub_session"],
    Connection: "X-Listed", "X-Listed": "1", "Keep-Alive": "timeout=99", "Clear-Site-Data": '"*"', "Strict-Transport-Security": "max-age=1", "X-Kept": "yes",
  });
  const { headers } = await get("/api/r");
  assert.deepEqual(headers["set-cookie"], ["a=1; Path=/"]);
  assert.equal(headers["x-kept"], "yes");
  for (const name of ["x-listed", "clear-site-data", "strict-transport-security"]) assert.equal(name in headers, false, name);
  assert.notEqual(headers["keep-alive"], "timeout=99");

  for (const [location, expected] of [
    [`${machine.address}/a?b=1#c`, `${origin}/a?b=1#c`], [`https://127.0.0.1:${machine.port}/a`, `${origin}/a`], [`//127.0.0.1:${machine.port}/a`, `${origin}/a`],
    ["/a", "/a"], ["a", "a"], ["https://elsewhere.test/a", "https://elsewhere.test/a"], ["http://[", "http://["],
  ]) {
    for (const status of [302, 201, 308]) {
      reply(status, { Location: location, "Set-Cookie": "pi_web_session=x" });
      const response = await call("POST", "/api/r");
      assert.deepEqual([response.status, response.headers.location, response.headers["set-cookie"]], [status, expected, undefined]);
    }
  }
});

test("only the hub may frame a machine's pages, whatever else they allow stays", async (t) => {
  const { machine, get } = await useHub(t);
  const allowed = `frame-ancestors 'self' ${HUB_ORIGIN}`;
  for (const [policy, expected] of [
    [null, allowed],
    ["", allowed],
    ["default-src 'none'", `default-src 'none'; ${allowed}`],
    ["sandbox allow-scripts;", `sandbox allow-scripts; ${allowed}`],
    ["default-src 'none'; img-src data:; frame-ancestors 'self'", `default-src 'none'; img-src data:; ${allowed}`],
    ["Frame-Ancestors  'SELF' ; img-src data:", `${allowed}; img-src data:`],
    ["frame-ancestors 'none'; img-src data:", "frame-ancestors 'none'; img-src data:"],
    ["frame-ancestors", "frame-ancestors"],
    ["frame-ancestors https://x.test", "frame-ancestors https://x.test"],
    ["img-src data:, frame-ancestors 'self'", `img-src data:, ${allowed}`],
    ["img-src data:, frame-ancestors 'none'", "img-src data:, frame-ancestors 'none'"],
    [["img-src data:", "script-src 'self'"], `img-src data:, script-src 'self'; ${allowed}`],
  ]) {
    for (const status of [200, 304, 404]) {
      machine.route("/api/p", (req, res) => { res.writeHead(status, policy === null ? {} : { "Content-Security-Policy": policy }); res.end(); });
      assert.equal((await get("/api/p")).headers["content-security-policy"], expected, String(policy));
    }
  }
});

test("the hub's origin follows the browser: behind a local TLS proxy it is https", async (t) => {
  const { machine, get } = await useHub(t);
  await get("/api/x", { host: "hub.test:30151", "x-forwarded-proto": "https" });
  await get("/api/x", { host: "hub.test:30151" });
  assert.deepEqual(machine.requests.map((request) => request.headers["x-pi-web-hub-origin"]), ["https://hub.test:30140", "http://hub.test:30140"]);
  const secure = await useHub(t, { protocol: "https" });
  await secure.get("/api/x", { host: "hub.test:30151" });
  assert.equal(secure.machine.requests[0].headers["x-pi-web-hub-origin"], "https://hub.test:30140");
});

test("a restarted machine: GET retries once, POST is never sent twice", async (t) => {
  const { machine, get, post } = await useHub(t);
  machine.restart(); // forgets sessions
  assert.equal((await get("/api/sessions")).status, 200);
  machine.restart();
  const response = await post("/api/agent/x", { type: "prompt" });
  assert.equal(response.status, 503);
  assert.deepEqual(response.body, { error: "The machine restarted. Try again." });
  assert.equal(machine.accepted("POST", "/api/agent/x"), 0);
  assert.equal(machine.requests.filter((request) => request.method === "POST").length, 1);
  assert.equal((await post("/api/agent/x", { type: "prompt" })).status, 200);
  assert.equal(machine.accepted("POST", "/api/agent/x"), 1);
});

test("simultaneous requests after a restart share one new session", async (t) => {
  const { machine, get, webSocket } = await useHub(t);
  await get("/api/x");
  machine.restart();
  machine.sessionDelayMs = 20;
  const ws = webSocket("/api/terminals/t/stream");
  const answers = await Promise.all([...Array.from({ length: 12 }, () => get("/api/x").then((response) => response.status)), message(ws)]);
  assert.deepEqual(answers, [...Array(12).fill(200), "hello"]);
  assert.equal(machine.sessionRequests.length, 2);
  ws.terminate();
});

test("a machine that keeps answering 401 never signs the browser out", async (t) => {
  const { machine, get, post, call, upgradeStatus } = await useHub(t);
  machine.refuseSessions = true;
  assert.equal((await get("/api/x")).status, 503);
  assert.equal(machine.requests.length, 2);
  assert.match((await get("/", { accept: "text/html" })).text, /^<!doctype html>.*The machine restarted/);
  assert.equal(machine.requests.length, 4);
  assert.equal((await post("/api/x", {})).status, 503);
  assert.equal((await call("DELETE", "/api/x")).status, 503);
  // A GET with a body is not repeated either.
  assert.equal((await call("GET", "/api/x", { body: "x", headers: { "content-length": 1 } })).status, 503);
  assert.equal(machine.requests.length, 7);
  assert.equal(await upgradeStatus("/api/terminals/t/stream"), 503);
  assert.equal(machine.upgrades.length, 2);
});

test("a mutation whose connection broke is reported, not repeated", async (t) => {
  const { machine, get, post, call } = await useHub(t);
  let received = 0;
  machine.route("/api/break", (req) => { received += 1; req.socket.destroy(); });
  // Leaves a kept connection behind.
  await get("/api/x");
  for (const [method, count] of [["POST", 1], ["DELETE", 2]]) {
    const { status, body } = await call(method, "/api/break", { body: "" });
    assert.deepEqual([status, body.code, received], [502, "unreachable", count]);
    assert.match(body.error, /^dev1: .*may have/);
  }
  machine.dropConnections();
  assert.equal((await post("/api/x", {})).status, 200);
  assert.equal(machine.accepted("POST", "/api/x"), 1);
});

test("a mutation the machine answered with a protocol change nobody asked for may have been carried out", async (t) => {
  const { machine, call } = await useHub(t);
  let received = 0;
  machine.route("/api/switch", (req) => { received += 1; req.socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: other\r\n\r\n"); });
  for (const [method, count] of [["POST", 1], ["DELETE", 2]]) {
    const { status, body } = await call(method, "/api/switch", { body: "" });
    assert.deepEqual([status, body.code, received], [502, "unreachable", count]);
    assert.match(body.error, /^dev1: .*may have been carried out/);
  }
  assert.match((await call("GET", "/api/switch")).body.error, /^dev1: The machine cannot be reached/);
});

test("reads survive kept connections the machine has closed", async (t) => {
  const { machine, get } = await useHub(t);
  for (let round = 0; round < 20; round += 1) {
    assert.deepEqual(await Promise.all([1, 2, 3].map(() => get("/api/x").then((response) => response.status))), [200, 200, 200]);
    machine.dropConnections();
  }
});

test("the reason a machine is not available reaches the user without details", async (t) => {
  const { machine, saved, get, post, upgradeStatus } = await useHub(t, { fields: { name: '<b>dev&1"</b>' } });
  machine.sessionAnswer = (req, res) => { res.writeHead(503, { "Content-Type": "application/json" }); res.end('{"error":"x","code":"grants_unavailable"}'); };
  assert.deepEqual([(await get("/api/x")).status, (await get("/api/x")).body.code], [502, "unreachable"]);
  machine.sessionAnswer = null;
  assert.equal((await get("/api/x")).status, 200);
  await machine.close();
  const api = await post("/api/x", {}, { accept: "text/html" });
  assert.deepEqual([api.status, Object.keys(api.body).sort(), api.body.code, api.headers["cache-control"]], [502, ["code", "error"], "unreachable", "no-store"]);
  assert.equal((await get("/api/x", { accept: "application/json" })).body.code, "unreachable");
  assert.equal(await upgradeStatus("/api/terminals/t/stream"), 502);
  for (const headers of [{ "sec-fetch-mode": "navigate", "sec-fetch-site": "none" }, { accept: "text/html,*/*" }]) {
    const page = await get("/", headers);
    assert.equal(page.status, 502);
    assert.match(page.headers["content-type"], /^text\/html/);
    assert.equal(page.headers["content-security-policy"], `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self' ${HUB_ORIGIN}`);
    assert.match(page.text, /&lt;b&gt;dev&amp;1&quot;&lt;\/b&gt;/);
    assert.doesNotMatch(page.text, /<b>|<script|src=|https?:/);
    for (const secret of [saved.grantId, saved.secret, "h1.", String(machine.port), "ECONN"]) assert.equal(page.text.includes(secret) || api.text.includes(secret), false, secret);
  }
});

test("a page's event streams ask again while the machine is away", async (t) => {
  const { machine, get, call } = await useHub(t);
  const stream = { accept: "text/event-stream" };
  const retries = async () => { const { status, headers, text } = await get("/api/agent/running/events", stream); return [status, headers["content-type"], headers["cache-control"], text]; };
  // The machine's own answers are passed on.
  machine.route("/api/agent/running/events", (_req, res) => { res.writeHead(409, { "Content-Type": "application/json" }); res.end('{"error":"busy"}'); });
  assert.equal((await get("/api/agent/running/events", stream)).body.error, "busy");
  // An error of the hub would end an EventSource for good.
  machine.refuseSessions = true;
  assert.deepEqual(await retries(), [200, "text/event-stream", "no-store", "retry: 3000\n\n"]);
  await machine.close();
  assert.deepEqual(await retries(), [200, "text/event-stream", "no-store", "retry: 3000\n\n"]);
  // Everything else is told, also the page's question why a stream fails.
  assert.equal((await get("/api/agent/running/events", { accept: "*/*" })).status, 502);
  assert.equal((await call("POST", "/api/agent/x", { headers: stream, body: "{}" })).status, 502);
});

test("a machine that revoked the hub is reported as such", async (t) => {
  const { machine, get, post } = await useHub(t);
  await get("/api/x");
  machine.grant.secret = "new";
  machine.restart();
  for (const response of [await get("/api/x"), await post("/api/x", {}), await get("/api/x")]) assert.deepEqual([response.status, response.body.code], [502, "grant_revoked"]);
  assert.equal(machine.sessionRequests.length, 2);
});

test("a machine with another certificate receives nothing", async (t) => {
  const { machine, get, post, upgradeStatus } = await useHub(t, { certificate: createCertificate(), fields: { fingerprint: "AA:BB" } });
  assert.deepEqual([(await get("/api/x")).status, (await post("/api/x", {})).body.code], [502, "certificate_changed"]);
  assert.equal(await upgradeStatus("/api/terminals/t/stream"), 502);
  assert.ok(machine.connections >= 3);
  assert.equal(machine.bytesReceived, 0);
});

test("an event stream arrives as it is sent and ends with its browser", async (t) => {
  const { machine, open } = await useHub(t);
  const { request, response } = open("GET", "/api/stream");
  const stream = await response;
  assert.equal(stream.headers["content-type"], "text/event-stream");
  assert.equal(await new Promise((resolve) => stream.once("data", (chunk) => resolve(chunk.toString()))), "data: first\n\n");
  assert.equal(machine.openStreams, 1);
  stream.on("error", () => {});
  request.destroy();
  await until(() => machine.openStreams === 0);
});

test("response headers do not wait for the first data", async (t) => {
  const { machine, open } = await useHub(t);
  machine.route("/api/quiet", (req, res) => { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.flushHeaders(); });
  const { request, response } = open("GET", "/api/quiet");
  const stream = await response;
  assert.equal(stream.statusCode, 200);
  stream.on("error", () => {});
  request.destroy();
});

test("either side vanishing closes the other, also before the response", async (t) => {
  const { machine, open } = await useHub(t);
  let waiting = 0;
  machine.route("/api/slow", (req, res) => { req.resume(); waiting += 1; res.once("close", () => { waiting -= 1; }); });
  for (const [method, options] of [["GET", {}], ["POST", { body: null, headers: { "transfer-encoding": "chunked" } }]]) {
    const { request } = open(method, "/api/slow", options);
    if (options.body === null) request.write("part of it");
    await until(() => waiting === 1);
    request.destroy();
    await until(() => waiting === 0);
  }
  // While the hub is still opening its session, nothing is sent afterwards.
  machine.restart();
  machine.sessionDelayMs = 60;
  const before = machine.requests.length;
  const early = open("GET", "/api/x").request;
  await until(() => machine.sessionRequests.length === 2);
  early.destroy();
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.ok(machine.accepted("GET", "/api/x") === 0 && machine.requests.length <= before + 1);
  machine.sessionDelayMs = 0;

  const stream = await open("GET", "/api/stream").response;
  const ended = new Promise((resolve) => stream.once("error", resolve));
  stream.resume();
  machine.dropConnections();
  assert.equal((await ended).code, "ECONNRESET");
});

test("signing out of the hub ends its open connections at once", async (t) => {
  const { machine, open, webSocket, session, upgradeRequest, port } = await useHub(t);
  let waiting = 0;
  machine.route("/api/slow", (req, res) => { waiting += 1; res.once("close", () => { waiting -= 1; }); });
  const stream = await open("GET", "/api/stream").response;
  const slow = open("GET", "/api/slow");
  const ws = webSocket("/api/terminals/t/stream");
  await message(ws);
  await until(() => waiting === 1 && machine.openStreams === 2);
  const ended = Promise.all([
    new Promise((resolve) => stream.once("error", resolve)), assert.rejects(slow.response), new Promise((resolve) => ws.on("error", () => {}).once("close", resolve)),
  ]);
  stream.resume();
  auth.revokeSessionFromRequest({ headers: { cookie: `pi_web_hub_session=${session}` } });
  await ended;
  await until(() => machine.openStreams === 0 && waiting === 0);

  // Also a WebSocket that is still being opened.
  const other = auth.createSession().token;
  machine.restart();
  machine.sessionDelayMs = 50;
  const socket = net.connect(port, "127.0.0.1", () => socket.write(upgradeRequest("/api/terminals/t/stream", { Cookie: `pi_web_hub_session=${other}` })));
  let answer = "";
  socket.on("data", (chunk) => { answer += chunk; }).on("error", () => {});
  await until(() => machine.sessionRequests.length === 2);
  auth.revokeSessionFromRequest({ headers: { cookie: `pi_web_hub_session=${other}` } });
  await new Promise((resolve) => socket.once("close", resolve));
  assert.equal(answer, "");
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(machine.openStreams, 0);
});

test("finished requests leave nothing tracked", async (t) => {
  const { get, post, webSocket } = await useHub(t);
  const before = global.__piWebAuthState.connections.size;
  await get("/api/x");
  await post("/api/x", {});
  const ws = webSocket("/api/terminals/t/stream");
  await message(ws);
  assert.equal(global.__piWebAuthState.connections.size, before + 1);
  ws.close();
  await until(() => global.__piWebAuthState.connections.size === before);
});

test("a 50 MB upload is passed on, not collected", async (t) => {
  const { machine, open } = await useHub(t);
  const size = 50 * 1024 * 1024;
  let received = 0;
  let resume;
  machine.route("/api/upload", (req, res) => {
    resume = () => req.on("data", (chunk) => { received += chunk.length; }).on("end", () => { res.writeHead(200); res.end(String(received)); });
  });
  const { request, response } = open("POST", "/api/upload", { body: null, headers: { "content-length": size } });
  const chunk = Buffer.alloc(64 * 1024, 1);
  const heap = process.memoryUsage().heapUsed;
  let peak = 0;
  let sent = 0;
  const write = async () => {
    while (sent < size) {
      sent += chunk.length;
      peak = Math.max(peak, process.memoryUsage().heapUsed);
      if (!request.write(chunk)) await new Promise((resolve) => request.once("drain", resolve));
    }
    request.end();
  };
  const writing = write();
  await until(() => resume);
  // The machine is not reading: the browser has to wait as well.
  let previous = -1;
  while (sent !== previous) { previous = sent; await new Promise((resolve) => setTimeout(resolve, 150)); }
  assert.ok(sent < 20 * 1024 * 1024, `${sent} bytes were accepted for a machine that reads nothing`);
  resume();
  await writing;
  const answer = await response;
  assert.equal(answer.statusCode, 200);
  answer.resume();
  assert.equal(received, size);
  assert.ok(peak - heap < 20 * 1024 * 1024, `the heap grew by ${peak - heap} bytes`);
});

test("a large download waits for a slow browser", async (t) => {
  const { machine, open } = await useHub(t);
  const size = 50 * 1024 * 1024;
  const chunk = Buffer.alloc(64 * 1024, 1);
  let sent = 0;
  machine.route("/api/big", async (req, res) => {
    res.writeHead(200, { "Content-Length": size });
    while (sent < size) { sent += chunk.length; if (!res.write(chunk)) await new Promise((resolve) => res.once("drain", resolve)); }
    res.end();
  });
  const response = await open("GET", "/api/big").response;
  let previous = -1;
  while (sent !== previous) { previous = sent; await new Promise((resolve) => setTimeout(resolve, 150)); }
  assert.ok(sent < 20 * 1024 * 1024, `${sent} bytes were read for a browser that reads nothing`);
  let received = 0;
  for await (const part of response) received += part.length;
  assert.equal(received, size);

  sent = 0;
  let closed = false;
  machine.route("/api/left", (req, res) => { res.once("close", () => { closed = true; }); res.writeHead(200); res.write(Buffer.alloc(30 * 1024 * 1024)); });
  const { request, response: left } = open("GET", "/api/left");
  (await left).on("error", () => {});
  request.destroy();
  await until(() => closed);
});

test("bodies are framed the same way on both sides", async (t) => {
  const { machine, call, raw, port, cookie, open } = await useHub(t);
  const chunked = await call("DELETE", "/api/x", { body: "in chunks", headers: { "transfer-encoding": "chunked" } });
  assert.deepEqual([chunked.status, chunked.body.body], [200, "in chunks"]);
  assert.equal(machine.requests[0].headers["transfer-encoding"], "chunked");
  assert.equal((await call("DELETE", "/api/x")).body.body, "");
  assert.equal((await call("POST", "/api/x")).body.body, "");
  const seen = machine.requests.length;
  const head = `POST /api/x HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: ${cookie}\r\nConnection: close\r\n`;
  for (const framing of ["Content-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n", "Content-Length: 4\r\nContent-Length: 5\r\n\r\nabcde", "Transfer-Encoding: gzip, chunked\r\n\r\n0\r\n\r\n"]) {
    assert.match(await raw(head + framing), /^HTTP\/1\.1 (400|501)/, framing);
  }
  assert.equal(machine.requests.length, seen);

  const { request, response } = open("POST", "/api/x", { body: null, headers: { expect: "100-continue", "content-length": 2 } });
  await new Promise((resolve) => request.once("continue", resolve));
  request.end("ok");
  assert.equal((await response).statusCode, 200);
});

test("responses without a body end, with their headers", async (t) => {
  const { machine, call, get } = await useHub(t);
  machine.route("/api/file", (req, res) => { res.writeHead(200, { "Content-Length": 1234, ETag: '"a"' }); res.end(); });
  const head = await call("HEAD", "/api/file");
  assert.deepEqual([head.status, head.headers["content-length"], head.headers.etag, head.text], [200, "1234", '"a"', ""]);
  for (const status of [204, 304]) {
    machine.route("/api/none", (req, res) => { res.writeHead(status, { ETag: '"a"' }); res.end(); });
    const { headers, ...response } = await get("/api/none");
    assert.deepEqual([response.status, headers.etag, headers["transfer-encoding"], response.text], [status, '"a"', undefined, ""]);
  }
  machine.route("/api/early", (req, res) => { res.writeHead(413); res.end("too large"); });
  for (let count = 0; count < 5; count += 1) {
    const { status, text } = await call("POST", "/api/early", { body: Buffer.alloc(5 * 1024 * 1024), headers: { connection: "keep-alive", "content-length": 5 * 1024 * 1024 } });
    assert.deepEqual([status, text], [413, "too large"]);
  }
});

test("a WebSocket works both ways and closes with either side", async (t) => {
  const { machine, webSocket } = await useHub(t);
  const ws = webSocket("/api/terminals/t/stream");
  assert.equal(await message(ws), "hello");
  for (const text of ["typed", "x".repeat(300_000)]) { ws.send(text); assert.equal(await message(ws), text); }
  const { headers } = machine.upgrades[0];
  assert.deepEqual([headers.host, headers.origin, headers.connection, headers.upgrade], [`127.0.0.1:${machine.port}`, machine.address, "Upgrade", "websocket"]);
  assert.match(headers.cookie, /^pi_web_session=h1\.[\w-]+$/);
  assert.equal(headers["x-pi-web-hub-origin"], HUB_ORIGIN);
  ws.on("error", () => {});
  ws.terminate();
  await until(() => machine.openStreams === 0);

  const other = webSocket("/_next/webpack-hmr?id=1");
  assert.equal(await message(other), "hello");
  const closed = new Promise((resolve) => other.once("close", resolve));
  machine.dropConnections();
  await closed;
});

test("data sent along with the handshake arrives, from both sides", async (t) => {
  const { machine, upgradeRequest, port } = await useHub(t);
  let received = "";
  machine.route("/early", (req, socket, head) => {
    received += head;
    socket.on("data", (chunk) => { received += chunk; if (received.endsWith("later")) socket.end("bye"); });
    socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSet-Cookie: pi_web_session=x\r\nSet-Cookie: a=1\r\nX-Kept: yes\r\n\r\nwelcome");
  });
  const answer = await new Promise((resolve, reject) => {
    let text = "";
    const socket = net.connect(port, "127.0.0.1", () => socket.write(`${upgradeRequest("/early")}early `));
    socket.on("data", (chunk) => { text += chunk; if (text.endsWith("welcome")) socket.write("later"); }).on("close", () => resolve(text)).on("error", reject);
  });
  assert.equal(received, "early later");
  assert.match(answer, /^HTTP\/1\.1 101 Switching Protocols\r\n/);
  assert.match(answer, /\r\n\r\nwelcomebye$/);
  assert.match(answer, /set-cookie: a=1\r\n/i);
  assert.match(answer, /x-kept: yes\r\n/i);
  assert.match(answer, /connection: upgrade\r\n/i);
  assert.match(answer, /upgrade: websocket\r\n/i);
  assert.doesNotMatch(answer, /pi_web_session/);
});

test("a refused WebSocket gets the machine's answer", async (t) => {
  const { machine, raw, upgradeRequest, upgradeStatus, port, cookie } = await useHub(t);
  machine.route("/refused", (req, socket) => socket.end(`HTTP/1.1 404 Not Found\r\nConnection: close\r\nSet-Cookie: pi_web_session=x\r\nLocation: ${machine.address}/a\r\nContent-Length: 4\r\n\r\ngone`));
  const answer = await raw(upgradeRequest("/refused"));
  assert.match(answer, /^HTTP\/1\.1 404 Not Found\r\n/);
  assert.match(answer, new RegExp(`location: http://127.0.0.1:${port}/a\r\n`, "i"));
  assert.match(answer, /\r\n\r\ngone$/);
  assert.doesNotMatch(answer, /pi_web_session/);
  machine.route("/broken", (req, socket) => socket.destroy());
  assert.equal(await upgradeStatus("/broken"), 502);
  assert.equal(machine.upgrades.length, 2);
  // Only WebSockets.
  assert.equal(await upgradeStatus("/x", { Upgrade: "h2c" }), 400);
  assert.match(await raw(`POST /x HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nCookie: ${cookie}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nContent-Length: 0\r\n\r\n`), /^HTTP\/1\.1 400/);
  assert.equal(machine.upgrades.length, 2);
});

test("a browser that leaves during the WebSocket handshake leaves nothing open", async (t) => {
  const { machine, upgradeRequest, port } = await useHub(t);
  let waiting = 0;
  machine.route("/slow", (req, socket) => { waiting += 1; socket.resume().once("end", () => socket.destroy()).once("close", () => { waiting -= 1; }); });
  const socket = net.connect(port, "127.0.0.1", () => socket.write(upgradeRequest("/slow")));
  await until(() => waiting === 1);
  socket.destroy();
  await until(() => waiting === 0);
});
