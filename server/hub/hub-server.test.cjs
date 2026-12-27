"use strict";
/* eslint-disable @typescript-eslint/no-require-imports */

const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { WebSocket } = require("ws");
const { parseHubOptions, parseLaunchOptions } = require("../../bin/pi-web-options.js");
const { startFakeMachine, createCertificate } = require("./fixtures/fake-machine.cjs");

const PASSWORD = "correct horse battery";
const until = async (condition, what = String(condition), ms = 5000) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await condition();
    if (value) return value;
    assert.ok(Date.now() < deadline, `not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
/** An event that has to happen soon; a listener added now, not when it is awaited. */
const soon = (emitter, event) => {
  const happened = once(emitter, event);
  return Promise.race([happened, new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error(`no ${event} within 8 s`)), 8000); happened.catch(() => {}).finally(() => clearTimeout(timer)); })]);
};
const listen = (server, port, host = "127.0.0.1") => new Promise((resolve, reject) => server.once("error", reject).listen(port, host, () => resolve(server)));
const closed = (server) => new Promise((resolve) => server.close(resolve));

/** The first of eight free ports in a row, below the range the system hands out itself. */
async function freePorts() {
  for (;;) {
    const first = 31000 + Math.floor(Math.random() * 1700) * 10;
    try {
      for (let port = first; port < first + 8; port += 1) await closed(await listen(net.createServer(), port));
      return first;
    } catch { /* one is in use */ }
  }
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-test-hub-server-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Runs the hub until it ends: { code, output }. */
async function runHub(t, { args = ["start", "-p", "0"], env = {}, home = tempDir(t) } = {}) {
  const child = spawnHub(t, args, { PI_WEB_HUB_DIR: path.join(home, "hub"), HOME: home, ...env });
  const [code] = await soon(child.process, "exit");
  return { code, output: child.output() };
}

function spawnHub(t, args, env) {
  const child = spawn(process.execPath, [path.join(__dirname, "fixtures", "run-hub.cjs"), ...args], {
    env: { PATH: process.env.PATH, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
  t.after(() => { child.kill("SIGKILL"); });
  return { process: child, output: () => output };
}

/** HTTP and WebSocket requests of one browser to this computer. */
function browser(protocol, hubPort, cookies = "") {
  const client = {
    cookies,
    open(method, url, { port = hubPort, headers = {}, body } = {}) {
      const request = (protocol === "https" ? https : http).request({ host: "127.0.0.1", port, method, path: url, agent: false, rejectUnauthorized: false, headers: { ...(client.cookies ? { cookie: client.cookies } : {}), ...headers } });
      const response = new Promise((resolve, reject) => request.on("response", resolve).on("error", reject));
      response.catch(() => {});
      request.on("socket", (socket) => socket.on("error", () => {}));
      request.end(body);
      return response;
    },
    async call(method, url, options) {
      const response = await client.open(method, url, options);
      let text = "";
      for await (const chunk of response.setEncoding("utf8")) text += chunk;
      let parsed = text;
      try { parsed = JSON.parse(text); } catch { /* text */ }
      return { status: response.statusCode, headers: response.headers, body: parsed, text };
    },
    get: (url, options) => client.call("GET", url, options),
    /** With the headers of a page on the port, unless told otherwise; null leaves one out. */
    send(method, url, body, { headers, ...options } = {}) {
      const all = { origin: `${protocol}://127.0.0.1:${options.port ?? hubPort}`, "content-type": "application/json", ...headers };
      return client.call(method, url, { ...options, headers: Object.fromEntries(Object.entries(all).filter(([, value]) => value !== null)), body: method === "GET" ? undefined : JSON.stringify(body) });
    },
    post: (url, body, options) => client.send("POST", url, body, options),
    async signIn(password = PASSWORD) {
      const { status, headers } = await client.post("/api/auth/login", { password });
      assert.equal(status, 200);
      client.cookies = headers["set-cookie"][0].split(";")[0];
      return client;
    },
    /** The states of /api/hub/events as they arrive: { states, closed }. */
    async events() {
      const response = await client.open("GET", "/api/hub/events");
      const stream = { states: [], closed: false, status: response.statusCode, headers: response.headers, text: "" };
      let rest = "";
      response.setEncoding("utf8").on("error", () => {}).on("close", () => { stream.closed = true; }).on("data", (chunk) => {
        stream.text += chunk;
        rest += chunk;
        for (let end; (end = rest.indexOf("\n\n")) >= 0; rest = rest.slice(end + 2)) {
          if (!rest.startsWith("data: ")) continue;
          const event = JSON.parse(rest.slice(6, end));
          assert.equal(event.type, "state");
          stream.states.push(event.state);
        }
      });
      await until(() => stream.states.length, "the first state");
      return stream;
    },
    webSocket(port, url = "/api/terminals/1/stream", headers = {}) {
      const socket = new WebSocket(`${protocol === "https" ? "wss" : "ws"}://127.0.0.1:${port}${url}`, { rejectUnauthorized: false, headers: { cookie: client.cookies, origin: `${protocol}://127.0.0.1:${port}`, ...headers } });
      socket.on("error", () => {});
      return socket;
    },
  };
  return client;
}

/** A running hub with a signed-in browser. Its first machine gets `firstPort`. */
async function useHub(t, { args = [], mode = "start", env = {}, home = tempDir(t), firstPort, tls = null, password = PASSWORD } = {}) {
  const dir = path.join(home, "hub");
  if (!fs.existsSync(path.join(dir, "hub.json"))) {
    firstPort ??= await freePorts();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, "hub.json"), JSON.stringify({ nextPort: firstPort, machines: [], bar: [] }), { mode: 0o600 });
  }
  if (tls) {
    for (const name of ["key", "cert"]) fs.writeFileSync(path.join(home, `${name}.pem`), tls[name]);
    env = { ...env, PI_WEB_HTTPS_CERT: path.join(home, "cert.pem"), PI_WEB_HTTPS_KEY: path.join(home, "key.pem") };
  }
  const child = spawnHub(t, [mode, "-p", "0", ...args], { PI_WEB_HUB_MACHINE_UI: "frames", PI_WEB_HUB_DIR: dir, HOME: home, PI_WEB_HUB_PASSWORD: password, ...env });
  const ready = /Ready on (https?):\/\/\S*:(\d+)/;
  await until(() => { assert.equal(child.process.exitCode, null, child.output()); return ready.test(child.output()); }, "the hub is ready");
  const [, protocol, port] = ready.exec(child.output());
  const anonymous = () => browser(protocol, Number(port));
  const user = await anonymous().signIn(password);
  const state = async () => (await user.get("/api/hub/state")).body;
  const machineState = async (id) => (await state()).machines.find((machine) => machine.id === id);
  return {
    ...user, user, anonymous, state, machineState, child, home, dir, port: Number(port), firstPort,
    /** hub.json as it is. */
    saved: () => JSON.parse(fs.readFileSync(path.join(dir, "hub.json"), "utf8")),
    /** Until the machine's connection (or code) is this one. */
    reaches: (id, value) => until(async () => { const machine = await machineState(id); return (machine?.code ?? machine?.connection) === value && machine; }, `${id} is ${value}`),
    async stop(signal = "SIGTERM") {
      child.process.kill(signal);
      if (child.process.exitCode === null) await soon(child.process, "exit");
      return child.process.exitCode;
    },
  };
}

async function useMachine(t, options) {
  const machine = await startFakeMachine(options);
  t.after(() => machine.close());
  machine.link = (token = "link-1", address = machine.address) => `${address}/hub-link#token=${token}`;
  return machine;
}

/** Adds the machine by its link; returns it as the hub lists it. */
async function add(hub, machine, fields = {}) {
  const { status, body } = await hub.post("/api/hub/machines", { link: machine.link(), ...fields });
  assert.equal(status, 201, JSON.stringify(body));
  return body.machine;
}

const PROJECT = { projectRoot: "/home/me/app", cwd: "/home/me/app", label: "app", state: "working", working: 1, approval: 0, failed: 0 };

// Starting

