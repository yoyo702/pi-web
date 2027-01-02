/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

// The hub's side (relay-link.cjs, device-certs.cjs, the hub server) against the real relay, the Go program in
// relay/, built once per run. The relay's own tests are relay/*_test.go.
const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const tls = require("node:tls");
const { test } = require("node:test");
const P = require("./protocol.cjs");
const { createRelayLink } = require("./relay-link.cjs");

const DOMAIN = "relay.test";
const SOURCE = path.join(__dirname, "..", "..", "relay");
let hasGo = true;
try { execFileSync("go", ["version"], { stdio: "ignore" }); } catch { hasGo = false; }
const skip = hasGo ? false : "needs Go to build the relay (relay/)";

let built = null;
function relayBinary() {
  if (built) return built;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tianforge-relay-bin-"));
  process.once("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  built = path.join(dir, "tianforge-relay");
  execFileSync("go", ["build", "-o", built, "."], { cwd: SOURCE, stdio: ["ignore", "ignore", "inherit"] });
  return built;
}

function certificateFor(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tianforge-relay-test-"));
  try {
    const [key, cert] = ["key.pem", "cert.pem"].map((file) => path.join(dir, file));
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "40",
      "-subj", `/CN=${name}`, "-addext", `subjectAltName=DNS:${name}`, "-keyout", key, "-out", cert], { stdio: "ignore" });
    return { key: fs.readFileSync(key, "utf8"), cert: fs.readFileSync(cert, "utf8") };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const freePort = () => new Promise((resolve) => { const server = net.createServer(); server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
const until = async (check, ms = 5000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};
/** Every name resolves to the relay on this machine. */
const lookup = (_, options, done) => options?.all ? done(null, [{ address: "127.0.0.1", family: 4 }]) : done(null, "127.0.0.1", 4);

/** A DNS server that answers TXT questions from `records` (lower-case names); other names do not exist. */
async function startDNS(t) {
  const dgram = require("node:dgram");
  const records = new Map();
  const server = dgram.createSocket("udp4");
  server.on("message", (query, from) => {
    if (query.length < 12) return;
    // The question: labels up to a zero byte, then type and class.
    let at = 12;
    const labels = [];
    while (at < query.length && query[at] !== 0) { labels.push(query.subarray(at + 1, at + 1 + query[at]).toString("latin1")); at += 1 + query[at]; }
    const question = query.subarray(12, at + 5), type = query.readUInt16BE(at + 1);
    const values = records.get(labels.join(".").toLowerCase());
    const answers = values && type === 16 ? values : [];
    const header = Buffer.alloc(12);
    query.copy(header, 0, 0, 2);
    header.writeUInt16BE(0x8400 | (values ? 0 : 3), 2);
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(answers.length, 6);
    const body = answers.map((value) => {
      const text = Buffer.from(value);
      const rr = Buffer.alloc(12);
      rr.writeUInt16BE(0xc00c, 0); rr.writeUInt16BE(16, 2); rr.writeUInt16BE(1, 4); rr.writeUInt32BE(1, 6); rr.writeUInt16BE(text.length + 1, 10);
      return Buffer.concat([rr, Buffer.from([text.length]), text]);
    });
    server.send(Buffer.concat([header, question, ...body]), from.port, from.address);
  });
  await new Promise((resolve) => server.bind(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { address: `127.0.0.1:${server.address().port}`, set: (name, ...values) => records.set(name, values) };
}

/** The Go relay for `domain`, with a certificate made here instead of Let's Encrypt. */
async function startRelay(t, domain = DOMAIN, { resolver } = {}) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "tianforge-relay-data-"));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const own = certificateFor(domain);
  fs.writeFileSync(path.join(data, "cert.pem"), own.cert);
  fs.writeFileSync(path.join(data, "key.pem"), own.key);
  const accessKey = P.newAccessKey();
  fs.writeFileSync(path.join(data, "access-key.json"), JSON.stringify({ key: accessKey }), { mode: 0o600 });
  const [port, httpPort] = [await freePort(), await freePort()];
  const child = spawn(relayBinary(), ["run"], { env: { PATH: process.env.PATH, TIANFORGE_RELAY_DOMAIN: domain, TIANFORGE_RELAY_DATA: data,
    TIANFORGE_RELAY_PORT: String(port), TIANFORGE_RELAY_HTTP_PORT: String(httpPort), TIANFORGE_RELAY_HOST: "127.0.0.1",
    TIANFORGE_RELAY_CERT: path.join(data, "cert.pem"), TIANFORGE_RELAY_KEY: path.join(data, "key.pem"), ...(resolver ? { TIANFORGE_RELAY_RESOLVER: resolver } : {}) }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
  t.after(() => child.kill("SIGKILL"));
  await until(() => output.includes("Relay ready") || child.exitCode !== null, 15_000);
  assert.match(output, /Relay ready/);
  return { child, port, httpPort, origin: `https://${domain}:${port}`, accessKey, ca: own.cert, output: () => output };
}

function startHub(t, relay, { key = relay.accessKey, issued } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tianforge-relay-hub-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seen = [];
  const site = http.createServer((req, res) => {
    seen.push({ address: req.socket.remoteAddress, encrypted: !!req.socket.encrypted, relayed: !!req.socket.relayed, host: req.headers.host });
    res.end(`hello from the hub ${req.url}`);
  });
  const link = createRelayLink({
    file: path.join(dir, "relay.json"), serve: (socket) => site.emit("connection", socket), log: { warn() {} },
    connectOptions: { lookup, ca: relay.ca },
    async issue({ name, challenges }) {
      // As Let's Encrypt does: the answer is read on port 80 under the hub's name, through the relay.
      challenges.set("check-token", "check-answer");
      const answer = await plainGet(relay.httpPort, name, "/.well-known/acme-challenge/check-token");
      challenges.delete("check-token");
      issued?.push(answer);
      return certificateFor(name);
    },
  });
  t.after(() => { link.close(); site.close(); });
  link.link(P.formatLink(relay.origin, key));
  return { link, seen, dir };
}

function plainGet(port, host, pathname) {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: pathname, headers: { host } }, (res) => {
      let body = "";
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body, location: res.headers.location }));
    }).on("error", reject);
  });
}

