"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-auth-devices-"));
const devicesFile = path.join(dir, "devices.json");
const revokedFile = path.join(dir, "revoked.json");
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

function loadFreshAuth({ keepFiles = false } = {}) {
  // Simulate a server restart: new module instance and no in-memory state.
  delete global.__piWebAuthState;
  delete require.cache[require.resolve("../auth.cjs")];
  delete require.cache[require.resolve("../auth-devices-api.cjs")];
  if (!keepFiles) { fs.rmSync(devicesFile, { force: true }); fs.rmSync(revokedFile, { force: true }); }
  process.env.PI_WEB_PASSWORD = "test-password";
  process.env.PI_WEB_AUTH_DEVICES_FILE = devicesFile;
  process.env.PI_WEB_REVOKED_SESSIONS_FILE = revokedFile;
  return require("../auth.cjs");
}

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36";
const PHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

function requestWith(token, auth, userAgent = MAC) {
  return { headers: { cookie: `${auth.COOKIE_NAME}=${encodeURIComponent(token)}`, "user-agent": userAgent }, socket: { remoteAddress: "192.168.1.20" } };
}

function signIn(auth, userAgent, via = "password") {
  return auth.createSession(auth.requestMeta({ headers: { "user-agent": userAgent }, socket: { remoteAddress: "192.168.1.20" } }, via)).token;
}

test("lists signed-in devices, marks the caller's, and survives a restart without storing tokens", () => {
  let auth = loadFreshAuth();
  const laptop = signIn(auth, MAC);
  const phone = signIn(auth, PHONE, "pair");
  const devices = auth.listDevices(requestWith(laptop, auth));
  assert.equal(devices.length, 2);
  assert.deepEqual(devices.map((device) => [device.userAgent, device.via, device.current]).sort(), [[MAC, "password", true], [PHONE, "pair", false]]);
  assert.equal(devices[0].address, "192.168.1.20");
  assert.equal("hash" in devices[0], false);
  const stored = fs.readFileSync(devicesFile, "utf8");
  assert.equal(stored.includes(laptop) || stored.includes(phone), false);
  assert.equal((fs.statSync(devicesFile).mode & 0o777).toString(8), "600");

  auth = loadFreshAuth({ keepFiles: true });
  assert.equal(auth.listDevices(requestWith(phone, auth)).length, 2);
});

test("signing a device out stops it at once, even while its session is cached", () => {
  const auth = loadFreshAuth();
  const laptop = signIn(auth, MAC);
  const phone = signIn(auth, PHONE);
  assert.ok(auth.getSessionFromRequest(requestWith(phone, auth, PHONE)));
  const phoneId = auth.listDevices(requestWith(laptop, auth)).find((device) => !device.current).id;

  assert.deepEqual(auth.revokeDevice(requestWith(laptop, auth), phoneId), { current: false });
  assert.equal(auth.getSessionFromRequest(requestWith(phone, auth, PHONE)), null);
  assert.ok(auth.getSessionFromRequest(requestWith(laptop, auth)));
  assert.equal(auth.revokeDevice(requestWith(laptop, auth), phoneId), null);
  assert.deepEqual(auth.listDevices(requestWith(laptop, auth)).map((device) => device.current), [true]);

  const laptopId = auth.listDevices(requestWith(laptop, auth))[0].id;
  assert.deepEqual(auth.revokeDevice(requestWith(laptop, auth), laptopId), { current: true });
  assert.equal(auth.getSessionFromRequest(requestWith(laptop, auth)), null);
});

test("signing out other devices keeps only the caller, with a fresh session, across restarts", () => {
  let auth = loadFreshAuth();
  const laptop = signIn(auth, MAC);
  const phone = signIn(auth, PHONE);
  const fresh = auth.revokeOtherDevices(requestWith(laptop, auth));
  assert.equal(auth.getSessionFromRequest(requestWith(phone, auth, PHONE)), null);
  assert.equal(auth.getSessionFromRequest(requestWith(laptop, auth)), null);
  assert.ok(auth.getSessionFromRequest(requestWith(fresh.token, auth)));
  assert.deepEqual(auth.listDevices(requestWith(fresh.token, auth)).map((device) => [device.userAgent, device.current]), [[MAC, true]]);

  auth = loadFreshAuth({ keepFiles: true });
  assert.equal(auth.getSessionFromRequest(requestWith(phone, auth, PHONE)), null);
  assert.ok(auth.getSessionFromRequest(requestWith(fresh.token, auth)));
  // Later sign-ins are not affected by the cutoff.
  assert.ok(auth.getSessionFromRequest(requestWith(signIn(auth, PHONE), auth, PHONE)));
});

