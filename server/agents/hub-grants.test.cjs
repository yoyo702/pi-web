"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-hub-grants-"));
const grantsFile = path.join(dir, "hub-grants.json");
const FILES = { PI_WEB_HUB_GRANTS_FILE: grantsFile, PI_WEB_AUTH_DEVICES_FILE: path.join(dir, "devices.json"), PI_WEB_REVOKED_SESSIONS_FILE: path.join(dir, "revoked.json") };
Object.assign(process.env, FILES);
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A (re)started server: new modules, no in-memory state. `keepFiles` is a restart of the same machine. */
function start({ password = "test-password", keepFiles = false } = {}) {
  delete global.__piWebAuthState;
  delete global.__piWebHubGrants;
  for (const name of ["auth", "hub-grants", "auth-devices-api"]) delete require.cache[require.resolve(`../${name}.cjs`)];
  if (!keepFiles) for (const file of Object.values(FILES)) fs.rmSync(file, { force: true });
  delete process.env.PI_WEB_PASSWORD;
  if (password) process.env.PI_WEB_PASSWORD = password;
  return { auth: require("../auth.cjs"), hubs: require("../hub-grants.cjs") };
}

function requestWith(token) {
  return { headers: token ? { cookie: `pi_web_session=${encodeURIComponent(token)}` } : {}, socket: { remoteAddress: "100.64.0.9" } };
}

function link(hubs, hubName = "dev1") {
  return hubs.redeemLinkToken(hubs.createLinkToken().token, { hubName, address: "100.64.0.9" });
}

function connect(hubs, hubName) {
  const grant = link(hubs, hubName);
  return { ...grant, token: hubs.openSession(grant.grantId, grant.secret, { origin: "100.64.0.9" }).token };
}

test("a hub link works once, for five minutes, and is not a sign-in code", (t) => {
  const { auth, hubs } = start();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { token, expiresAt } = hubs.createLinkToken();
  assert.equal(expiresAt, Date.now() + 5 * 60_000);
  assert.equal(auth.redeemPairingToken(token), null);
  assert.ok(hubs.redeemLinkToken(token, { hubName: "dev1", address: "" }));
  assert.equal(hubs.redeemLinkToken(token, { hubName: "dev1", address: "" }), null);

  const pairing = auth.createPairingToken();
  assert.equal(hubs.redeemLinkToken(pairing.token, { hubName: "dev1", address: "" }), null);
  assert.ok(auth.redeemPairingToken(pairing.token));

  const expired = hubs.createLinkToken();
  t.mock.timers.tick(5 * 60_000);
  assert.equal(hubs.redeemLinkToken(expired.token, { hubName: "dev1", address: "" }), null);
  for (const invalid of [undefined, null, "", "short", {}, "x".repeat(32)]) assert.equal(hubs.redeemLinkToken(invalid, {}), null);
});

test("only the newest 32 hub links stay valid", () => {
  const { hubs } = start();
  const links = Array.from({ length: 33 }, () => hubs.createLinkToken().token);
  assert.equal(hubs.redeemLinkToken(links[0], {}), null);
  assert.ok(hubs.redeemLinkToken(links[1], {}));
  assert.ok(hubs.redeemLinkToken(links[32], {}));
});

