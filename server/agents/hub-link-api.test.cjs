"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-hub-link-"));
const FILES = { PI_WEB_HUB_GRANTS_FILE: path.join(dir, "hub-grants.json"), PI_WEB_AUTH_DEVICES_FILE: path.join(dir, "devices.json"), PI_WEB_REVOKED_SESSIONS_FILE: path.join(dir, "revoked.json") };
Object.assign(process.env, FILES);
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const { version } = require("../../package.json");

/** A machine serving the hub link and device APIs from fresh state. */
async function useMachine(t, { password = "test-password" } = {}) {
  delete global.__piWebAuthState;
  delete global.__piWebHubGrants;
  for (const name of ["auth", "hub-grants", "hub-link-api", "auth-devices-api"]) delete require.cache[require.resolve(`../${name}.cjs`)];
  for (const file of Object.values(FILES)) fs.rmSync(file, { force: true });
  delete process.env.PI_WEB_PASSWORD;
  if (password) process.env.PI_WEB_PASSWORD = password;
  const auth = require("../auth.cjs");
  const apis = [require("../hub-link-api.cjs"), require("../auth-devices-api.cjs")];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    res.once("close", auth.trackConnection(req, () => res.destroy()));
    if (url.pathname === "/stream") { res.writeHead(200); res.write("open"); return; }
    void apis.find((api) => api.isPath(url.pathname)).handle(req, res, url).catch((error) => { res.writeHead(500); res.end(error.message); });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const request = (method, pathname, { body, token, headers } = {}) => fetch(origin + pathname, {
    method,
    headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(token ? { Cookie: `pi_web_session=${encodeURIComponent(token)}` } : {}), ...headers },
    body: body === undefined || typeof body === "string" ? body : JSON.stringify(body),
  });
  const call = async (...args) => {
    const response = await request(...args);
    return { status: response.status, body: await response.json(), headers: response.headers };
  };
  const browser = password ? auth.createSession().token : undefined;
  const addHub = async () => {
    const { body: { token } } = await call("POST", "/api/hub-link/create", { token: browser });
    const { body: { grantId, secret } } = await call("POST", "/api/hub-link/redeem", { body: { token, hubName: "dev1" } });
    const { body: session } = await call("POST", "/api/hub-link/session", { body: { grantId, secret } });
    return { grantId, secret, token: session.token };
  };
  return { auth, origin, request, call, browser, addHub };
}

test("only a signed-in page of this machine creates a hub link", async (t) => {
  const { call, browser, origin } = await useMachine(t);
  assert.equal((await call("POST", "/api/hub-link/create")).status, 401);
  assert.equal((await call("POST", "/api/hub-link/create", { token: browser, headers: { Origin: "https://evil.test" } })).status, 403);
  assert.equal((await call("GET", "/api/hub-link/create", { token: browser })).status, 405);
  const created = await call("POST", "/api/hub-link/create", { token: browser, headers: { Origin: origin } });
  assert.equal(created.status, 200);
  assert.deepEqual(Object.keys(created.body).sort(), ["expiresAt", "token"]);
  assert.equal(created.headers.get("cache-control"), "no-store");
});

for (const password of ["test-password", null]) {
  test(`a hub cannot create a link for itself ${password ? "with" : "without"} a password`, async (t) => {
    const { call, addHub } = await useMachine(t, { password });
    const hub = await addHub();
    const { status, body } = await call("POST", "/api/hub-link/create", { token: hub.token });
    assert.equal(status, 403);
    assert.equal("token" in body, false);
  });
}

