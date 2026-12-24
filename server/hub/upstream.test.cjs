"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

const assert = require("node:assert/strict");
const net = require("node:net");
const test = require("node:test");
const tls = require("node:tls");
const { startFakeMachine, createCertificate } = require("./fixtures/fake-machine.cjs");
const { parseHubLink, inspectAddress, createUpstream, HubUpstreamError } = require("./upstream.cjs");

const certificates = [createCertificate(), createCertificate()];

async function useMachine(t, options) {
  const machine = await startFakeMachine(options);
  t.after(() => machine.close());
  const connect = (fields = {}) => {
    const upstream = createUpstream({ id: "m1", name: "dev1", address: machine.address, port: 30151, ...machine.grant, fingerprint: null, plainHttpAccepted: false, ...fields });
    t.after(() => upstream.destroy());
    return upstream;
  };
  return { machine, connect };
}

const answer = (status, body) => (req, res) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(typeof body === "string" ? body : JSON.stringify(body)); };
/** The answer to a request made with `upstream.request`. */
const sent = (request, event = "response") => new Promise((resolve, reject) => { request.on(event, (response, socket) => resolve({ response, socket })).on("error", reject).end(); });
const WEBSOCKET = { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" };
const fails = (code, fingerprint) => (error) => {
  assert.ok(error instanceof HubUpstreamError, String(error?.stack));
  assert.equal(error.code, code);
  assert.equal(error.fingerprint, fingerprint);
  // Shown to the user, so without the grant, the address or a library's error text.
  assert.doesNotMatch(error.message, /secret-1|grant-1|h1\.|127\.0\.0\.1|ECONN/);
  return true;
};

test("a hub link is the machine's origin with the token in the fragment", () => {
  assert.deepEqual(parseHubLink(" https://Dev1.example:443/hub-link#token=abc_DEF-123 "), { address: "https://dev1.example", token: "abc_DEF-123" });
  assert.deepEqual(parseHubLink("http://[::1]:30141/hub-link#token=t"), { address: "http://[::1]:30141", token: "t" });
  for (const link of [
    "", null, undefined, {}, "https://dev1/hub-link", "https://dev1/hub-link#token=", "https://dev1/hub-link?token=abc", "https://dev1/hub-link?x=1#token=abc",
    "https://dev1/#token=abc", "https://dev1/pair#token=abc", "https://user:pw@dev1/hub-link#token=abc", "ftp://dev1/hub-link#token=abc", "javascript:alert(1)",
    "https://dev1/hub-link#token=a%20b", "https://dev1/hub-link#token=abc&x=1", `https://dev1/hub-link#token=${"a".repeat(300)}`,
  ]) assert.throws(() => parseHubLink(link), { code: "invalid_link" }, String(link));
});

test("only loopback and Tailscale addresses are trusted with plain HTTP", () => {
  const trusted = ["127.0.0.1", "127.9.9.9", "localhost", "[::1]", "100.64.0.1", "100.127.255.254", "dev1.tail1.ts.net", "DEV1.tail1.TS.net"];
  const others = ["192.168.1.5", "10.0.0.1", "100.63.0.1", "100.128.0.1", "ts.net.evil.com", "evilts.net", "100.64.0.1.evil.com", "127.0.0.1.evil.com", "localhost.evil.com", "[::2]", "example.com"];
  for (const host of trusted) assert.deepEqual(inspectAddress(`http://${host}:30141`), { plainHttp: true, trusted: true }, host);
  for (const host of others) assert.deepEqual(inspectAddress(`http://${host}:30141`), { plainHttp: true, trusted: false }, host);
  assert.equal(inspectAddress("https://example.com").plainHttp, false);
  assert.throws(() => inspectAddress("nonsense"), { code: "invalid_address" });
});

test("concurrent requests share one session exchange, also after a restart", async (t) => {
  const { machine, connect } = await useMachine(t);
  machine.sessionDelayMs = 30;
  const upstream = connect();
  const tokens = await Promise.all(Array.from({ length: 10 }, () => upstream.sessionToken()));
  assert.equal(new Set(tokens).size, 1);
  assert.match(tokens[0], /^h1\./);
  assert.equal(machine.sessionRequests.length, 1);
  const { headers } = machine.sessionRequests[0];
  assert.deepEqual([headers.origin, headers["sec-fetch-site"], headers.cookie, headers["content-type"]], [undefined, undefined, undefined, "application/json"]);

  machine.restart();
  const answers = await Promise.all(Array.from({ length: 10 }, () => upstream.json("GET", "/api/x")));
  assert.deepEqual(answers.map((item) => item.status), Array(10).fill(200));
  assert.equal(machine.sessionRequests.length, 2);
  // A late 401 for the old session does not end the new one.
  upstream.invalidateSession(tokens[0]);
  await upstream.sessionToken();
  assert.equal(machine.sessionRequests.length, 2);
});

test("a session is replaced before it expires", async (t) => {
  const { machine, connect } = await useMachine(t);
  const upstream = connect();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const first = await upstream.sessionToken();
  t.mock.timers.tick(20 * 60 * 60 * 1000);
  assert.equal(await upstream.sessionToken(), first);
  t.mock.timers.tick(4 * 60 * 60 * 1000 - 60_000);
  assert.notEqual(await upstream.sessionToken(), first);
  assert.equal(machine.sessionRequests.length, 2);
});

test("a machine whose clock is behind is not asked for a session every time", async (t) => {
  const { machine, connect } = await useMachine(t);
  const upstream = connect();
  machine.sessionAnswer = answer(200, { token: "h1.abc", expiresAt: Date.now() - 60_000, protocol: 1 });
  await upstream.sessionToken();
  await upstream.sessionToken();
  assert.equal(machine.sessionRequests.length, 1);
});

test("json signs in, sends its body and never repeats a mutation", async (t) => {
  const { machine, connect } = await useMachine(t);
  const upstream = connect();
  const { status, body } = await upstream.json("POST", "/api/x", { a: 1 });
  assert.deepEqual([status, body.body], [200, '{"a":1}']);
  machine.restart();
  assert.equal((await upstream.json("POST", "/api/x", { a: 2 })).status, 401);
  assert.equal(machine.requests.length, 2);
  assert.equal((await upstream.json("POST", "/api/x", { a: 3 })).status, 200);
  machine.route("/api/text", answer(200, "not json"));
  assert.deepEqual(await upstream.json("GET", "/api/text"), { status: 200, body: null });
});

test("a link is redeemed without a grant or a session", async (t) => {
  const { machine, connect } = await useMachine(t);
  const upstream = connect({ grantId: undefined, secret: undefined });
  const { status, body } = await upstream.json("POST", "/api/hub-link/redeem", { token: "link-1", hubName: "hub" });
  assert.deepEqual([status, body.grantId, body.secret], [200, "grant-1", "secret-1"]);
  const used = await upstream.json("POST", "/api/hub-link/redeem", { token: "used", hubName: "hub" });
  assert.deepEqual([used.status, used.body.code], [401, "invalid_link"]);
  assert.equal(machine.sessionRequests[0].headers.cookie, undefined);
});

test("only grant_revoked means the grant is gone, and it is not tried again at once", async (t) => {
  const { machine, connect } = await useMachine(t);
  const upstream = connect({ secret: "wrong" });
  // Each attempt counts as a failed sign-in on the machine.
  for (let attempt = 0; attempt < 5; attempt += 1) await assert.rejects(upstream.sessionToken(), fails("grant_revoked"));
  assert.equal(machine.sessionRequests.length, 1);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 6 * 60 * 1000 });
  await assert.rejects(upstream.sessionToken(), fails("grant_revoked"));
  assert.equal(machine.sessionRequests.length, 2);
});