function browserGet(port, name, ca, pathname = "/") {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: "127.0.0.1", port, servername: name, ca });
    socket.once("error", reject);
    socket.once("secureConnect", () => {
      const certificate = socket.getPeerCertificate();
      const req = http.request({ createConnection: () => socket, path: pathname, headers: { host: name } }, (res) => {
        let body = "";
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, body, subject: certificate.subject.CN }));
      });
      req.on("error", reject);
      req.end();
    });
  });
}

test("host ids, links and access keys", () => {
  const raw = P.rawPublicKey(crypto.generateKeyPairSync("ed25519").privateKey);
  assert.equal(raw.length, 32);
  assert.ok(P.isHostId(P.hostId(raw)));
  assert.equal(P.hostId(raw), P.hostId(P.rawPublicKey(P.publicKeyFromRaw(raw))));
  const key = P.newAccessKey();
  assert.deepEqual(P.parseLink(`https://relay.example.com#key=${key}`), { origin: "https://relay.example.com", hostname: "relay.example.com", key });
  for (const bad of [`http://relay.example.com#key=${key}`, `https://relay.example.com/x#key=${key}`, "https://relay.example.com#key=tfr_short", "not a link"]) assert.equal(P.parseLink(bad), null);
  assert.ok(P.sameSecret(key, key));
  assert.ok(!P.sameSecret(key, P.newAccessKey()));
});