test("a damaged grants file answers 503, not a revoked grant, and counts no failure", async (t) => {
  const { auth, call, browser, addHub } = await useMachine(t);
  const hub = await addHub();
  const { body: { token } } = await call("POST", "/api/hub-link/create", { token: browser });
  const damaged = `${fs.readFileSync(FILES.PI_WEB_HUB_GRANTS_FILE, "utf8")}}`;
  fs.writeFileSync(FILES.PI_WEB_HUB_GRANTS_FILE, damaged);
  t.mock.method(console, "warn", () => {});
  for (let attempt = 0; attempt < 10; attempt += 1) {
    for (const [pathname, body] of [["/api/hub-link/session", { grantId: hub.grantId, secret: hub.secret }], ["/api/hub-link/redeem", { token }]]) {
      const answer = await call("POST", pathname, { body });
      assert.deepEqual([answer.status, answer.body.code], [503, "grants_unavailable"]);
      assert.match(answer.body.error, /hub-grants\.json/);
    }
  }
  assert.equal(auth.isRateLimited("127.0.0.1"), false);
  const { status, body } = await call("GET", "/api/auth/devices", { token: browser });
  assert.deepEqual([status, body.devices.map((device) => device.via)], [200, ["password"]]);

  const removed = await call("DELETE", "/api/hub-link/grant", { token: hub.token });
  assert.deepEqual([removed.status, removed.body.code], [503, "revocation_not_saved"]);
  assert.equal((await call("DELETE", "/api/hub-link/grant", { token: hub.token })).status, 401);
  assert.equal(fs.readFileSync(FILES.PI_WEB_HUB_GRANTS_FILE, "utf8"), damaged);
});

test("Devices reports a revocation that could not be saved, after carrying it out", async (t) => {
  const { auth, call, browser, addHub } = await useMachine(t);
  const phone = auth.createSession().token;
  const hub = await addHub();
  const other = await addHub();
  const temp = `${FILES.PI_WEB_HUB_GRANTS_FILE}.${process.pid}.tmp`;
  fs.mkdirSync(temp);
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  t.mock.method(console, "warn", () => {});
  const one = await call("POST", "/api/auth/devices/revoke", { token: browser, body: { id: `hub:${hub.grantId}` } });
  assert.deepEqual([one.status, one.body.code], [503, "revocation_not_saved"]);
  assert.match(one.body.error, /restart/);
  assert.equal((await call("DELETE", "/api/hub-link/grant", { token: hub.token })).status, 401);

  const all = await call("POST", "/api/auth/devices/revoke-others", { token: browser });
  assert.deepEqual([all.status, all.body.code], [503, "revocation_not_saved"]);
  // The browser gets its new session although the answer is an error.
  const fresh = decodeURIComponent(/^pi_web_session=([^;]+)/.exec(all.headers.get("set-cookie"))[1]);
  const signedIn = async (token) => (await call("POST", "/api/hub-link/create", { token })).status;
  assert.deepEqual([await signedIn(fresh), await signedIn(browser), await signedIn(phone), await signedIn(other.token)], [200, 401, 401, 401]);
});

test("without a password any page of this machine creates a hub link, other sites do not", async (t) => {
  const { call, origin } = await useMachine(t, { password: null });
  assert.equal((await call("POST", "/api/hub-link/create", { headers: { Origin: origin } })).status, 200);
  for (const headers of [{ Origin: "https://evil.test" }, { Origin: "null" }, { "Sec-Fetch-Site": "same-site" }]) {
    assert.equal((await call("POST", "/api/hub-link/create", { headers })).status, 403);
  }
});