test("without a password the hub does not start, whatever pi-web's password is", async (t) => {
  const home = tempDir(t);
  const { code, output } = await runHub(t, { home, env: { PI_WEB_PASSWORD: "pi-web's" } });
  assert.equal(code, 1);
  assert.match(output, /PI_WEB_HUB_PASSWORD must be set/);
  assert.equal(fs.existsSync(path.join(home, "hub")), false);
});

test("beyond this computer the hub needs HTTPS or an explicit permission", async (t) => {
  const args = ["start", "-p", "0", "-H", "0.0.0.0"];
  const { code, output } = await runHub(t, { args, env: { PI_WEB_HUB_PASSWORD: PASSWORD } });
  assert.equal(code, 1);
  assert.match(output, /HTTPS.*PI_WEB_HUB_ALLOW_HTTP=1/s);
  assert.doesNotMatch(output, new RegExp(PASSWORD));
  const hub = await useHub(t, { args: ["-H", "0.0.0.0"], env: { PI_WEB_HUB_ALLOW_HTTP: "1" } });
  assert.match(hub.child.output(), /WARNING.*plain HTTP/s);
});

test("a wrong port, or one in use, ends the start with its reason", async (t) => {
  const env = { PI_WEB_HUB_PASSWORD: PASSWORD };
  assert.match((await runHub(t, { args: ["start", "-p", "70000"], env })).output, /port/i);
  const other = await listen(net.createServer(), 0);
  t.after(() => closed(other));
  const { code, output } = await runHub(t, { args: ["start", "-p", String(other.address().port)], env });
  assert.equal(code, 1);
  assert.match(output, /already in use/);
});

test("a data folder that others can open is reported, not changed", async (t) => {
  const home = tempDir(t);
  const dir = path.join(home, "hub");
  fs.mkdirSync(dir);
  fs.chmodSync(dir, 0o755);
  const open = await useHub(t, { home });
  assert.match(open.child.output(), /WARNING.*hub.*0700/);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o755);
  const own = await useHub(t);
  assert.doesNotMatch(own.child.output(), /0700/);
});

test("damaged data stops the start and stays as it is", async (t) => {
  const device = { hash: "h", id: "h", expiresAt: 1 };
  for (const [name, content] of [
    ...["hub.json", "auth-devices.json", "revoked-sessions.json"].flatMap((file) => ['{"secret-1', "", "null", "[]", '"x"'].map((text) => [file, text])),
    ...[{}, { devices: [] }, { notBefore: "x", devices: [] }, { notBefore: 1 }, { notBefore: 1, devices: {} }, ...[null, { ...device, hash: 1 }, { ...device, id: undefined }, { ...device, expiresAt: "1" }].map((entry) => ({ notBefore: 1, devices: [device, entry] }))].map((value) => ["auth-devices.json", JSON.stringify(value)]),
    ...[{ h: "1" }, { h: 1, i: null }].map((value) => ["revoked-sessions.json", JSON.stringify(value)]),
  ]) {
    const home = tempDir(t);
    const file = path.join(home, "hub", name);
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, content);
    const { code, output } = await runHub(t, { home, env: { PI_WEB_HUB_PASSWORD: PASSWORD } });
    assert.equal(code, 1, `${name}: ${content}`);
    assert.match(output, new RegExp(`${name}.*damaged`));
    assert.doesNotMatch(output, /secret-1/);
    assert.equal(fs.readFileSync(file, "utf8"), content);
  }
});