for (const password of ["test-password", null]) {
  const mode = password ? "with a password" : "without a password";

  test(`${mode}: a grant opens 24-hour sessions and its secret is never stored or listed`, (t) => {
    const { auth, hubs } = start({ password });
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const { grantId, secret } = link(hubs);
    for (const [id, value] of [[grantId, `${secret}x`], [grantId, ""], [grantId, undefined], ["nope", secret], [undefined, secret]]) {
      assert.equal(hubs.openSession(id, value, {}), null);
    }
    const { token, expiresAt } = hubs.openSession(grantId, secret, { origin: "100.64.0.9" });
    assert.match(token, /^h1\.[A-Za-z0-9_-]{43}$/);
    assert.equal(expiresAt, Date.now() + 24 * 60 * 60_000);
    assert.deepEqual(hubs.getSession(token), { grantId, hubName: "dev1", expiresAt });
    assert.ok(auth.getSessionFromRequest(requestWith(token)));
    assert.deepEqual(auth.getHubFromRequest(requestWith(token)), { grantId, hubName: "dev1" });
    assert.equal(auth.getHubFromRequest(requestWith("h1.unknown")), null);
    assert.equal(auth.getHubFromRequest(requestWith()), null);

    const listed = JSON.stringify([auth.listDevices(requestWith(token)), hubs.listGrants()]);
    const stored = fs.readFileSync(grantsFile, "utf8");
    for (const text of [listed, stored]) assert.equal(text.includes(secret) || text.includes(token), false);
    assert.equal(listed.includes(JSON.parse(stored).grants[0].hash), false);
    assert.equal((fs.statSync(grantsFile).mode & 0o777).toString(8), "600");

    t.mock.timers.tick(24 * 60 * 60_000);
    assert.equal(hubs.getSession(token), null);
    assert.equal(auth.getSessionFromRequest(requestWith(token)), null);
    assert.ok(hubs.openSession(grantId, secret, {}));
  });

  test(`${mode}: after a restart the old session is gone and the same grant opens a new one`, () => {
    let { auth, hubs } = start({ password });
    const { grantId, secret, token } = connect(hubs);
    ({ auth, hubs } = start({ password, keepFiles: true }));
    assert.equal(auth.getSessionFromRequest(requestWith(token)), null);
    const fresh = hubs.openSession(grantId, secret, {});
    assert.ok(auth.getSessionFromRequest(requestWith(fresh.token)));
  });

  test(`${mode}: revoking a grant ends its sessions and closes each open connection once`, () => {
    const { auth, hubs } = start({ password });
    const revoked = connect(hubs, "dev1");
    const kept = connect(hubs, "dev2");
    const second = hubs.openSession(revoked.grantId, revoked.secret, {});
    const closed = [];
    const open = (name, token) => auth.trackConnection(requestWith(token), () => closed.push(name));
    open("stream", revoked.token);
    open("terminal", second.token);
    open("other hub", kept.token);
    open("ended", revoked.token)();
    if (password) open("browser", auth.createSession().token);

    assert.equal(hubs.revokeGrant(revoked.grantId), true);
    assert.deepEqual(closed, ["stream", "terminal"]);
    assert.equal(hubs.revokeGrant(revoked.grantId), false);
    assert.deepEqual(closed, ["stream", "terminal"]);
    assert.equal(auth.getSessionFromRequest(requestWith(revoked.token)), null);
    assert.equal(auth.getHubFromRequest(requestWith(second.token)), null);
    assert.equal(hubs.openSession(revoked.grantId, revoked.secret, {}), null);
    assert.ok(auth.getSessionFromRequest(requestWith(kept.token)));
    assert.deepEqual(hubs.listGrants().map((grant) => grant.hubName), ["dev2"]);
  });

  test(`${mode}: a dead hub session is refused, other requests follow the password`, () => {
    const { auth, hubs } = start({ password });
    const { grantId, token } = connect(hubs);
    assert.equal(auth.signInRequired(requestWith(token)), false);
    hubs.revokeGrant(grantId);
    assert.equal(auth.signInRequired(requestWith(token)), true);
    assert.equal(auth.isHubRequest(requestWith(token)), true);
    assert.equal(auth.signInRequired(requestWith()), Boolean(password));
    assert.equal(auth.isHubRequest(requestWith()), false);
  });
}

test("changing, adding or removing the password ends every grant", () => {
  let { hubs } = start();
  const { grantId, secret } = link(hubs);
  ({ hubs } = start({ password: "another-password", keepFiles: true }));
  assert.equal(hubs.openSession(grantId, secret, {}), null);
  ({ hubs } = start({ password: null, keepFiles: true }));
  assert.equal(hubs.openSession(grantId, secret, {}), null);
  const open = link(hubs);
  assert.ok(hubs.openSession(open.grantId, open.secret, {}));
  ({ hubs } = start({ keepFiles: true }));
  assert.equal(hubs.openSession(open.grantId, open.secret, {}), null);
});