test("a browser reaches a hub through the relay, with TLS that ends at the hub", { skip }, async (t) => {
  const relay = await startRelay(t);
  const issued = [];
  const { link, seen, dir } = startHub(t, relay, { issued });
  await until(() => link.status().relays[0]?.state === "ready" && link.status().relays[0].certificateExpiresAt);
  const { url } = link.status().relays[0];
  assert.equal(link.status().url, url);
  const name = new URL(url).hostname;
  assert.match(name, /^[a-z2-7]{26}\.relay\.test$/);
  // The certificate check went through the relay to the hub.
  assert.deepEqual(issued.map(({ status, body }) => [status, body]), [[200, "check-answer"]]);

  const hubCertificate = JSON.parse(fs.readFileSync(path.join(dir, "relay.json"), "utf8")).certificates[name];
  const answer = await browserGet(relay.port, name, hubCertificate.cert, "/hub");
  assert.deepEqual([answer.status, answer.body, answer.subject], [200, "hello from the hub /hub", name]);
  // TLS is the hub's, and the relay cannot pass itself off as a local proxy.
  assert.deepEqual(seen.at(-1), { address: "0.0.0.0", encrypted: true, relayed: true, host: name });
  // The relay's own certificate does not do for the hub's name.
  await assert.rejects(browserGet(relay.port, name, relay.ca));

  // Port 80 under a hub's name goes to the hub too, where only checks are answered.
  assert.equal((await plainGet(relay.httpPort, name, "/hub")).status, 404);
  assert.equal(fs.statSync(path.join(dir, "relay.json")).mode & 0o777, 0o600);
  assert.ok(!JSON.stringify(link.status()).includes(relay.accessKey));
  assert.equal(link.isOwnHost(`${name}:443`), true);
  assert.equal(link.isOwnHost("other.relay.test"), false);
});

test("the relay answers for itself and refuses what is not a signed-in hub", { skip }, async (t) => {
  const relay = await startRelay(t);
  const own = await new Promise((resolve, reject) => {
    const https = require("node:https");
    https.get({ host: "127.0.0.1", port: relay.port, servername: DOMAIN, ca: relay.ca, path: "/v1", headers: { host: DOMAIN } }, (res) => {
      let body = "";
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve(JSON.parse(body)));
    }).on("error", reject);
  });
  assert.equal(own.protocol, 1);
  assert.equal((await plainGet(relay.httpPort, DOMAIN, "/x")).status, 301);
  // No hub of that id: the connection is closed.
  await assert.rejects(browserGet(relay.port, `${"a".repeat(26)}.relay.test`, relay.ca));
  await assert.rejects(browserGet(relay.port, "elsewhere.test", relay.ca));
});

test("a wrong access key is refused, and the hub says so", { skip }, async (t) => {
  const relay = await startRelay(t);
  const { link } = startHub(t, relay, { key: P.newAccessKey() });
  await until(() => link.status().relays[0]?.state === "failed");
  assert.match(link.status().relays[0].reason, /refused the access key/);
  assert.throws(() => link.link("https://relay.example.com"), /not a relay link/);
  assert.throws(() => link.unlink("https://elsewhere.test"), /not in the list/);
  assert.deepEqual(link.unlink().relays, []);
});

test("a second hub with the same identity takes the place of the first", { skip }, async (t) => {
  const relay = await startRelay(t);
  const first = startHub(t, relay);
  const stateOf = (link) => link.status().relays[0]?.state;
  await until(() => stateOf(first.link) === "ready");
  const copy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tianforge-relay-hub-")), "relay.json");
  fs.copyFileSync(path.join(first.dir, "relay.json"), copy);
  const second = createRelayLink({ file: copy, serve() {}, log: { warn() {} }, connectOptions: { lookup, ca: relay.ca }, issue: async ({ name }) => certificateFor(name) });
  t.after(() => { second.close(); fs.rmSync(path.dirname(copy), { recursive: true, force: true }); });
  await until(() => stateOf(second) === "ready" && stateOf(first.link) === "failed");
  assert.match(first.link.status().relays[0].reason, /Another hub/);
  // The first does not come back by itself, or the two would take turns; the user takes the place back.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(stateOf(second), "ready");
  assert.equal(first.link.retry().relays[0].state, "connecting");
  await until(() => stateOf(first.link) === "ready" && stateOf(second) === "failed");
});

