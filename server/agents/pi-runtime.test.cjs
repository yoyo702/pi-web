/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createHost } = require("../pi-runtime-host.cjs");
const compat = require("../pi-context-compat.cjs");

test("image hash remains identical without encoding image bytes, unknown implementations stay unchanged", () => {
  const source = [
    "function fnv1a32(key) {return key;}",
    "function memoizedContent(kind, content) {",
    "  const key = `${kind}\\x00${content}`;",
    "  return {hash: fnv1a32(key), tokens: encode(content)};",
    "}",
    "function partHash(kind, content) {",
    "  return memoizedContent(kind, content).hash;",
    "}",
    "return partHash;",
  ].join("\n");
  const calls = [];
  const hash = new Function("encode", compat.optimize(source))((text) => calls.push(text));
  assert.equal(hash("toolOutput", "data:image/png;base64,QQ=="), "toolOutput\x00data:image/png;base64,QQ==");
  assert.equal(hash("text", "hello"), "text\x00hello");
  assert.deepEqual(calls, ["hello"]);
  const other = source.replace("fnv1a32(key),", "alternate(key),");
  assert.equal(compat.optimize(other), other);
});

test(
  "real isolated SDK keeps web timers responsive during synchronous extension work and recovers after exit",
  { timeout: 30000 },
  async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-process-"));
    const agent = path.join(dir, ".pi", "agent");
    fs.mkdirSync(path.join(agent, "extensions"), { recursive: true });
    const marker = path.join(dir, "working");
    fs.writeFileSync(
      path.join(agent, "extensions", "blocking.ts"),
      `
    import fs from "node:fs";
    export default function(pi) {
      pi.on("session_start",()=> {
        fs.writeFileSync(${JSON.stringify(marker)},String(process.pid));
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,700);
      });
    }`,
    );
    const home = process.env.HOME,
      prev = process.env.PI_CODING_AGENT_DIR;
    process.env.HOME = dir;
    process.env.PI_CODING_AGENT_DIR = agent;
    let now = 1000;
    const host = createHost(() => now);
    t.after(async () => {
      await host.shutdown();
      process.env.HOME = home;
      if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const hooks = {
      running() {},
      event() {},
      fingerprint() {},
      error: (status, message) => Object.assign(Error(message), { status }),
    };
    const start = () => host.start(["new", "", dir, []], hooks);
    let ticks = 0;
    const timer = setInterval(() => {
      if (fs.existsSync(marker)) ticks++;
    }, 20);
    t.after(() => clearInterval(timer));
    const session = await start();
    await session.waitUntilReady();
    assert.ok(ticks > 5, "the host ran timers during the synchronous extension");
    const pid = Number(fs.readFileSync(marker, "utf8"));
    assert.notEqual(pid, process.pid);
    assert.equal((await session.send({ type: "get_state" })).sessionId, session.sessionId);
    now += 13000;
    assert.equal(host.health(), "busy");
    await assert.rejects(session.send({ type: "get_state" }), { status: 503 });
    const events = [];
    session.onEvent((e) => events.push(e.type));
    await session.send({ type: "bash", command: "echo test" });
    assert.ok(events.includes("bash_execution_update"));
    const closed = new Promise((resolve) => session.onDestroy(resolve));
    process.kill(pid, "SIGKILL");
    await closed;
    assert.equal(host.health(), "exited");
    await assert.rejects(session.send({ type: "get_state" }), { status: 409 });
    const next = await host.start([session.sessionId, session.sessionFile, dir], hooks);
    assert.equal(next.sessionId, session.sessionId);
    await next.waitUntilReady();
    assert.equal(host.health(), "ready");
    await next.destroy();
    assert.equal(next.isAlive(), false);
  },
);