test("hubs are listed as devices, without their sessions, and are signed out like one", () => {
  const { auth, hubs } = start();
  const browser = auth.createSession().token;
  const { grantId, token } = connect(hubs, "dev1");
  const id = `hub:${grantId}`;
  const devices = auth.listDevices(requestWith(browser));
  assert.equal(devices.length, 2);
  const { createdAt, lastSeenAt, ...hub } = devices.find((device) => device.via === "hub");
  assert.deepEqual(hub, { id, via: "hub", name: "dev1", address: "100.64.0.9", current: false });
  assert.ok(createdAt <= lastSeenAt && lastSeenAt <= Date.now());
  assert.deepEqual(auth.listDevices(requestWith(token)).map((device) => [device.via, device.current]).sort(), [["hub", true], ["password", false]]);

  assert.equal(auth.revokeDevice(requestWith(browser), "hub:unknown"), null);
  assert.deepEqual(auth.revokeDevice(requestWith(browser), id), { current: false });
  assert.equal(auth.getSessionFromRequest(requestWith(token)), null);
  assert.equal(auth.revokeDevice(requestWith(browser), id), null);

  const self = connect(hubs, "dev2");
  const request = requestWith(self.token);
  const closed = [];
  auth.trackConnection(request, () => closed.push("the calling request"));
  auth.trackConnection(requestWith(self.token), () => closed.push("stream"));
  assert.deepEqual(auth.revokeDevice(request, `hub:${self.grantId}`), { current: true });
  assert.deepEqual(closed, ["stream"]);
});

test("signing out other devices from a browser ends every hub and unused hub links", () => {
  const { auth, hubs } = start();
  const browser = auth.createSession().token;
  const { grantId, secret, token } = connect(hubs);
  const unused = hubs.createLinkToken();
  const closed = [];
  auth.trackConnection(requestWith(token), () => closed.push("hub"));
  auth.trackConnection(requestWith(browser), () => closed.push("browser"));

  const fresh = auth.revokeOtherDevices(requestWith(browser));
  assert.ok(auth.getSessionFromRequest(requestWith(fresh.token)));
  assert.equal(auth.getSessionFromRequest(requestWith(token)), null);
  assert.equal(hubs.openSession(grantId, secret, {}), null);
  assert.equal(hubs.redeemLinkToken(unused.token, {}), null);
  assert.deepEqual(closed, ["hub"]);
});

test("signing out other devices from a hub keeps that hub and creates no browser session", () => {
  let { auth, hubs } = start();
  const browser = auth.createSession().token;
  const self = connect(hubs, "dev1");
  const other = connect(hubs, "dev2");
  const closed = [];
  for (const [name, token] of [["browser", browser], ["self", self.token], ["other", other.token]]) auth.trackConnection(requestWith(token), () => closed.push(name));

  assert.equal(auth.revokeOtherDevices(requestWith(self.token)), null);
  assert.deepEqual(closed.sort(), ["browser", "other"]);
  assert.ok(auth.getSessionFromRequest(requestWith(self.token)));
  assert.equal(auth.getSessionFromRequest(requestWith(browser)), null);
  assert.equal(auth.getSessionFromRequest(requestWith(other.token)), null);
  assert.deepEqual(auth.listDevices(requestWith(self.token)).map((device) => [device.name, device.current]), [["dev1", true]]);

  ({ auth, hubs } = start({ keepFiles: true }));
  assert.equal(auth.getSessionFromRequest(requestWith(browser)), null);
  assert.ok(hubs.openSession(self.grantId, self.secret, {}));
});

test("signing a hub session out ends only that session", () => {
  const { auth, hubs } = start();
  const { grantId, secret, token } = connect(hubs);
  const second = hubs.openSession(grantId, secret, {}).token;
  const closed = [];
  auth.trackConnection(requestWith(token), () => closed.push("first"));
  auth.trackConnection(requestWith(second), () => closed.push("second"));
  auth.revokeSessionFromRequest(requestWith(token));
  assert.deepEqual(closed, ["first"]);
  assert.equal(auth.getSessionFromRequest(requestWith(token)), null);
  assert.ok(auth.getSessionFromRequest(requestWith(second)));
});