test("a name of its own leads through any relay whose DNS check it passes, with one certificate", { skip }, async (t) => {
  const dns = await startDNS(t);
  const [a, b] = [await startRelay(t, "relay-a.test", { resolver: dns.address }), await startRelay(t, "relay-b.test", { resolver: dns.address })];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tianforge-relay-hub-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const issued = [];
  const site = http.createServer((req, res) => res.end(`hub at ${req.headers.host}`));
  const link = createRelayLink({
    file: path.join(dir, "relay.json"), serve: (socket) => site.emit("connection", socket), log: { warn() {} },
    connectOptions: { lookup, ca: [a.ca, b.ca] },
    async issue({ name, challenges }) {
      // Let's Encrypt asks whichever relay DNS gives it; for the own name that is relay A here.
      const through = name === "hub.test" || name.endsWith(".relay-a.test") ? a : b;
      const token = crypto.randomBytes(16).toString("hex");
      challenges.set(token, `answer for ${name}`);
      const answer = await new Promise((resolve, reject) => http.get({ host: "127.0.0.1", port: through.httpPort, path: `/.well-known/acme-challenge/${token}`, headers: { host: name } }, (res) => {
        let body = ""; res.on("data", (chunk) => { body += chunk; }); res.on("end", () => resolve(body));
      }).on("error", reject));
      challenges.delete(token);
      issued.push([name, answer]);
      return certificateFor(name);
    },
  });
  t.after(() => { link.close(); site.close(); });

  assert.throws(() => link.setDomain("not a name"), /such as hub.example.com/);
  link.setDomain("Hub.Test.");
  const { id, domain } = link.status();
  assert.deepEqual(domain.record, { name: "_tianforge.hub.test", type: "TXT", value: `tianforge-hub=${id}` });
  link.link(P.formatLink(a.origin, a.accessKey));
  link.link(P.formatLink(b.origin, b.accessKey));
  assert.throws(() => link.setDomain("x.relay-a.test"), /under a relay's name/);

  // Without the TXT record neither relay takes it.
  await until(() => link.status().relays.every((entry) => entry.state === "ready" && entry.domain));
  for (const entry of link.status().relays) assert.match(entry.domain.reason, /no TXT record _tianforge\.hub\.test/);
  assert.equal(link.status().domain.ready, false);

  // With it, both take it after signing in again, and one certificate is had for it.
  dns.set("_tianforge.hub.test", "unrelated", `tianforge-hub=${id}`);
  link.retry();
  await until(() => link.status().domain?.ready && link.status().relays.every((entry) => entry.certificateExpiresAt), 10_000);
  assert.deepEqual(issued.filter(([name]) => name === "hub.test"), [["hub.test", "answer for hub.test"]]);
  assert.equal(link.status().url, "https://hub.test");
  assert.deepEqual(link.status().urls.slice(1).sort(), link.status().relays.map((entry) => entry.url).sort());
  assert.equal(link.isOwnHost("hub.test:443"), true);

  const certificate = JSON.parse(fs.readFileSync(path.join(dir, "relay.json"), "utf8")).certificates["hub.test"];
  for (const relay of [a, b]) {
    const answer = await new Promise((resolve, reject) => {
      const socket = tls.connect({ host: "127.0.0.1", port: relay.port, servername: "hub.test", ca: certificate.cert });
      socket.once("error", reject);
      socket.once("secureConnect", () => {
        const subject = socket.getPeerCertificate().subject.CN;
        http.request({ createConnection: () => socket, path: "/", headers: { host: "hub.test" } }, (res) => {
          let body = ""; res.on("data", (chunk) => { body += chunk; }); res.on("end", () => resolve([subject, body]));
        }).on("error", reject).end();
      });
    });
    assert.deepEqual(answer, ["hub.test", "hub at hub.test"]);
  }

  // Another hub cannot take the name: its TXT record names this one.
  const other = createRelayLink({ file: path.join(dir, "other.json"), serve() {}, log: { warn() {} }, connectOptions: { lookup, ca: [a.ca, b.ca] }, issue: async ({ name }) => certificateFor(name) });
  t.after(() => other.close());
  other.setDomain("hub.test");
  other.link(P.formatLink(a.origin, a.accessKey));
  await until(() => other.status().relays[0]?.domain);
  assert.match(other.status().relays[0].domain.reason, /names another hub/);

  // Keep both data tunnels open independently of the control connections.
  const connected = relay => new Promise((resolve,reject) => {
    const socket = tls.connect({host:"127.0.0.1", port:relay.port, servername:"hub.test", ca:certificate.cert});
    t.after(()=>socket.destroy());
    socket.on("error",reject);
    socket.once("secureConnect",()=>resolve(socket));
  });
  const [left,right] = await Promise.all([connected(a),connected(b)]);
  // Leaving one relay keeps the other.
  for (const invalid of ["", " ", null]) assert.throws(() => link.unlink(invalid), /not in the list/);
  assert.equal(link.status().relays.length, 2);
  assert.deepEqual(link.unlink(a.origin).relays.map((entry) => entry.relay), [b.origin]);
  await until(()=>left.destroyed, 2000);
  assert.equal(right.destroyed,false);
  assert.equal(link.status().domain.ready, true);
});

test("through the relay the hub answers only devices with its certificate: fetched once by link, locked with a password, revocable", { skip }, async (t) => {
  const relay = await startRelay(t, "localhost");
  const { port, origin, accessKey } = relay;
  const own = { cert: relay.ca };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tianforge-relay-hub-server-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const identity = crypto.generateKeyPairSync("ed25519").privateKey;
  const name = `${P.hostId(P.rawPublicKey(identity))}.localhost`;
  const certificate = certificateFor(name);
  fs.mkdirSync(path.join(home, "hub"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(home, "hub", "relay.json"), JSON.stringify({ link: { origin, key: accessKey }, identity: identity.export({ type: "pkcs8", format: "pem" }), certificate }), { mode: 0o600 });
  fs.writeFileSync(path.join(home, "relay-ca.pem"), own.cert);

  const child = spawn(process.execPath, [path.join(__dirname, "..", "hub", "fixtures", "run-hub.cjs"), "start", "-p", "0"], {
    env: { PATH: process.env.PATH, HOME: home, PI_WEB_HUB_DIR: path.join(home, "hub"), PI_WEB_HUB_PASSWORD: "correct horse battery", NODE_EXTRA_CA_CERTS: path.join(home, "relay-ca.pem") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
  t.after(() => child.kill("SIGKILL"));

  await until(() => /Ready on http/.test(output) || child.exitCode !== null, 15_000);
  const hubPort = Number(/Ready on http:\/\/127\.0\.0\.1:(\d+)/.exec(output)?.[1]);
  assert.ok(hubPort, output);
  const request = (connect, host, method, pathname, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const socket = connect();
    socket.once("error", reject);
    const req = http.request({ createConnection: () => socket, method, path: pathname, headers: { host, ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => { const bytes = Buffer.concat(chunks); resolve({ status: res.statusCode, headers: res.headers, bytes, text: bytes.toString() }); });
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
  /** Through the relay, with a device's certificate or without. */
  const through = (method, pathname, options = {}) => request(() => tls.connect({ host: "127.0.0.1", port, servername: name, ca: certificate.cert, ...options.device }), name, method, pathname, options);
  /** At the hub's own port, where no certificate is asked for. */
  const direct = (method, pathname, options = {}) => request(() => net.connect(hubPort, "127.0.0.1"), `127.0.0.1:${hubPort}`, method, pathname, options);
  const password = JSON.stringify({ password: "correct horse battery" });
  // Signed in once the relay passes a connection on: until then it closes it.
  await until(() => through("GET", "/hub").then(() => true, () => false), 15_000).catch((error) => { throw new Error(`${error.message}: ${output}`); });

  // Without a certificate: no page, no sign-in, no API.
  for (const [method, pathname] of [["GET", "/hub"], ["GET", "/login"], ["POST", "/api/auth/login"], ["GET", "/api/hub/state"], ["GET", `/device-cert/${"a".repeat(43)}`]]) {
    const answer = await through(method, pathname, { headers: { "content-type": "application/json", origin: `https://${name}` }, body: method === "POST" ? password : undefined });
    assert.equal(answer.status, 403, `${method} ${pathname}`);
    assert.match(answer.text, /no certificate/);
  }

  // A device is added on the hub's own page.
  const here = { "content-type": "application/json", origin: `http://127.0.0.1:${hubPort}` };
  const session = (await direct("POST", "/api/auth/login", { headers: here, body: password })).headers["set-cookie"][0].split(";")[0];
  assert.equal(JSON.parse((await direct("GET", "/api/hub/device-certs", { headers: { ...here, cookie: session } })).text).relayUrl, `https://${name}`);
  const removeRelay = fields => {
    const body = JSON.stringify(fields);
    return direct("DELETE","/api/hub/relay",{headers:{...here,cookie:session,"content-length":Buffer.byteLength(body)},body});
  };
  for (const body of [{relay:""},{relay:"  "},{relay:origin,all:true},{}])
    assert.equal((await removeRelay(body)).status,400);
  const added = JSON.parse((await direct("POST", "/api/hub/device-certs", { headers: { ...here, cookie: session }, body: JSON.stringify({ name: "Phone" }) })).text);
  assert.match(added.password, /^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/);
  assert.ok(added.url.startsWith(`https://${name}/device-cert/`));
  assert.equal((await direct("POST", "/api/hub/device-certs", { headers: { ...here, cookie: session }, body: JSON.stringify({ name: "" }) })).status, 400);

  // The phone fetches its file through the relay, with nothing but the link.
  const file = await through("GET", new URL(added.url).pathname);
  assert.equal(file.status, 200);
  assert.equal(file.headers["content-type"], "application/x-pkcs12");
  assert.throws(() => tls.createSecureContext({ pfx: file.bytes, passphrase: "wrong" }));
  const device = { pfx: file.bytes, passphrase: added.password };
  // Only the device's own certificate is in it, and the issuer vouches for devices' sign-in only.
  const forge = require("node-forge");
  const bags = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(file.bytes.toString("binary")), added.password).getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag];
  assert.deepEqual(bags.map((bag) => bag.cert.subject.getField("CN").value), ["Phone"]);
  const issuer = new crypto.X509Certificate(JSON.parse(fs.readFileSync(path.join(home, "hub", "device-certs.json"), "utf8")).authority.cert);
  assert.ok(issuer.ca);
  assert.match(issuer.toLegacyObject().ext_key_usage?.join(",") ?? "", /^1\.3\.6\.1\.5\.5\.7\.3\.2$/);

  const login = await through("POST", "/api/auth/login", { device, headers: { "content-type": "application/json", origin: `https://${name}` }, body: password });
  assert.equal(login.status, 200, login.text);
  const cookie = login.headers["set-cookie"][0];
  assert.match(cookie, /; Secure/);
  const json = { "content-type": "application/json", origin: `https://${name}`, cookie: cookie.split(";")[0] };
  const page = await through("GET", "/hub", { device, headers: { cookie: cookie.split(";")[0] } });
  assert.deepEqual([page.status, JSON.parse(page.text)], [200, { next: "/hub" }]);
  const settings = await through("GET", "/api/hub/relay", { device, headers: json });
  assert.equal(settings.status, 200);
  assert.equal(JSON.parse(settings.text).url, `https://${name}`);
  assert.equal(JSON.parse(settings.text).relays[0].state, "ready");
  assert.ok(!settings.text.includes(accessKey));
  // With a certificate but no cookie: the sign-in, as on the hub's own port.
  assert.equal((await through("GET", "/hub", { device })).headers.location, "/login");
  // Installed: the link no longer gives the file.
  assert.equal((await through("GET", new URL(added.url).pathname)).status, 403);
  const [listed] = JSON.parse((await direct("GET", "/api/hub/device-certs", { headers: { ...here, cookie: session } })).text).devices;
  assert.equal(listed.name, "Phone");
  assert.ok(listed.installedAt);

  // A certificate of another issuer does not do.
  const stranger = certificateFor("stranger");
  assert.equal((await through("GET", "/hub", { device: { key: stranger.key, cert: stranger.cert } })).status, 403);

  // Revoked: refused at once, also a connection that is still open.
  const held = tls.connect({ host: "127.0.0.1", port, servername: name, ca: certificate.cert, ...device });
  await new Promise((resolve) => held.once("secureConnect", resolve));
  held.write(`GET /hub HTTP/1.1\r\nHost: ${name}\r\n\r\n`);
  await new Promise((resolve) => held.once("data", resolve));
  const closed = new Promise((resolve) => held.once("close", resolve));
  assert.equal((await direct("DELETE", `/api/hub/device-certs/${listed.id}`, { headers: { ...here, cookie: session } })).status, 200);
  await closed;
  assert.equal((await through("GET", "/hub", { device, headers: { cookie: cookie.split(";")[0] } })).status, 403);
  assert.deepEqual(JSON.parse((await direct("GET", "/api/hub/device-certs", { headers: { ...here, cookie: session } })).text).devices, []);
  const authorized = {...here,cookie:session};
  const extra = JSON.parse((await direct("POST","/api/hub/device-certs",{headers:authorized,body:JSON.stringify({name:"Second"})})).text);
  assert.equal((await removeRelay({all:true})).status,200);
  const offline = await direct("POST","/api/hub/device-certs",{headers:authorized,body:JSON.stringify({name:"Offline"})});
  assert.equal(offline.status,409);
  assert.equal(JSON.parse(offline.text).code,"relay_offline");
  assert.deepEqual(JSON.parse((await direct("GET","/api/hub/device-certs",{headers:authorized})).text).devices.map(d=>d.id),[extra.device.id]);
  assert.equal((await direct("DELETE",`/api/hub/device-certs/${extra.device.id}`,{headers:authorized})).status,200);
});

test("device revocation remains retryable when persisting the change fails", async t => {
  const { createDeviceCertificates } = require("./device-certs.cjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-device-save-"));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  const file = path.join(dir, "devices.json");
  const devices = createDeviceCertificates({file});
  const {device,token} = await devices.add("Test phone");
  const socket = new (require("node:stream").PassThrough)();
  devices.track(device.id,socket);
  const peer = {raw: new (require("node:crypto").X509Certificate)(JSON.parse(fs.readFileSync(file,"utf8")).devices[0].cert).raw};
  fs.renameSync(file,file+".saved");
  fs.mkdirSync(file);
  assert.throws(()=>devices.revoke(device.id));
  fs.rmdirSync(file);
  fs.renameSync(file+".saved",file);
  assert.equal(devices.list().length,1);
  assert.equal(socket.destroyed,true);
  assert.equal(devices.download(token),null);
  assert.equal(devices.deviceOf(peer),null);
  devices.revoke(device.id);
  assert.equal(createDeviceCertificates({file}).list().length,0);
});