test("a machine that cannot open a session right now is a temporary failure", async (t) => {
  const { machine, connect } = await useMachine(t);
  const upstream = connect();
  for (const [status, body] of [[503, { error: "Check hub-grants.json", code: "grants_unavailable" }], [429, { error: "too many" }], [500, { error: "x" }], [421, { error: "unrecognized Host header" }], [403, { error: "no" }]]) {
    machine.sessionAnswer = answer(status, body);
    await assert.rejects(upstream.sessionToken(), fails("unreachable"), String(status));
  }
  machine.sessionAnswer = null;
  assert.match(await upstream.sessionToken(), /^h1\./);
});

test("a machine without hub support is reported as such", async (t) => {
  const { machine, connect } = await useMachine(t);
  const upstream = connect();
  for (const [status, body] of [[401, { error: "authentication required" }], [404, "<html>"], [405, {}], [302, ""], [200, "<html>"], [200, { token: "h1.abc", expiresAt: Date.now() + 1e6, protocol: 2 }]]) {
    machine.sessionAnswer = answer(status, body);
    await assert.rejects(upstream.sessionToken(), fails("unsupported_version"), String(status));
    await assert.rejects(upstream.json("POST", "/api/hub-link/redeem", { token: "link-1" }), fails("unsupported_version"), String(status));
  }
  // It would end up in a header.
  machine.sessionAnswer = answer(200, { token: "h1.a; other=1", expiresAt: Date.now() + 1e6, protocol: 1 });
  await assert.rejects(upstream.sessionToken(), fails("unsupported_version"));
});