test("use is recorded at most once a minute and never brings back a grant revoked elsewhere", (t) => {
  const { auth, hubs } = start();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { grantId, token } = connect(hubs);
  const opened = Date.now();
  t.mock.timers.tick(59_000);
  auth.getSessionFromRequest(requestWith(token));
  assert.equal(hubs.listGrants()[0].lastSeenAt, opened);
  t.mock.timers.tick(1_000);
  auth.getSessionFromRequest(requestWith(token));
  assert.equal(hubs.listGrants()[0].lastSeenAt, opened + 60_000);

  // Another pi-web of the same user shares the file.
  const stored = JSON.parse(fs.readFileSync(grantsFile, "utf8"));
  fs.writeFileSync(grantsFile, JSON.stringify({ ...stored, grants: stored.grants.filter((grant) => grant.id !== grantId) }));
  t.mock.timers.tick(60_000);
  assert.equal(auth.getSessionFromRequest(requestWith(token)), null);
  assert.deepEqual(hubs.listGrants(), []);
});

/** Collects warnings, so a test can check them and its output stays clean. */
function captureWarnings(t) {
  const warnings = [];
  t.mock.method(console, "warn", (...args) => warnings.push(args.join(" ")));
  return warnings;
}

/** Makes saving the grants file fail, and nothing else. Returns the undo. */
function blockSaving(t) {
  const temp = `${grantsFile}.${process.pid}.tmp`;
  fs.mkdirSync(temp);
  const undo = () => fs.rmSync(temp, { recursive: true, force: true });
  t.after(undo);
  return undo;
}

const UNAVAILABLE = { code: "grants_unavailable" };
const NOT_SAVED = { code: "revocation_not_saved" };

for (const password of ["test-password", null]) {
  test(`${password ? "with" : "without"} a password: a damaged grants file is an error and is never written over`, (t) => {
    const { auth, hubs } = start({ password });
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const { grantId, secret, token } = connect(hubs);
    const content = fs.readFileSync(grantsFile, "utf8");
    const stored = JSON.parse(content);
    const damages = [`${content}}`, "", "{", "null", "[]", "{}", JSON.stringify({ ...stored, key: 1 }), JSON.stringify({ ...stored, grants: [...stored.grants, { id: "1" }] })];
    for (const damaged of damages) {
      fs.writeFileSync(grantsFile, damaged);
      const warnings = captureWarnings(t);
      // Not null: that would tell the hub its grant was revoked.
      assert.throws(() => hubs.openSession(grantId, secret, {}), UNAVAILABLE);
      const unused = hubs.createLinkToken().token;
      assert.throws(() => hubs.redeemLinkToken(unused, {}), UNAVAILABLE);
      t.mock.timers.tick(60_000);
      assert.ok(auth.getSessionFromRequest(requestWith(token)));
      assert.deepEqual(auth.listDevices(requestWith(token)), []);
      assert.equal(fs.readFileSync(grantsFile, "utf8"), damaged);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /hub-grants\.json/);
      for (const part of [grantId, stored.grants[0].hash, "Unexpected"]) assert.equal(warnings[0].includes(part), false);

      // The link was not used up, and the repaired file works at once.
      fs.writeFileSync(grantsFile, content);
      assert.ok(hubs.openSession(grantId, secret, {}));
      const added = hubs.redeemLinkToken(unused, { hubName: "dev2" });
      assert.equal(hubs.redeemLinkToken(unused, {}), null);
      hubs.revokeGrant(added.grantId);
      console.warn.mock.restore();
    }
  });
}

test("a grants file that cannot be read is an error", (t) => {
  const { hubs } = start();
  const warnings = captureWarnings(t);
  const { grantId, secret } = link(hubs);
  fs.rmSync(grantsFile);
  fs.mkdirSync(grantsFile);
  try {
    assert.throws(() => hubs.openSession(grantId, secret, {}), UNAVAILABLE);
    assert.deepEqual(hubs.listGrants(), []);
  } finally { fs.rmdirSync(grantsFile); }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /EISDIR/);
});