test("nobody else sees the password: not this process, not its children, no log", async (t) => {
  const hub = await useHub(t, { env: { PI_WEB_PASSWORD: "pi-web's" } });
  const { body } = await hub.get("/hub?env");
  for (const env of [body.own, body.child]) {
    assert.doesNotMatch(JSON.stringify(env), /correct horse|pi-web's/);
    assert.equal("PI_WEB_PASSWORD" in env || "PI_WEB_HUB_PASSWORD" in env, false);
  }
  assert.equal((await hub.anonymous().post("/api/auth/login", { password: "pi-web's" })).status, 401);
  assert.doesNotMatch(hub.child.output(), /correct horse|pi-web's/);
});

test("nor does the program that opens the browser", async (t) => {
  const dir = tempDir(t);
  // The real launcher, with other servers and another `open`, which note their environment.
  fs.cpSync(path.join(__dirname, "../../bin"), path.join(dir, "bin"), { recursive: true });
  for (const name of [".next", "server/hub", "tools"]) fs.mkdirSync(path.join(dir, name), { recursive: true });
  fs.copyFileSync(path.join(__dirname, "../node-options.cjs"), path.join(dir, "server/node-options.cjs"));
  const note = (name) => `require("node:fs").writeFileSync(${JSON.stringify(path.join(dir, name))}, JSON.stringify(process.env));`;
  for (const [file, name] of [["server/hub/hub-server.cjs", "hub"], ["server/pi-web-server.js", "pi-web"]]) fs.writeFileSync(path.join(dir, file), `${note(name)} console.log("Ready"); setInterval(() => {}, 1000);`);
  for (const name of ["open", "xdg-open"]) fs.writeFileSync(path.join(dir, "tools", name), `#!${process.execPath}\n${note("opener")}`, { mode: 0o755 });
  const read = (name) => until(() => { try { return JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")); } catch { return null; } }, name);
  for (const [args, server, variable] of [[["hub"], "hub", "PI_WEB_HUB_PASSWORD"], [[], "pi-web", "PI_WEB_PASSWORD"]]) {
    fs.rmSync(path.join(dir, "opener"), { force: true });
    const launcher = spawn(process.execPath, [path.join(dir, "bin/pi-web.js"), ...args], { env: { PATH: path.join(dir, "tools"), PI_WEB_HUB_PASSWORD: PASSWORD, PI_WEB_PASSWORD: PASSWORD }, stdio: "ignore" });
    t.after(() => launcher.kill());
    assert.equal((await read(server))[variable], PASSWORD);
    assert.doesNotMatch(JSON.stringify(await read("opener")), new RegExp(PASSWORD));
    launcher.kill();
    await soon(launcher, "exit");
  }
});

test("Next does not load pi-web's endpoints into the hub when it starts", () => {
  // With Next's own loader, as the server uses it in production. It keeps its result, so each case needs a process.
  const preloads = (setup) => JSON.parse(execFileSync(process.execPath, ["-e", `${setup}
    const { default: loadConfig } = require("next/dist/server/config");
    const { PHASE_PRODUCTION_SERVER } = require("next/constants");
    loadConfig(PHASE_PRODUCTION_SERVER, process.cwd(), { silent: true }).then((config) => console.log(JSON.stringify([config.experimental.preloadEntriesOnStart, config.experimental.turbopackMemoryLimit > 0])));
  `], { cwd: path.join(__dirname, "../.."), encoding: "utf8" }));
  assert.deepEqual(preloads("globalThis.__piWebHub = true;"), [false, true]);
  assert.deepEqual(preloads(""), [true, true]);
});

test("the same user's pi-web data is a warning, not an obstacle", async (t) => {
  const home = tempDir(t);
  fs.mkdirSync(path.join(home, ".pi-web"));
  fs.writeFileSync(path.join(home, ".pi-web", "projects.json"), "{}");
  assert.match((await useHub(t, { home })).child.output(), /WARNING.*same.*user/s);
  assert.doesNotMatch((await useHub(t)).child.output(), /WARNING/);
});

test("the subcommand has its own defaults, pi-web's options stay", () => {
  assert.deepEqual(parseHubOptions([], { PORT: "1", PI_WEB_HOSTNAME: "0.0.0.0" }), { port: "30140", hostname: "127.0.0.1", openBrowser: true });
  assert.deepEqual(parseHubOptions(["-p", "5", "-H", "h", "--no-open"], {}), { port: "5", hostname: "h", openBrowser: false });
  assert.equal(parseHubOptions([], { PI_WEB_NO_OPEN: "1" }).openBrowser, false);
  assert.deepEqual(parseLaunchOptions([], { PORT: "1", PI_WEB_HOSTNAME: "h" }), { port: "1", hostname: "h", openBrowser: true });
});

// The main port

test("only the hub's own paths exist, however another one is written", async (t) => {
  const hub = await useHub(t);
  const paths = [
    "/api/sessions", "/api/sessions/", "/api/files/etc/passwd", "/api/agent/new", "/api/hub-link/create", "/api/terminals", "/api/auth/pair", "/api/auth/devicesx", "/pair", "/sw.js", "/instance-icon/1.png",
    "/%61pi/sessions", "/api%2fsessions", "/api/hub/../sessions", "/api/hub/%2e%2e/sessions", "/api/hub/..%2fsessions", "/hub/../api/sessions", "//api/sessions", "/\\api/sessions", "/.//api/sessions",
    "/_next/image?url=%2Fapi%2Fsessions&w=64&q=75", "/_next/data/x/api/sessions.json", "/_next/mcp", "/_next", "/_next/static/../../api/sessions", "/_next/static/..%2f..%2fapi/sessions", "/_next/static/%2e%2e/%2e%2e/api/sessions", "/_next/static/..%5c..%5capi", "/_next/static/%252e%252e/x", "/_next/static//x", "/_next/static/%zz",
    "/hub/", "/hub/x", "/HUB", "/%68ub", "/hub%3f", "/api/hub", "/api/hub/", "/api/hub/state/", "/api/hub/unknown", "/api/hub/%73tate", "/login/", "/index", `http://127.0.0.1:${hub.port}/hub`, "http://evil.test/api/sessions",
  ];
  for (const client of [hub, hub.anonymous()]) {
    for (const url of paths) for (const method of ["GET", "POST"]) assert.equal((await client.call(method, url)).status, 404, `${method} ${url}`);
  }
  const passed = ["/hub", "/hub?_rsc=1", "/_next/static/chunks/%5Broot%5D__a.js?v=1", "/favicon.ico", "/manifest.webmanifest", "/icon-192.png", "/icon-512.png", "/apple-touch-icon.png", "/instance-icon/180.png?instance=x"];
  for (const url of passed) assert.deepEqual((await hub.get(url)).body, { next: url });
  assert.deepEqual((await hub.get("/hub?log")).body, [...passed, "/hub?log"].map((url) => `GET ${url}`));
  assert.equal((await hub.post("/hub", {})).status, 405);
  const root = await hub.get("/");
  assert.deepEqual([root.status, root.headers.location], [302, "/hub"]);
  // Nobody may lay a page of their own over the hub.
  assert.equal((await hub.get("/hub")).headers["content-security-policy"], "frame-ancestors 'none'");
});

test("everything but signing in and static files needs a sign-in", async (t) => {
  const hub = await useHub(t);
  const visitor = hub.anonymous();
  for (const url of ["/", "/hub"]) {
    const { status, headers } = await visitor.get(url);
    assert.deepEqual([status, headers.location], [302, "/login"]);
  }
  for (const [method, url] of [["GET", "/api/hub/state"], ["GET", "/api/hub/events"], ["POST", "/api/hub/machines"], ["PATCH", "/api/hub/machines/x"], ["POST", "/api/hub/bar"], ["GET", "/api/auth/devices"], ["POST", "/api/client-error"]]) {
    assert.equal((await visitor.send(method, url, {})).status, 401, url);
  }
  assert.equal((await visitor.get("/_next/static/x.js")).status, 200);
  assert.match((await visitor.get("/login")).text, /all machines connected to this hub/);
  assert.deepEqual((await visitor.get("/api/auth/session")).body, { authenticated: false, passwordRequired: true });
  assert.equal((await hub.get("/hub", { headers: { host: "evil.test" } })).status, 421);
  for (let attempt = 0; attempt < 8; attempt += 1) assert.equal((await visitor.post("/api/auth/login", { password: "x" })).status, 401);
  assert.equal((await visitor.post("/api/auth/login", { password: PASSWORD })).status, 429);
});

test("another origin can neither change nor read anything", async (t) => {
  const hub = await useHub(t);
  const machine = await useMachine(t);
  const { id, port } = await add(hub, machine);
  // Pages of a machine have the hub's cookie too.
  for (const headers of [{ origin: `http://127.0.0.1:${port}` }, { origin: "null" }, { origin: null, "sec-fetch-site": "same-site" }]) {
    for (const [method, url, body] of [
      ["GET", "/api/hub/state"], ["GET", "/api/hub/events"], ["GET", `/api/hub/machines/${id}/certificate`], ["POST", "/api/hub/machines", { link: machine.link("link-2") }], ["PATCH", `/api/hub/machines/${id}`, { name: "x" }],
      ["DELETE", `/api/hub/machines/${id}`], ["POST", `/api/hub/machines/${id}/retry`], ["POST", "/api/hub/machines/order", {}], ["POST", "/api/hub/bar", {}], ["POST", "/api/auth/logout"], ["POST", "/api/auth/devices/revoke-others"],
    ]) assert.equal((await hub.send(method, url, body, { headers })).status, 403, `${method} ${url}`);
  }
  assert.equal((await hub.state()).machines.length, 1);
});

test("the main port only takes the WebSocket of Next's hot reload, in development", async (t) => {
  const answer = (hub, url, headers) => new Promise((resolve) => {
    const socket = hub.user.webSocket(hub.port, url, headers);
    socket.on("open", () => { resolve(101); socket.terminate(); }).on("unexpected-response", (_req, res) => { resolve(res.statusCode); res.destroy(); }).on("error", (error) => resolve(/Sec-WebSocket-Accept/.test(error.message) ? 101 : error.message));
  });
  const development = await useHub(t, { mode: "dev" });
  assert.equal(await answer(development, "/_next/webpack-hmr?id=1"), 101);
  assert.equal(await answer(development, "/_next/webpack-hmr", { cookie: "" }), 401);
  assert.equal(await answer(development, "/_next/webpack-hmr", { origin: "http://127.0.0.1:1" }), 403);
  assert.equal(await answer(development, "/_next/webpack-hmr", { host: "evil.test" }), 421);
  for (const url of ["/", "/api/hub/events", "/api/terminals/1/stream", "/_next/webpack-hmr/../../api/x", "/_next/webpack-hmrx"]) assert.equal(await answer(development, url), 404, url);
  assert.equal(await answer(await useHub(t), "/_next/webpack-hmr"), 404);
});

// Signing in

test("the hub's cookie and that of a pi-web on the same computer do not affect each other", async (t) => {
  const hub = await useHub(t);
  process.env.PI_WEB_PASSWORD = "pi-web's";
  const piWeb = require("../auth.cjs");
  const other = `${piWeb.COOKIE_NAME}=${encodeURIComponent(piWeb.createSession().token)}`;
  assert.match(other, /^pi_web_session=/);
  assert.match(hub.cookies, /^pi_web_hub_session=/);
  const both = `${other}; ${hub.cookies}`;
  assert.equal((await hub.get("/api/hub/state", { headers: { cookie: both } })).status, 200);
  assert.ok(piWeb.getSessionFromRequest({ headers: { cookie: both } }));
  assert.equal((await hub.get("/api/hub/state", { headers: { cookie: other } })).status, 401);
  assert.equal(piWeb.getSessionFromRequest({ headers: { cookie: hub.cookies } }), null);
  const out = await hub.post("/api/auth/logout", {}, { headers: { cookie: both } });
  assert.match(out.headers["set-cookie"].join(), /^pi_web_hub_session=;/);
  assert.equal((await hub.get("/api/hub/state", { headers: { cookie: both } })).status, 401);
  assert.ok(piWeb.getSessionFromRequest({ headers: { cookie: both } }));
});

test("behind Tailscale Serve the hub's cookie is only sent over HTTPS, without it plain HTTP works", async (t) => {
  const hub = await useHub(t);
  const cookieFor = async (headers) => (await hub.anonymous().post("/api/auth/login", { password: PASSWORD }, { headers })).headers["set-cookie"][0];
  const served = { host: "hub.tail.ts.net:30140", origin: "https://hub.tail.ts.net:30140", "x-forwarded-proto": "https" };
  assert.match(await cookieFor(served), /^pi_web_hub_session=.*; Secure$/);
  assert.doesNotMatch(await cookieFor({}), /Secure/);
  // Also when all other devices are signed out, which gives this one a new cookie.
  const cookies = (await cookieFor(served)).split(";")[0];
  const { status, headers } = await hub.anonymous().post("/api/auth/devices/revoke-others", {}, { headers: { ...served, cookie: cookies } });
  assert.equal(status, 200);
  assert.match(headers["set-cookie"][0], /; Secure$/);
});

test("signing out ends the browser's streams and terminals on every port at once, and only its own", async (t) => {
  const hub = await useHub(t);
  const machine = await useMachine(t);
  const { port } = await add(hub, machine);
  const stay = await hub.anonymous().signIn();
  const open = async (client) => {
    const events = await client.events();
    const stream = await client.open("GET", "/api/stream", { port });
    const terminal = client.webSocket(port);
    const state = { streamClosed: false, terminalClosed: false, events };
    stream.on("error", () => {}).on("close", () => { state.streamClosed = true; }).resume();
    terminal.on("close", () => { state.terminalClosed = true; });
    await once(terminal, "message");
    return state;
  };
  const [leaving, staying] = [await open(hub.user), await open(stay)];
  const out = Date.now();
  assert.equal((await hub.post("/api/auth/logout", {})).status, 200);
  await until(() => leaving.events.closed && leaving.streamClosed && leaving.terminalClosed);
  assert.ok(Date.now() - out < 1000);
  assert.deepEqual([staying.events.closed, staying.streamClosed, staying.terminalClosed], [false, false, false]);
  await until(() => machine.openStreams === 2, "the machine's side of them");
  // From the device list too.
  const [own] = (await stay.get("/api/auth/devices")).body.devices;
  assert.equal((await stay.post("/api/auth/devices/revoke", { id: own.id })).status, 200);
  await until(() => staying.events.closed && staying.streamClosed && staying.terminalClosed);
});

test("the hub's sign-ins are its own files, and a local pi-web's hub access is not touched", async (t) => {
  const grants = path.join(tempDir(t), "hub-grants.json");
  const devices = path.join(path.dirname(grants), "auth-devices.json");
  const content = JSON.stringify({ key: "k", grants: [{ id: "g", hash: "h", hubName: "other", address: "a", createdAt: 1, lastSeenAt: 1 }] });
  fs.writeFileSync(grants, content);
  const hub = await useHub(t, { env: { PI_WEB_HUB_GRANTS_FILE: grants, PI_WEB_AUTH_DEVICES_FILE: devices, PI_WEB_SESSION_COOKIE: "x" } });
  assert.deepEqual((await hub.get("/api/auth/devices")).body.devices.map((device) => device.via), ["password"]);
  assert.equal((await hub.post("/api/auth/devices/revoke-others", {})).status, 200);
  assert.equal(fs.readFileSync(grants, "utf8"), content);
  assert.equal(fs.existsSync(devices), false);
  const last = await hub.anonymous().signIn();
  await last.post("/api/auth/logout", {});
  for (const name of ["hub.json", "auth-devices.json", "revoked-sessions.json"]) assert.equal(fs.statSync(path.join(hub.dir, name)).mode & 0o777, 0o600, name);
  assert.equal(fs.statSync(hub.dir).mode & 0o777, 0o700);
});

test("a new password and a restart end every sign-in and what it has open", async (t) => {
  const hub = await useHub(t);
  const machine = await useMachine(t);
  const { port } = await add(hub, machine);
  const events = await hub.user.events();
  const stream = await hub.user.open("GET", "/api/stream", { port });
  const terminal = hub.user.webSocket(port);
  const open = new Set(["stream", "terminal"]);
  stream.on("error", () => {}).on("close", () => open.delete("stream")).resume();
  terminal.on("close", () => open.delete("terminal"));
  await once(terminal, "message");
  await hub.stop();
  await until(() => events.closed && !open.size, "nothing is left open");
  await until(() => machine.openStreams === 0, "nor on the machine");

  const again = await useHub(t, { home: hub.home, password: "another long password" });
  const lost = again.anonymous();
  lost.cookies = hub.user.cookies;
  assert.equal((await lost.get("/api/hub/state")).status, 401);
  assert.equal((await lost.get("/api/hub/events")).status, 401);
  assert.equal((await lost.get("/api/x", { port })).status, 401);
  const [, refused] = await soon(lost.webSocket(port), "unexpected-response");
  assert.equal(refused.statusCode, 401);
  assert.equal((await lost.post("/api/auth/login", { password: PASSWORD })).status, 401);
  // The machines stay connected.
  assert.equal((await again.get("/api/x", { port })).status, 200);
  assert.equal(machine.issued.length, 1);
});

// Adding machines

test("a machine added by its link works at once on its own port, also after a restart", async (t) => {
  const hub = await useHub(t);
  const machine = await useMachine(t);
  machine.summary.projects = [PROJECT];
  const added = await add(hub, machine);
  assert.deepEqual([added.name, added.address, added.port], ["fake", machine.address, hub.firstPort]);
  assert.deepEqual(machine.hubNames, [os.hostname()]);
  assert.equal((await hub.get("/x?y=1", { port: added.port })).body.url, "/x?y=1");
  assert.equal((await hub.get("/x", { port: added.port, headers: { host: "evil.test" } })).status, 421);
  const signIn = await hub.anonymous().get("/x", { port: added.port, headers: { accept: "text/html" } });
  assert.deepEqual([signIn.status, signIn.headers.location], [303, `http://127.0.0.1:${hub.port}/login`]);
  const online = await hub.reaches(added.id, "online");
  assert.deepEqual([online.working, online.projects], [1, [PROJECT]]);

  assert.equal(await hub.stop(), 0);
  await assert.rejects(hub.get("/x", { port: added.port }));
  const again = await useHub(t, { home: hub.home });
  assert.deepEqual((await again.reaches(added.id, "online")).port, added.port);
  // The sign-in outlives the restart, as the password is the same.
  assert.equal((await again.get("/x", { port: added.port, headers: { cookie: hub.cookies } })).status, 200);
  assert.equal(machine.issued.length, 1);
});

test("a certificate is confirmed first, with the same link", async (t) => {
  const hub = await useHub(t);
  const certificate = createCertificate();
  const machine = await useMachine(t, { certificate });
  const unverified = { status: 409, code: "certificate_unverified", fingerprint: certificate.fingerprint };
  for (const fingerprint of [undefined, "AA:BB"]) {
    const { status, body } = await hub.post("/api/hub/machines", { link: machine.link(), fingerprint });
    assert.deepEqual({ status, code: body.code, fingerprint: body.fingerprint }, unverified);
    assert.ok(body.error);
  }
  assert.equal(machine.bytesReceived, 0);
  assert.equal((await hub.state()).machines.length, 0);
  const { id, port } = await add(hub, machine, { fingerprint: certificate.fingerprint.toLowerCase(), name: "  dev 1 " });
  assert.equal((await hub.reaches(id, "online")).name, "dev 1");
  assert.equal((await hub.get("/x", { port })).status, 200);
  assert.deepEqual((await hub.get(`/api/hub/machines/${id}/certificate`)).body, { saved: certificate.fingerprint, presented: certificate.fingerprint });
});

test("plain HTTP outside this computer and Tailscale is accepted first, with the same link", async (t) => {
  const hub = await useHub(t);
  const machine = await useMachine(t);
  // This computer too, by an address the hub does not count as such.
  const link = machine.link("link-1", `http://[::ffff:127.0.0.1]:${machine.port}`);
  for (const acceptPlainHttp of [undefined, false, "true"]) {
    const { status, body } = await hub.post("/api/hub/machines", { link, acceptPlainHttp });
    assert.deepEqual([status, body.code], [409, "plain_http"]);
  }
  assert.equal(machine.connections, 0);
  const { status, body } = await hub.post("/api/hub/machines", { link, acceptPlainHttp: true });
  assert.equal(status, 201);
  assert.equal(hub.saved().machines[0].plainHttpAccepted, true);
  assert.deepEqual((await hub.get(`/api/hub/machines/${body.machine.id}/certificate`)).body, { saved: null, presented: null });
  // The address was accepted, so another link for it needs no new permission.
  machine.links.add("link-2");
  assert.equal((await hub.send("PATCH", `/api/hub/machines/${body.machine.id}`, { link: link.replace("link-1", "link-2") })).status, 200);
  assert.equal(hub.saved().machines[0].plainHttpAccepted, true);
});

test("a machine is in the hub once, and the refused link stays valid", async (t) => {
  const hub = await useHub(t);
  const machine = await useMachine(t);
  machine.sessionDelayMs = 50;
  const twice = await Promise.all([1, 2].map(() => hub.post("/api/hub/machines", { link: machine.link() })));
  assert.deepEqual(twice.map(({ status }) => status).sort(), [201, 409]);
  assert.equal(twice.find(({ status }) => status === 409).body.code, "machine_busy");
  machine.links.add("link-2");
  const again = await hub.post("/api/hub/machines", { link: machine.link("link-2", machine.address.toUpperCase().replace("HTTP", "http")) });
  assert.deepEqual([again.status, again.body.code], [409, "machine_exists"]);
  assert.ok(machine.links.has("link-2"));
  assert.equal(machine.issued.length, 1);
});

test("the hub's limit of machines is checked before the link is used", async (t) => {
  const home = tempDir(t);
  const firstPort = await freePorts();
  fs.mkdirSync(path.join(home, "hub"));
  fs.writeFileSync(path.join(home, "hub", "hub.json"), JSON.stringify({ nextPort: 65536, bar: [], machines: [] }));
  const hub = await useHub(t, { home, firstPort });
  const machine = await useMachine(t);
  const { status, body } = await hub.post("/api/hub/machines", { link: machine.link() });
  assert.deepEqual([status, body.code], [409, "machine_limit"]);
  assert.ok(machine.links.has("link-1"));
});

test("machines being added at the same time count towards the limit", async (t) => {
  const home = tempDir(t);
  fs.mkdirSync(path.join(home, "hub"));
  // One port is left.
  fs.writeFileSync(path.join(home, "hub", "hub.json"), JSON.stringify({ nextPort: 65535, bar: [], machines: [] }));
  const hub = await useHub(t, { home });
  const machines = [await useMachine(t), await useMachine(t)];
  for (const machine of machines) machine.sessionDelayMs = 100;
  const answers = await Promise.all(machines.map((machine) => hub.post("/api/hub/machines", { link: machine.link() })));
  assert.deepEqual(answers.map(({ status, body }) => body.code ?? status).sort(), [201, "machine_limit"]);
  const refused = machines[answers.findIndex(({ status }) => status === 409)];
  assert.deepEqual([refused.links.has("link-1"), refused.issued.length], [true, 0]);
});

test("a link that does not work says why", async (t) => {
  const hub = await useHub(t);
  const machine = await useMachine(t);
  const answer = async (body, method = "POST", url = "/api/hub/machines") => { const { status, body: result } = await hub.send(method, url, body); assert.ok(result.error); return [status, result.code]; };
  for (const body of [{}, { link: 1 }, { link: machine.address }, { link: `${machine.address}/hub-link#token=` }, { link: machine.link("used") }]) assert.deepEqual(await answer(body), [400, "invalid_link"]);
  for (const body of [null, [], "x", { link: machine.link(), name: 1 }, { link: machine.link(), fingerprint: 1 }]) assert.deepEqual(await answer(body), [400, "invalid_request"], JSON.stringify(body));
  assert.deepEqual(await answer({ link: "x".repeat(100_000) }), [400, "invalid_request"]);
  const port = await freePorts();
  assert.deepEqual(await answer({ link: `http://127.0.0.1:${port}/hub-link#token=x` }), [502, "unreachable"]);
  assert.deepEqual(await answer({ link: `https://127.0.0.1:${port}/hub-link#token=x` }), [502, "unreachable"]);
  const answers = [[404, {}, "unsupported_version"], [200, { protocol: 2 }, "unsupported_version"], [200, { protocol: 1 }, "unsupported_version"], [503, { code: "grants_unavailable" }, "unreachable"], [421, {}, "unreachable"], [429, {}, "unreachable"]];
  for (const [status, body, code] of answers) {
    machine.sessionAnswer = (_req, res) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    assert.deepEqual(await answer({ link: machine.link() }), [502, code], `${status}`);
  }
  assert.equal((await hub.state()).machines.length, 0);
});

test("a machine that cannot be saved leaves no access behind", { skip: process.getuid?.() === 0 && "root can always write" }, async (t) => {
  const hub = await useHub(t);
  const machine = await useMachine(t);
  fs.chmodSync(hub.dir, 0o500);
  const { status, body, text } = await hub.post("/api/hub/machines", { link: machine.link() });
  fs.chmodSync(hub.dir, 0o700);
  assert.deepEqual([status, body.code], [503, "hub_data_unavailable"]);
  assert.equal(text.includes(hub.home), false);
  assert.deepEqual(machine.revoked, ["grant-1"]);
  assert.equal((await hub.state()).machines.length, 0);
  await assert.rejects(hub.get("/x", { port: hub.firstPort }));
});

// Machine ports

test("a port in use affects one machine only, until it is free and tried again", async (t) => {
  const hub = await useHub(t);
  const [first, second, late] = [await useMachine(t), await useMachine(t), await useMachine(t)];
  const a = await add(hub, first);
  const b = await add(hub, second);
  await hub.stop();
  const other = await listen(net.createServer(), a.port);
  const blocked = await listen(net.createServer(), b.port + 1);
  const again = await useHub(t, { home: hub.home });
  assert.match((await again.reaches(a.id, "port_in_use")).reason, new RegExp(`Port ${a.port} `));
  await again.reaches(b.id, "online");
  assert.equal((await again.get("/x", { port: b.port })).status, 200);
  // Adding one works too: it has its port, only not now.
  const c = await add(again, late);
  assert.deepEqual([c.port, c.code], [b.port + 1, "port_in_use"]);
  await closed(blocked);

  assert.equal((await again.post(`/api/hub/machines/${a.id}/retry`)).body.machine.code, "port_in_use");
  await closed(other);
  // Many at once are one listener.
  const retries = await Promise.all(Array.from({ length: 8 }, () => again.post(`/api/hub/machines/${a.id}/retry`)));
  for (const { status, body } of retries) assert.deepEqual([status, body.machine.code], [200, null]);
  await again.reaches(a.id, "online");
  assert.equal((await again.get("/x", { port: a.port })).status, 200);
  assert.equal((await again.machineState(b.id)).connection, "online");
});

test("retrying and removing at the same time leaves no listener", async (t) => {
  const hub = await useHub(t);
  const blocked = await listen(net.createServer(), hub.firstPort);
  const machine = await useMachine(t);
  const { id, port } = await add(hub, machine);
  await closed(blocked);
  const answers = await Promise.all([
    hub.post(`/api/hub/machines/${id}/retry`), hub.send("DELETE", `/api/hub/machines/${id}`), hub.post(`/api/hub/machines/${id}/retry`), hub.send("DELETE", `/api/hub/machines/${id}`),
  ]);
  assert.equal(answers.filter(({ status, body }) => status === 200 && "revoked" in body).length, 1);
  assert.deepEqual((await hub.state()).machines, []);
  await closed(await listen(net.createServer(), port));
  // The next machine gets the next port.
  machine.links.add("link-2");
  const next = await hub.post("/api/hub/machines", { link: machine.link("link-2") });
  assert.equal(next.body.machine.port, port + 1);
  assert.equal((await hub.get("/x", { port: port + 1 })).status, 200);
});

// Changing machines

test("a new link keeps the machine, its port and its bar, and ends the old access", async (t) => {
  const hub = await useHub(t);
  const [machine, other, elsewhere] = [await useMachine(t), await useMachine(t), await useMachine(t)];
  const { id, port } = await add(hub, machine);
  await add(hub, other);
  await hub.post("/api/hub/bar", { action: "add", machineId: id, projectRoot: "/a", cwd: "/a", label: "a" });
  const change = (fields) => hub.send("PATCH", `/api/hub/machines/${id}`, fields);
  const terminal = hub.webSocket(port);
  await once(terminal, "message");

  other.links.add("link-2");
  const taken = await change({ link: other.link("link-2") });
  assert.deepEqual([taken.status, taken.body.code], [409, "machine_exists"]);
  assert.ok(other.links.has("link-2"));
  assert.equal(terminal.readyState, WebSocket.OPEN);

  machine.links.add("link-2");
  const over = soon(terminal, "close");
  const same = await change({ link: machine.link("link-2"), name: "new name" });
  assert.equal(same.status, 200);
  assert.deepEqual([same.body.machine.id, same.body.machine.port, same.body.machine.name], [id, port, "new name"]);
  await over;
  await until(() => machine.revoked.includes("grant-1"), "the old grant is revoked");
  assert.equal((await hub.get("/x", { port })).status, 200);
  await hub.reaches(id, "online");

  const risky = `http://[::ffff:127.0.0.1]:${elsewhere.port}`;
  assert.deepEqual([(await change({ link: elsewhere.link("link-1", risky) })).body.code, elsewhere.connections], ["plain_http", 0]);
  const moved = await change({ link: elsewhere.link("link-1", risky), acceptPlainHttp: true });
  assert.deepEqual([moved.status, moved.body.machine.port, moved.body.machine.name], [200, port, "new name"]);
  const before = machine.requests.length;
  assert.equal((await hub.get("/moved", { port })).status, 200);
  assert.equal(elsewhere.accepted("GET", "/moved"), 1);
  assert.equal(machine.requests.slice(before).some(({ url }) => url === "/moved"), false);
  assert.equal((await hub.state()).bar.length, 1);
});

test("a new link for a machine removed meanwhile leaves no access behind", async (t) => {
  const hub = await useHub(t);
  const [machine, elsewhere] = [await useMachine(t), await useMachine(t)];
  const { id, port } = await add(hub, machine);
  elsewhere.sessionDelayMs = 100;
  const changing = hub.send("PATCH", `/api/hub/machines/${id}`, { link: elsewhere.link() });
  await until(() => elsewhere.sessionRequests.length);
  assert.equal((await hub.send("DELETE", `/api/hub/machines/${id}`)).status, 200);
  const { status, body } = await changing;
  assert.deepEqual([status, body.code], [404, "machine_not_found"]);
  assert.deepEqual(elsewhere.revoked, ["grant-1"]);
  await closed(await listen(net.createServer(), port));
});

test("a changed certificate stops the machine until the presented one is confirmed", async (t) => {
  const hub = await useHub(t);
  const [before, after] = [createCertificate(), createCertificate()];
  const machine = await useMachine(t, { certificate: before });
  const { id, port } = await add(hub, machine, { fingerprint: before.fingerprint });
  await hub.reaches(id, "online");
  await machine.close();
  const impostor = await useMachine(t, { certificate: after, port: machine.port });
  await hub.reaches(id, "certificate_changed");
  assert.equal(impostor.bytesReceived, 0);
  assert.deepEqual((await hub.get(`/api/hub/machines/${id}/certificate`)).body, { saved: before.fingerprint, presented: after.fingerprint });
  const change = async (fields) => { const { status, body } = await hub.send("PATCH", `/api/hub/machines/${id}`, fields); return [status, body.code, body.fingerprint]; };
  for (const fingerprint of [before.fingerprint, "AA"]) assert.deepEqual(await change({ fingerprint }), [409, "certificate_changed", after.fingerprint]);
  assert.deepEqual(await change({ link: impostor.link() }), [409, "certificate_changed", after.fingerprint]);
  assert.equal(impostor.bytesReceived, 0);
  assert.equal(hub.saved().machines[0].fingerprint, before.fingerprint);
  assert.equal((await change({ fingerprint: after.fingerprint }))[0], 200);
  await hub.reaches(id, "online");
  assert.equal((await hub.get("/x", { port })).status, 200);

  // A new link with the confirmation does both, and still ends the old grant.
  await impostor.close();
  const certificate = createCertificate();
  const renewed = await useMachine(t, { certificate, port: machine.port });
  renewed.issued.push(renewed.grant);
  await hub.reaches(id, "certificate_changed");
  assert.equal((await change({ link: renewed.link(), fingerprint: certificate.fingerprint }))[0], 200);
  await until(() => renewed.revoked.includes("grant-1"), "the old grant is revoked");
  await hub.reaches(id, "online");

  await renewed.close();
  assert.deepEqual((await change({ fingerprint: after.fingerprint })).slice(0, 2), [502, "unreachable"]);
  assert.equal((await hub.get(`/api/hub/machines/${id}/certificate`)).body.code, "unreachable");
});

test("renaming touches nothing else, and an empty or wrong change is refused", async (t) => {
  const hub = await useHub(t);
  const machine = await useMachine(t);
  const { id, port } = await add(hub, machine);
  const terminal = hub.webSocket(port);
  await once(terminal, "message");
  const change = (fields, target = id) => hub.send("PATCH", `/api/hub/machines/${target}`, fields);
  assert.equal((await change({ name: "x" })).body.machine.name, "x");
  for (const fields of [{}, { name: " " }, { name: 1 }, { link: 1 }, { fingerprint: null }, { fingerprint: "AA" }, { acceptPlainHttp: true }, []]) assert.equal((await change(fields)).status, 400, JSON.stringify(fields));
  assert.deepEqual([(await change({ name: "y" }, "nope")).status, (await change({ link: machine.link() }, "nope")).status], [404, 404]);
  assert.equal(terminal.readyState, WebSocket.OPEN);
  // The name on the page shown while the machine is gone.
  machine.dropConnections();
  await machine.close();
  const options = { port, headers: { accept: "text/html" } };
  assert.match((await hub.get("/offline", options)).text, /<h1>x<\/h1>/);
  // A workspace and its chunks still come from this Hub while the machine is down.
  for (const url of ["/", "/?session=test", "/_next/static/chunks/app.js"]) {
    const page = await hub.get(url, options);
    assert.deepEqual(page.body, { next: url });
    assert.equal(page.headers["x-tianforge-ui"], "hub");
  }
});

test("a removed machine is revoked, and its port and connections end", async (t) => {
  const hub = await useHub(t);
  const machine = await useMachine(t);
  const { id, port } = await add(hub, machine);
  await hub.post("/api/hub/bar", { action: "add", machineId: id, projectRoot: "/a", cwd: "/a", label: "a" });
  const terminal = hub.webSocket(port);
  await once(terminal, "message");
  const over = soon(terminal, "close");
  const { status, body } = await hub.send("DELETE", `/api/hub/machines/${id}`);
  assert.deepEqual([status, body], [200, { revoked: true }]);
  await over;
  assert.deepEqual(machine.revoked, ["grant-1"]);
  await until(() => machine.openStreams === 0 && machine.statusStreams === 0);
  assert.deepEqual(await hub.state(), { machines: [], bar: [] });
  await assert.rejects(hub.get("/x", { port }));
  for (const [method, action] of [["DELETE", ""], ["POST", "/retry"], ["GET", "/certificate"]]) assert.equal((await hub.send(method, `/api/hub/machines/${id}${action}`)).status, 404);
});

test("a machine that is gone, or never answers, is removed all the same", async (t) => {
  const hub = await useHub(t);
  const [gone, silent, refusing, left] = [await useMachine(t), await useMachine(t), await useMachine(t), await useMachine(t)];
  const [a, b, c, d] = [await add(hub, gone), await add(hub, silent), await add(hub, refusing), await add(hub, left)];
  // This answer comes when the browser that asked has signed out. The hub must survive it.
  left.route("/api/hub-link/grant", () => {});
  const leaving = await hub.anonymous().signIn();
  const unanswered = assert.rejects(leaving.send("DELETE", `/api/hub/machines/${d.id}`));
  await until(() => left.accepted("DELETE", "/api/hub-link/grant"));
  await leaving.post("/api/auth/logout", {});
  await unanswered;
  await gone.close();
  assert.deepEqual((await hub.send("DELETE", `/api/hub/machines/${a.id}`)).body, { revoked: false });
  silent.route("/api/hub-link/grant", () => {});
  const start = Date.now();
  const removing = hub.send("DELETE", `/api/hub/machines/${b.id}`);
  await until(async () => (await hub.state()).machines.length === 1, "removed before the machine was asked");
  assert.deepEqual((await removing).body, { revoked: false });
  assert.ok(Date.now() - start < 8000);
  // Revoked on the machine already: nothing is left to do by hand.
  refusing.revoke("grant-1");
  assert.deepEqual((await hub.send("DELETE", `/api/hub/machines/${c.id}`)).body, { revoked: true });
});

test("retry after a refused grant really asks the machine again", async (t) => {
  const hub = await useHub(t);
  const machine = await useMachine(t);
  const { id, port } = await add(hub, machine);
  await hub.reaches(id, "online");
  // As with another password on the machine.
  machine.grant.secret = "other";
  machine.restart();
  machine.endStatusStreams();
  await hub.reaches(id, "grant_revoked");
  const asked = machine.sessionRequests.length;
  await hub.post(`/api/hub/machines/${id}/retry`);
  await until(() => machine.sessionRequests.length > asked, "the machine is asked");
  await hub.reaches(id, "grant_revoked");
  machine.grant.secret = "secret-1";
  await hub.post(`/api/hub/machines/${id}/retry`);
  await hub.reaches(id, "online");
  assert.equal((await hub.get("/x", { port })).status, 200);
});

test("retry leaves a machine that works alone", async (t) => {
  const hub = await useHub(t);
  const machine = await useMachine(t);
  const { id, port } = await add(hub, machine);
  await hub.reaches(id, "online");
  const terminal = hub.webSocket(port);
  await once(terminal, "message");
  const { connections } = machine;
  assert.equal((await hub.post(`/api/hub/machines/${id}/retry`)).body.machine.connection, "online");
  assert.deepEqual([terminal.readyState, machine.connections], [WebSocket.OPEN, connections]);
});

// State

test("browsers hear of every change, and Git is only counted while one listens", async (t) => {
  const hub = await useHub(t);
  const machine = await useMachine(t);
  machine.folders.set("/a", { changed: 2, untracked: 1 });
  const { id } = await add(hub, machine);
  await hub.reaches(id, "online");
  await hub.post("/api/hub/bar", { action: "add", machineId: id, projectRoot: "/a", cwd: "/a", label: "a" });
  assert.deepEqual(machine.gitCalls, []);
  const events = await hub.events();
  assert.deepEqual([events.status, events.headers["content-type"], events.headers["cache-control"]], [200, "text/event-stream", "no-store"]);
  assert.deepEqual(events.states[0].machines.map((entry) => entry.connection), ["online"]);
  await until(() => events.states.at(-1).bar[0].changedFiles === 3);
  machine.setSummary({ projects: [PROJECT] });
  await until(() => events.states.at(-1).machines[0].working === 1);
  await hub.send("DELETE", `/api/hub/machines/${id}`);
  await until(() => !events.states.at(-1).machines.length);
  assert.deepEqual(events.states.at(-1), await hub.state());
});

test("a slow browser gets the latest state, not everything it missed", async (t) => {
  const hub = await useHub(t);
  const machine = await useMachine(t);
  const { id } = await add(hub, machine);
  await hub.reaches(id, "online");
  const response = await hub.open("GET", "/api/hub/events");
  response.pause();
  const projects = Array.from({ length: 900 }, (_, index) => ({ ...PROJECT, projectRoot: `/${index}/${"x".repeat(800)}` }));
  for (let working = 1; working <= 12; working += 1) {
    machine.setSummary({ projects, other: { working, approval: 0 } });
    await until(async () => (await hub.machineState(id)).working === 900 + working);
    await new Promise((resolve) => setTimeout(resolve, 110));
  }
  let text = "";
  response.setEncoding("utf8").on("error", () => {}).on("data", (chunk) => { text += chunk; }).resume();
  await until(() => text.includes('"working":912') && text.endsWith("\n\n"), "the latest state");
  assert.ok(text.split("data: ").length - 1 < 12, `${text.split("data: ").length - 1} states`);
  response.destroy();
});

test("the bar and the machines are changed one step at a time", async (t) => {
  const hub = await useHub(t);
  const a = await add(hub, await useMachine(t), { name: "a" });
  const b = await add(hub, await useMachine(t), { name: "b" });
  const bar = async (body) => { const { status, body: result } = await hub.post("/api/hub/bar", body); return [status, result.code ?? result]; };
  const labels = async () => (await hub.state()).bar.map((entry) => entry.label).join();
  const [, { entry }] = await bar({ action: "add", machineId: a.id, projectRoot: "/p", cwd: "/p", label: "one" });
  assert.deepEqual(entry, { key: JSON.stringify([a.id, "/p"]), machineId: a.id, projectRoot: "/p", cwd: "/p", label: "one" });
  const [, { entry: two }] = await bar({ action: "add", machineId: b.id, projectRoot: "/p", cwd: "/p", label: "two" });
  assert.equal(await labels(), "one,two");
  assert.deepEqual(await bar({ action: "move", key: two.key, targetKey: entry.key, position: "before" }), [200, { ok: true }]);
  assert.equal(await labels(), "two,one");
  assert.deepEqual(await bar({ action: "update", key: entry.key, cwd: "/p-worktrees/x" }), [200, { entry: { ...entry, cwd: "/p-worktrees/x" } }]);
  assert.deepEqual(await bar({ action: "remove", key: two.key }), [200, { removed: true }]);
  assert.deepEqual(await bar({ action: "remove", key: two.key }), [200, { removed: false }]);
  assert.deepEqual(await bar({ action: "update", key: "x", cwd: "/x" }), [404, "machine_not_found"]);
  assert.deepEqual(await bar({ action: "add", machineId: "x", projectRoot: "/p", cwd: "/p" }), [404, "machine_not_found"]);
  assert.deepEqual(await bar({ action: "add", machineId: a.id, projectRoot: "" }), [400, "invalid_bar_entry"]);
  for (const body of [{}, { action: "x" }, { action: "move", key: entry.key, targetKey: entry.key, position: "over" }, { action: "remove" }, { action: "move", position: "before" }]) assert.equal((await bar(body))[0], 400, JSON.stringify(body));
  const long = "/漢".repeat(2000);
  assert.equal((await bar({ action: "add", machineId: a.id, projectRoot: long, cwd: long, label: "long" }))[0], 200);
  for (let index = 2; index < 36; index += 1) assert.equal((await bar({ action: "add", machineId: a.id, projectRoot: `/${index}`, cwd: "/", label: "" }))[0], 200);
  assert.deepEqual(await bar({ action: "add", machineId: a.id, projectRoot: "/36", cwd: "/", label: "" }), [409, "bar_full"]);

  const order = async (body) => (await hub.post("/api/hub/machines/order", body)).status;
  assert.equal(await order({ id: b.id, targetId: a.id, position: "before" }), 200);
  assert.deepEqual((await hub.state()).machines.map(({ name }) => name), ["b", "a"]);
  for (const body of [{}, { id: b.id, targetId: a.id, position: "x" }, { id: 1, targetId: a.id, position: "after" }]) assert.equal(await order(body), 400);
  assert.equal((await hub.get("/api/hub/bar")).status, 405);
  assert.equal((await hub.get("/api/hub/machines/order")).status, 405);
});

test("no secret leaves the hub", async (t) => {
  const hub = await useHub(t);
  const machine = await useMachine(t);
  const events = await hub.events();
  const answers = [await hub.post("/api/hub/machines", { link: machine.link() })];
  const { id, port } = answers[0].body.machine;
  await hub.reaches(id, "online");
  await hub.get("/x", { port });
  machine.revoke("grant-1");
  machine.endStatusStreams();
  await hub.reaches(id, "grant_revoked");
  machine.links.add("link-2");
  answers.push(await hub.get("/x", { port }), await hub.post(`/api/hub/machines/${id}/retry`), await hub.send("PATCH", `/api/hub/machines/${id}`, { link: machine.link("link-2") }), await hub.post("/api/hub/machines", { link: machine.link("link-3") }));
  await hub.reaches(id, "online");
  answers.push(await hub.get("/api/hub/state"), await hub.get(`/api/hub/machines/${id}/certificate`), await hub.get("/api/auth/devices"), await hub.send("DELETE", `/api/hub/machines/${id}`));
  await until(() => !events.states.at(-1).machines.length);
  const secrets = /secret-|grant-\d|h1\.|link-\d|v1\.\d|correct horse|grantId|"secret"/;
  assert.doesNotMatch(answers.map(({ text }) => text).join("\n"), secrets);
  assert.doesNotMatch(events.text, secrets);
  assert.doesNotMatch(hub.child.output(), secrets);
  assert.doesNotMatch(JSON.stringify((await hub.get("/hub?env")).body), secrets);
});

// Stopping

for (const secure of [false, true]) test(`the hub ends within seconds with browsers connected, over ${secure ? "HTTPS" : "HTTP"}`, async (t) => {
  const hub = await useHub(t, { mode: "dev", tls: secure ? createCertificate() : null });
  const [machine, silent] = [await useMachine(t), await useMachine(t)];
  const { port } = await add(hub, machine);
  const { port: silentPort } = await add(hub, silent);
  if (secure) assert.match((await hub.anonymous().post("/api/auth/login", { password: PASSWORD })).headers["set-cookie"][0], /; Secure/);
  assert.equal((await hub.get("/x", { port })).status, 200);
  await hub.events();
  (await hub.open("GET", "/api/stream", { port })).on("error", () => {}).resume();
  await once(hub.webSocket(port), "message");
  hub.webSocket(hub.port, "/_next/webpack-hmr");
  silent.route("/hang", () => {});
  hub.open("GET", "/hang", { port: silentPort }).catch(() => {});
  // Nothing sent yet.
  for (const target of [hub.port, port]) net.connect(target, "127.0.0.1").on("error", () => {});
  await until(() => silent.accepted("GET", "/hang"));
  const start = Date.now();
  assert.equal(await hub.stop(secure ? "SIGINT" : "SIGTERM"), 0);
  assert.ok(Date.now() - start < 2000, `${Date.now() - start} ms`);
  await until(() => machine.openStreams === 0 && machine.statusStreams === 0);
});

test("device QR needs issuer approval and an independent claimant proof, then works once", async t => {
  const hub = await useHub(t);
  const phone = hub.anonymous();
  const path = "/api/hub/pairing";
  assert.equal((await phone.post(path, { action: "create" })).status, 401);
  assert.equal((await hub.post(path, { action: "create" }, { headers: { origin: "https://other.example" } })).status, 403);
  const { token, owner } = (await hub.post(path, { action: "create" })).body;
  const proof = "x".repeat(48);
  const claim = () => phone.post("/device-pair", { token, proof });
  const before = await claim();
  assert.equal(before.status, 202);
  assert.match(before.body.pending, /^\d{6}$/);
  assert.equal(before.headers["set-cookie"], undefined);
  const code = before.body.pending;
  assert.equal((await hub.post(path, { token, action: "approve", code })).status, 410);
  assert.equal((await claim()).status, 202);
  assert.equal((await hub.post(path, { token, owner, action: "approve", code })).status, 200);
  assert.equal((await phone.post("/device-pair", { token, proof: "z".repeat(48) })).status, 410);
  const accepted = await claim();
  assert.equal(accepted.status, 200);
  phone.cookies = accepted.headers["set-cookie"][0].split(";")[0];
  assert.equal((await claim()).status, 410);
  assert.equal((await phone.get("/api/hub/state")).status, 200);
  const device = (await hub.get("/api/auth/devices")).body.devices.find(d => d.via === "pair");
  assert.ok(device);
  await hub.post("/api/auth/devices/revoke", { id: device.id });
  assert.equal((await phone.get("/api/hub/state")).status, 401);
});

test("signing out the issuer invalidates an approved but unclaimed device", async t => {
  const hub = await useHub(t);
  const phone = hub.anonymous();
  const path = "/api/hub/pairing";
  const { token, owner } = (await hub.post(path, { action: "create" })).body;
  const claim = () => phone.post("/device-pair", { token, proof: "a".repeat(48) });
  const { pending: code } = (await claim()).body;
  assert.equal((await hub.post(path, { token, owner, action: "approve", code })).status, 200);
  await hub.post("/api/auth/logout", {});
  assert.equal((await claim()).status, 410);
});

test("the hub routes HTTP, streams and terminal sockets by node without serving machine pages", async t => {
  const hub = await useHub(t, { env: { PI_WEB_HUB_MACHINE_UI: "hub" } });
  const occupied = await listen(net.createServer(), hub.firstPort);
  t.after(() => closed(occupied));
  const a = await useMachine(t);
  const b = await useMachine(t);
  const first = "/api/hub/nodes/" + (await add(hub, a, { name: "first" })).id;
  const second = "/api/hub/nodes/" + (await add(hub, b, { name: "second" })).id;
  await hub.reaches(first.split("/").pop(), "online");
  const free = await listen(net.createServer(), hub.firstPort + 1);
  await closed(free);
  for (const [machine, name] of [[a, "first"], [b, "second"]]) {
    machine.route("/api/home", (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json", "Set-Cookie": "other=1", "Clear-Site-Data": '"*"' });
      res.end(JSON.stringify({ name }));
    });
  }
  const result = await hub.get(first + "/api/home");
  assert.deepEqual(result.body, { name: "first" });
  assert.equal(result.headers["set-cookie"], undefined);
  assert.equal(result.headers["clear-site-data"], undefined);
  assert.match(result.headers["content-security-policy"], /sandbox/);
  assert.deepEqual((await hub.get(second + "/api/home")).body, { name: "second" });
  assert.equal((await hub.anonymous().get(first + "/api/home")).status, 401);
  assert.equal((await hub.get(first + "/api/home", { headers: { origin: "https://example.com" } })).status, 403);
  assert.equal((await hub.post(first + "/api/hub-link/create", {})).status, 403);
  for (const path of [first + "/", first + "/_next/static/test.js", first + "/api/test/../../", "/api/hub/nodes/none/api/home"]) {
    assert.equal((await hub.get(path)).status, 404);
  }
  const post = await hub.post(second + "/api/btw?q=1", { question: "which?" });
  assert.equal(post.body.url, "/api/btw?q=1");
  assert.equal(post.body.method, "POST");
  const stream = await hub.open("GET", first + "/api/stream");
  stream.on("error", () => {}).resume();
  assert.equal(stream.statusCode, 200);
  const socket = hub.webSocket(hub.port, second + "/api/terminals/1/stream");
  await soon(socket, "message");
  socket.close();
  stream.destroy();
});

test("the unified hub serves its worker and protects its own push preferences and alert targets", async t => {
  const hub = await useHub(t, { env: { PI_WEB_HUB_MACHINE_UI: "hub" } });
  const worker = await hub.get("/sw.js");
  assert.equal(worker.status, 200);
  assert.match(worker.headers["content-type"], /javascript/);
  assert.equal((await hub.anonymous().post("/api/push", {})).status, 401);
  assert.equal((await hub.post("/api/push", {}, { headers: { origin: "https://other.example.com" } })).status, 403);
  for (const path of ["/api/push/history", "/api/push/live", "/api/push/receipt"]) {
    assert.equal((await hub.anonymous().post(path, {})).status, 401);
    assert.equal((await hub.post(path, {}, { headers: { origin: "https://other.example.com" } })).status, 403);
  }
  assert.deepEqual((await hub.post("/api/push/history", {})).body, []);
  const result = await hub.post("/api/push", {});
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.events, ["approval", "failed", "completed", "stalled", "connection"]);
  assert.equal(result.body.subscribed, false);
  const alert = "/api/hub/alert/12345678-0000-1111-2222-333333333333";
  assert.equal((await hub.anonymous().get(alert)).status, 401);
  assert.equal((await hub.get(alert)).status, 404);
});