test("a machine that is not there is unreachable", async (t) => {
  const { machine, connect } = await useMachine(t);
  const upstream = connect();
  await machine.close();
  await assert.rejects(upstream.sessionToken(), fails("unreachable"));
  await assert.rejects(upstream.json("GET", "/api/x"), fails("unreachable"));
  await assert.rejects(sent(upstream.request({ method: "GET", path: "/api/x" })), fails("unreachable"));
});

test("an unknown certificate stops the connection and reports its fingerprint", async (t) => {
  const { machine, connect } = await useMachine(t, { certificate: certificates[0] });
  await assert.rejects(connect().sessionToken(), fails("certificate_unverified", certificates[0].fingerprint));
  assert.equal(machine.bytesReceived, 0);
  assert.equal((await connect({ fingerprint: certificates[0].fingerprint }).json("GET", "/api/x")).status, 200);
});

test("a certificate from a known authority needs no fingerprint", { skip: !tls.setDefaultCACertificates }, async (t) => {
  const { connect } = await useMachine(t, { certificate: certificates[0] });
  const before = tls.getCACertificates("default");
  tls.setDefaultCACertificates([certificates[0].cert]);
  t.after(() => tls.setDefaultCACertificates(before));
  assert.equal((await connect().json("GET", "/api/x")).status, 200);
});

test("after the certificate changed nothing is sent on any connection", async (t) => {
  const { machine, connect } = await useMachine(t, { certificate: certificates[0] });
  const upstream = connect({ fingerprint: certificates[0].fingerprint });
  assert.equal((await upstream.json("GET", "/api/x")).status, 200);
  const token = await upstream.sessionToken();
  await machine.close();
  const impostor = await startFakeMachine({ certificate: certificates[1], port: machine.port });
  t.after(() => impostor.close());
  const changed = fails("certificate_changed", certificates[1].fingerprint);
  await assert.rejects(upstream.json("GET", "/api/x"), changed);
  await assert.rejects(upstream.json("POST", "/api/x", { a: 1 }), changed);
  await assert.rejects(sent(upstream.request({ method: "GET", path: "/ws", headers: WEBSOCKET, token }), "upgrade"), changed);
  assert.equal(impostor.connections, 3);
  assert.equal(impostor.bytesReceived, 0);
});

test("reads reuse a connection, mutations always open their own", async (t) => {
  const { machine, connect } = await useMachine(t);
  const upstream = connect();
  await upstream.json("GET", "/api/x");
  machine.connections = 0;
  for (let count = 0; count < 3; count += 1) await upstream.json("GET", "/api/x");
  assert.equal(machine.connections, 0);
  for (let count = 0; count < 3; count += 1) await upstream.json("POST", "/api/x", {});
  assert.equal(machine.connections, 3);
});

test("destroy closes every connection and stops new ones", async (t) => {
  const { machine, connect } = await useMachine(t);
  const upstream = connect();
  const token = await upstream.sessionToken();
  const { response } = await sent(upstream.request({ method: "GET", path: "/api/stream", token }));
  response.on("error", () => {}).resume();
  const { socket } = await sent(upstream.request({ method: "GET", path: "/ws", token, headers: WEBSOCKET }), "upgrade");
  assert.equal(machine.openStreams, 2);
  const closed = Promise.all([response, socket].map((stream) => new Promise((resolve) => stream.once("close", resolve))));
  upstream.destroy();
  await closed;
  while (machine.openStreams) await new Promise((resolve) => setTimeout(resolve, 5));
  await assert.rejects(upstream.json("GET", "/api/x"), fails("unreachable"));
  await assert.rejects(upstream.sessionToken(), fails("unreachable"));
});

test("a connection that breaks while nobody listens does not end the hub", async (t) => {
  const { machine, connect } = await useMachine(t);
  const upstream = connect();
  const token = await upstream.sessionToken();
  machine.route("/ws", (req, socket) => { socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"); setTimeout(() => socket.resetAndDestroy(), 10); });
  const { socket } = await sent(upstream.request({ method: "GET", path: "/ws", token, headers: WEBSOCKET }), "upgrade");
  socket.resume();
  await new Promise((resolve) => socket.once("close", resolve));
});

test("a request can only go to the machine, whatever its path or Host", async (t) => {
  const { machine, connect } = await useMachine(t);
  const upstream = connect();
  let contacted = 0;
  const other = net.createServer(() => { contacted += 1; });
  await new Promise((resolve) => other.listen(0, "127.0.0.1", resolve));
  t.after(() => other.close());
  const host = `127.0.0.1:${other.address().port}`;
  for (const path of [`http://${host}/x`, `//${host}/x`, "", "x", null]) assert.throws(() => upstream.request({ method: "GET", path }), TypeError);
  await sent(upstream.request({ method: "GET", path: "/x", headers: { host } }));
  assert.equal(contacted, 0);
  assert.equal(machine.requests.at(-1).headers.host, new URL(machine.address).host);
});