test("ordinary sign-in works while the grants file is damaged", (t) => {
  const { auth } = start();
  captureWarnings(t);
  fs.writeFileSync(grantsFile, "{");
  const laptop = auth.createSession().token;
  const phone = auth.createSession().token;
  assert.ok(auth.getSessionFromRequest(requestWith(laptop)));
  const devices = auth.listDevices(requestWith(laptop));
  assert.equal(devices.length, 2);
  assert.deepEqual(auth.revokeDevice(requestWith(laptop), devices.find((device) => !device.current).id), { current: false });
  assert.equal(auth.getSessionFromRequest(requestWith(phone)), null);
});

for (const [problem, breakFile] of [
  ["cannot be saved", (t) => blockSaving(t)],
  ["is damaged", () => {
    const content = fs.readFileSync(grantsFile, "utf8");
    fs.writeFileSync(grantsFile, "{");
    return () => fs.writeFileSync(grantsFile, content);
  }],
]) {
  test(`revoking a hub while the grants file ${problem} disconnects it and reports the error`, (t) => {
    const { auth, hubs } = start();
    captureWarnings(t);
    const browser = auth.createSession().token;
    const revoked = connect(hubs, "dev1");
    const kept = connect(hubs, "dev2");
    const closed = [];
    for (const [name, token] of [["revoked", revoked.token], ["kept", kept.token], ["browser", browser]]) auth.trackConnection(requestWith(token), () => closed.push(name));
    const repair = breakFile(t);
    assert.throws(() => auth.revokeDevice(requestWith(browser), `hub:${revoked.grantId}`), NOT_SAVED);
    assert.deepEqual(closed, ["revoked"]);
    assert.equal(auth.getSessionFromRequest(requestWith(revoked.token)), null);
    assert.ok(auth.getSessionFromRequest(requestWith(kept.token)));

    // Still refused once the file works again, and dropped from it by the next save.
    repair();
    assert.equal(hubs.openSession(revoked.grantId, revoked.secret, {}), null);
    assert.ok(hubs.openSession(kept.grantId, kept.secret, {}));
    assert.deepEqual(hubs.listGrants().map((grant) => grant.hubName), ["dev2"]);
  });

  for (const caller of ["browser", "hub"]) {
    test(`signing out others from a ${caller} while the grants file ${problem} takes effect and reports the error`, (t) => {
      const { auth, hubs } = start();
      captureWarnings(t);
      const browser = auth.createSession().token;
      const phone = auth.createSession().token;
      const self = connect(hubs, "dev1");
      const other = connect(hubs, "dev2");
      const unused = hubs.createLinkToken().token;
      const closed = [];
      const tokens = { browser, phone, hub: self.token, other: other.token };
      for (const [name, token] of Object.entries(tokens)) auth.trackConnection(requestWith(token), () => closed.push(name));
      const repair = breakFile(t);
      let failure;
      assert.throws(() => auth.revokeOtherDevices(requestWith(tokens[caller])), (error) => { failure = error; return error.code === NOT_SAVED.code; });
      assert.deepEqual(closed.sort(), ["browser", "hub", "other", "phone"].filter((name) => name !== caller));
      assert.equal(auth.getSessionFromRequest(requestWith(phone)), null);
      assert.equal(auth.getSessionFromRequest(requestWith(other.token)), null);
      assert.equal(hubs.redeemLinkToken(unused, {}), null);
      // A browser caller stays signed in under its new session, a hub under its own.
      assert.ok(auth.getSessionFromRequest(requestWith(caller === "hub" ? self.token : failure.session.token)));
      if (caller === "hub") assert.equal(failure.session, null);

      repair();
      assert.equal(hubs.openSession(other.grantId, other.secret, {}), null);
      assert.equal(Boolean(hubs.openSession(self.grantId, self.secret, {})), caller === "hub");
      // Hubs connected from now on are not affected, even within the same millisecond.
      const fresh = connect(hubs, "dev3");
      assert.ok(auth.getSessionFromRequest(requestWith(fresh.token)));
      // Saving anything drops what was revoked, so a restart cannot bring it back.
      const restarted = start({ keepFiles: true }).hubs;
      assert.equal(restarted.openSession(other.grantId, other.secret, {}), null);
    });
  }
}