test("a hub redeems the link, opens sessions and removes itself", async (t) => {
  t.after(() => { delete process.env.PI_WEB_INSTANCE_NAME; });
  const { auth, call, browser } = await useMachine(t);
  process.env.PI_WEB_INSTANCE_NAME = " Office ";
  const { body: { token } } = await call("POST", "/api/hub-link/create", { token: browser });
  const redeemed = await call("POST", "/api/hub-link/redeem", { body: { token, hubName: "dev1" } });
  const { grantId, secret, ...machine } = redeemed.body;
  assert.equal(redeemed.status, 200);
  assert.deepEqual(machine, { machineName: "Office", version, protocol: 1 });
  const again = await call("POST", "/api/hub-link/redeem", { body: { token, hubName: "dev1" } });
  assert.deepEqual([again.status, again.body.code], [401, "invalid_link"]);

  delete process.env.PI_WEB_INSTANCE_NAME;
  const opened = await call("POST", "/api/hub-link/session", { body: { grantId, secret } });
  const { token: session, expiresAt, ...info } = opened.body;
  assert.equal(opened.status, 200);
  assert.deepEqual(info, { machineName: os.hostname(), version, protocol: 1 });
  assert.ok(expiresAt > Date.now());
  assert.equal(opened.headers.get("set-cookie"), null);
  assert.equal(auth.listDevices({ headers: {} }).find((device) => device.via === "hub").address, "127.0.0.1");

  const fromBrowser = await call("DELETE", "/api/hub-link/grant", { token: browser });
  assert.deepEqual([fromBrowser.status, fromBrowser.body.code], [401, "hub_session_required"]);
  assert.equal((await call("DELETE", "/api/hub-link/grant", { token: session, headers: { Origin: "https://evil.test" } })).status, 403);
  assert.deepEqual((await call("DELETE", "/api/hub-link/grant", { token: session })).body, { revoked: true });
  assert.equal((await call("DELETE", "/api/hub-link/grant", { token: session })).status, 401);
  const revoked = await call("POST", "/api/hub-link/session", { body: { grantId, secret } });
  assert.deepEqual([revoked.status, revoked.body.code], [401, "grant_revoked"]);
});

for (const pathname of ["/api/hub-link/redeem", "/api/hub-link/session"]) {
  test(`${pathname} is limited after eight failures, together with sign-in`, async (t) => {
    const { auth, call } = await useMachine(t);
    for (let attempt = 0; attempt < 8; attempt += 1) assert.equal((await call("POST", pathname, { body: { token: "wrong", grantId: "wrong", secret: "wrong" } })).status, 401);
    assert.equal((await call("POST", pathname, { body: {} })).status, 429);
    assert.equal(auth.isRateLimited("127.0.0.1"), true);
  });

  test(`${pathname} still works for a hub while others have used up the sign-in attempts`, async (t) => {
    // Behind a proxy on this machine all clients can share one limit.
    const { auth, call } = await useMachine(t);
    const grants = require("../hub-grants.cjs");
    const valid = pathname.endsWith("redeem") ? { token: grants.createLinkToken().token, hubName: "Studio" }
      : grants.redeemLinkToken(grants.createLinkToken().token, { hubName: "Studio" });
    for (let attempt = 0; attempt < 8; attempt += 1) auth.recordFailure("127.0.0.1");
    assert.equal((await call("POST", pathname, { body: { token: "wrong", grantId: "wrong", secret: "wrong" } })).status, 429);
    assert.equal((await call("POST", pathname, { body: valid })).status, 200);
    assert.equal(auth.isRateLimited("127.0.0.1"), true, "a hub that is let in does not lift the limit for the others");
  });

  test(`${pathname} takes nothing from web pages, which therefore cannot use up the sign-in attempts`, async (t) => {
    const { auth, call, origin } = await useMachine(t);
    const body = { token: "wrong", grantId: "wrong", secret: "wrong" };
    for (let attempt = 0; attempt < 10; attempt += 1) {
      for (const headers of [{ Origin: "https://evil.test" }, { Origin: "null" }, { Origin: origin }, { "Sec-Fetch-Site": "cross-site" }]) {
        assert.equal((await call("POST", pathname, { body, headers })).status, 403);
      }
      // The only kinds of body another site can send without asking first.
      assert.equal((await call("POST", pathname, { body, headers: { "Content-Type": "text/plain" } })).status, 415);
      assert.equal((await call("POST", pathname, { body: "{" })).status, 400);
      assert.equal((await call("GET", pathname)).status, 405);
    }
    assert.equal(auth.isRateLimited("127.0.0.1"), false);
    assert.equal((await call("POST", pathname, { body: { token: "x".repeat(8192) } })).status, 400);
    assert.equal((await call("POST", pathname, { body: "null" })).status, 401);
  });
}