test("a session from before the device list appears on first use", () => {
  let auth = loadFreshAuth();
  const old = signIn(auth, MAC);
  fs.rmSync(devicesFile);
  auth = loadFreshAuth({ keepFiles: true });
  assert.deepEqual(auth.listDevices(requestWith(old, auth)), []);
  assert.ok(auth.getSessionFromRequest(requestWith(old, auth, PHONE)));
  assert.deepEqual(auth.listDevices(requestWith(old, auth)).map((device) => [device.userAgent, device.via, device.current]), [[PHONE, "unknown", true]]);
});

function fakeResponse() {
  const res = { status: 0, headers: {}, body: null };
  res.writeHead = (status, headers) => { res.status = status; res.headers = headers; };
  res.end = (text) => { res.body = JSON.parse(text); };
  return res;
}

function apiRequest(token, auth, method, body) {
  const req = require("node:stream").Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
  Object.assign(req, requestWith(token, auth), { method });
  return req;
}

test("the devices API lists, signs out one device and signs out the others", async () => {
  const auth = loadFreshAuth();
  const api = require("../auth-devices-api.cjs");
  const url = (pathname) => new URL(`https://pi.test${pathname}`);
  const laptop = signIn(auth, MAC);
  signIn(auth, PHONE);

  let res = fakeResponse();
  await api.handle(apiRequest(laptop, auth, "GET"), res, url("/api/auth/devices"));
  assert.equal(res.status, 200);
  assert.equal(res.body.passwordRequired, true);
  assert.equal(res.body.devices.length, 2);
  const phoneId = res.body.devices.find((device) => !device.current).id;

  res = fakeResponse();
  await api.handle(apiRequest(laptop, auth, "POST", { id: phoneId }), res, url("/api/auth/devices/revoke"));
  assert.deepEqual([res.status, res.body, res.headers["Set-Cookie"]], [200, { current: false }, undefined]);
  res = fakeResponse();
  await api.handle(apiRequest(laptop, auth, "POST", { id: phoneId }), res, url("/api/auth/devices/revoke"));
  assert.equal(res.status, 404);

  signIn(auth, PHONE);
  res = fakeResponse();
  await api.handle(apiRequest(laptop, auth, "POST"), res, url("/api/auth/devices/revoke-others"));
  assert.equal(res.status, 200);
  assert.match(res.headers["Set-Cookie"], /^pi_web_session=v1\..*; Secure$/);
  assert.deepEqual(res.body.devices.map((device) => device.current), [true]);

  const fresh = decodeURIComponent(/^pi_web_session=([^;]+)/.exec(res.headers["Set-Cookie"])[1]);
  const freshId = auth.listDevices(requestWith(fresh, auth))[0].id;
  res = fakeResponse();
  await api.handle(apiRequest(fresh, auth, "POST", { id: freshId }), res, url("/api/auth/devices/revoke"));
  assert.deepEqual(res.body, { current: true });
  assert.match(res.headers["Set-Cookie"], /Max-Age=0/);
});

test("signing a device out closes the streams and terminals it still has open", () => {
  const auth = loadFreshAuth();
  const IPAD = PHONE.replace("iPhone", "iPad");
  const laptop = signIn(auth, MAC);
  const phone = signIn(auth, PHONE);
  const tablet = signIn(auth, IPAD);
  const closed = [];
  const open = (name, token) => auth.trackConnection(requestWith(token, auth), () => closed.push(name));
  open("laptop-stream", laptop);
  open("phone-stream", phone);
  open("tablet-stream", tablet);
  open("phone-terminal", phone)(); // already ended: not closed again
  // The request doing the signing out still has to answer, so it is never closed.
  const call = (token, action) => {
    const req = requestWith(token, auth);
    const untrack = auth.trackConnection(req, () => closed.push("the calling request"));
    try { return action(req); } finally { untrack(); }
  };

  const phoneId = auth.listDevices(requestWith(laptop, auth)).find((device) => device.userAgent === PHONE).id;
  call(laptop, (req) => auth.revokeDevice(req, phoneId));
  assert.deepEqual(closed, ["phone-stream"]);

  // Everything else goes; the caller's own connections move to its new session.
  const fresh = call(laptop, (req) => auth.revokeOtherDevices(req));
  assert.deepEqual(closed, ["phone-stream", "tablet-stream"]);

  call(fresh.token, (req) => auth.revokeSessionFromRequest(req));
  assert.deepEqual(closed, ["phone-stream", "tablet-stream", "laptop-stream"]);
});