test("a revoked hub that could not be removed from the file stays listed until it is", (t) => {
  const { auth, hubs } = start();
  const warnings = captureWarnings(t);
  const browser = auth.createSession().token;
  const { grantId } = connect(hubs, "dev1");
  const repair = blockSaving(t);
  for (let attempt = 0; attempt < 2; attempt += 1) assert.throws(() => auth.revokeDevice(requestWith(browser), `hub:${grantId}`), NOT_SAVED);
  assert.equal(warnings.length, 1);
  assert.deepEqual(hubs.listGrants().map((grant) => grant.grantId), [grantId]);
  repair();
  assert.deepEqual(auth.revokeDevice(requestWith(browser), `hub:${grantId}`), { current: false });
  assert.deepEqual(hubs.listGrants(), []);
});

for (const [first, revokeFirst] of [
  ["one hub", (hubs, unsaved) => hubs.revokeGrant(unsaved)],
  ["all hubs but one", (hubs, _unsaved, other) => hubs.revokeAllExcept(other)],
]) {
  test(`revoking ${first} without being able to save it is made up for by the next revocation`, (t) => {
    captureWarnings(t);
    for (const [next, revokeNext, expected] of [
      ["another hub", (hubs, _unsaved, other) => hubs.revokeGrant(other), true],
      ["the same hub", (hubs, unsaved) => hubs.revokeGrant(unsaved), true],
      ["an unknown hub", (hubs) => hubs.revokeGrant("unknown"), false],
      ["all hubs", (hubs) => hubs.revokeAllExcept(null), undefined],
    ]) {
      let { hubs } = start();
      const unsaved = link(hubs, "dev1");
      const other = link(hubs, "dev2");
      const repair = blockSaving(t);
      assert.throws(() => revokeFirst(hubs, unsaved.grantId, other.grantId), NOT_SAVED);
      assert.equal(hubs.listGrants().length, 2);
      repair();
      assert.equal(revokeNext(hubs, unsaved.grantId, other.grantId), expected, next);
      assert.equal(hubs.openSession(unsaved.grantId, unsaved.secret, {}), null, next);
      assert.equal(hubs.listGrants().some((grant) => grant.grantId === unsaved.grantId), false, next);
      ({ hubs } = start({ keepFiles: true }));
      assert.equal(hubs.openSession(unsaved.grantId, unsaved.secret, {}), null, next);
    }
  });
}

test("a revoked grant is only remembered while it is in the file", (t) => {
  const { hubs } = start();
  captureWarnings(t);
  const { revoked } = global.__piWebHubGrants;
  const [first, second] = [link(hubs, "dev1"), link(hubs, "dev2")];
  assert.equal(hubs.revokeGrant("unknown"), false);
  assert.equal(hubs.revokeGrant(first.grantId), true);
  assert.deepEqual([...revoked], []);
  const repair = blockSaving(t);
  assert.throws(() => hubs.revokeGrant(second.grantId), NOT_SAVED);
  repair();
  assert.deepEqual([...revoked], [second.grantId]);
  assert.equal(hubs.openSession(second.grantId, second.secret, {}), null);
  assert.equal(hubs.revokeGrant("unknown"), false);
  assert.deepEqual([...revoked], []);
  assert.deepEqual(hubs.listGrants(), []);
});

test("hub names are short plain text", () => {
  const { hubs } = start();
  link(hubs, "  dev\u0000\n1\u202e  ");
  link(hubs, "x".repeat(200));
  link(hubs, { toString: () => "object" });
  assert.deepEqual(hubs.listGrants().map((grant) => grant.hubName), ["dev 1", "x".repeat(60), "Hub"]);
});