for (const password of ["test-password", null]) {
  test(`signing a hub out in Devices ends its streams ${password ? "with" : "without"} a password`, async (t) => {
    const { request, call, browser, addHub } = await useMachine(t, { password });
    const hub = await addHub();
    const stream = await request("GET", "/stream", { token: hub.token });
    const { body } = await call("GET", "/api/auth/devices", { token: browser });
    assert.equal(body.passwordRequired, Boolean(password));
    const { id } = body.devices.find((device) => device.via === "hub");
    assert.equal(id, `hub:${hub.grantId}`);
    const revoke = (headers) => call("POST", "/api/auth/devices/revoke", { token: browser, body: { id }, headers });
    // With a password the server rejects other sites before the API runs.
    if (!password) assert.equal((await revoke({ Origin: "https://evil.test" })).status, 403);
    const revoked = await revoke();
    assert.deepEqual([revoked.status, revoked.body], [200, { current: false }]);
    await assert.rejects(stream.text());
    assert.equal((await call("POST", "/api/hub-link/session", { body: { grantId: hub.grantId, secret: hub.secret } })).body.code, "grant_revoked");
  });
}

test("signing out other devices from a hub sends no cookie", async (t) => {
  const { call, browser, addHub } = await useMachine(t);
  const hub = await addHub();
  const { status, body, headers } = await call("POST", "/api/auth/devices/revoke-others", { token: hub.token });
  assert.equal(status, 200);
  assert.equal(headers.get("set-cookie"), null);
  assert.deepEqual(body.devices.map((device) => [device.id, device.current]), [[`hub:${hub.grantId}`, true]]);
  assert.equal((await call("POST", "/api/hub-link/create", { token: browser })).status, 401);
});

test("without a password Devices signs out hubs only", async (t) => {
  const { call } = await useMachine(t, { password: null });
  assert.deepEqual((await call("GET", "/api/auth/devices")).body, { passwordRequired: false, devices: [] });
  assert.equal((await call("POST", "/api/auth/devices/revoke-others")).status, 409);
  assert.equal((await call("POST", "/api/auth/devices/revoke", { body: { id: "browser" } })).status, 409);
  assert.equal((await call("POST", "/api/auth/devices/revoke", { body: { id: "hub:unknown" } })).status, 404);
});

test("machine QR stays separate from bearer links and only approves its first hub", async t => {
  const { call, browser, addHub } = await useMachine(t);
  const path = "/api/hub-link/pair";
  const manage = body => call("POST", path, { token: browser, body });
  const hub = await addHub();
  assert.equal((await call("POST", path, { token: hub.token, body: { action: "create" } })).status, 403);
  const { token, owner } = (await manage({ action: "create" })).body;
  const claim = proof => call("POST", "/api/hub-link/redeem", { body: { token, proof, hubName: "studio" } });
  assert.equal((await claim()).status, 401);
  const proof = "a".repeat(43);
  const result = await claim(proof);
  assert.equal(result.status, 202);
  const { code, name } = (await manage({ action: "status", token, owner })).body;
  assert.equal(name, "studio");
  assert.equal(result.body.pending, code);
  assert.equal((await manage({ action: "approve", token, owner, code })).status, 200);
  assert.equal((await claim("b".repeat(43))).status, 401);
  assert.ok((await claim(proof)).body.grantId);
  assert.equal((await claim(proof)).status, 401);
});

test("cancelled, expired and repeatedly misused codes cannot issue credentials", () => {
  let now = 0;
  const pairs = require("../confirmed-pairing.cjs").createPairings(() => now);
  const create = () => pairs.control({ action: "create" });
  const claim = ({ token }, proof = "c".repeat(32)) => pairs.claim(token, proof, "test", "local", () => assert.fail());
  const expired = create();
  now += 300000;
  assert.equal(claim(expired), null);
  const cancelled = create();
  pairs.control({ ...cancelled, action: "cancel" });
  assert.equal(claim(cancelled), null);
  const failed = create();
  assert.ok(claim(failed).pending);
  for (let i = 0; i < 5; i++) assert.equal(claim(failed, "x".repeat(32)), null);
  assert.equal(claim(failed), null);
});
