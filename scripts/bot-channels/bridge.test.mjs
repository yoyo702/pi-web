import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

test("a bridge restart polls a pending receipt without duplicating the initial request", { timeout: 15000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "bridge-"));
  const hookCalls = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    hookCalls.push({ body, auth: req.headers.authorization });
    res.end(JSON.stringify({ status: body.text ? "pending" : "declined" }));
  });
  let child;
  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const end = once(child, "exit");
      child.kill();
      await end;
    }
  }
  t.after(async () => {
    await stop();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const portPicker = createServer();
  portPicker.listen(0, "127.0.0.1");
  await once(portPicker, "listening");
  const port = String(portPicker.address().port);
  await new Promise((resolve) => portPicker.close(resolve));
  function run() {
    child = spawn(process.execPath, [fileURLToPath(new URL("./bridge.mjs", import.meta.url))], {
      env: {
        HOME: root,
        USERPROFILE: root,
        PORT: port,
        BOT_ID: "example",
        BOT_HOOK: "http://127.0.0.1:" + server.address().port + "/api/bot-webhook",
        BOT_KEY: "private",
        ALLOW_SENDERS: "telegram:2",
        TG_SECRET: "example",
        TG_TOKEN: "42:test",
      },
      stdio: "ignore",
    });
  }
  const notify = () =>
    fetch("http://127.0.0.1:" + port + "/telegram", {
      method: "POST",
      headers: { "x-telegram-bot-api-secret-token": "example" },
      body: JSON.stringify({ update_id: 111, message: { from: { id: 2 }, chat: { id: 5 }, text: "hello there" } }),
    });
  run();
  for (let i = 0; i < 80; i++) {
    try {
      const response = await notify();
      assert.equal(response.status, 200);
      break;
    } catch (e) {
      if (child.exitCode !== null || i === 79 || !(e instanceof TypeError)) throw e;
      await sleep(50);
    }
  }
  assert.equal((await notify()).status, 200);
  assert.equal(hookCalls.length, 1);
  assert.equal(hookCalls[0].auth, "Bearer private");
  const dir = join(root, ".pi-web", "bridge"),
    pending = join(dir, readdirSync(dir)[0], "pending.json");
  assert.doesNotMatch(readFileSync(pending, "utf8"), /private|hello there/);
  await stop();
  run();
  for (let i = 0; i < 100 && readFileSync(pending, "utf8") !== "[]"; i++) await sleep(50);
  assert.equal(hookCalls.length, 2);
  const { text, ...query } = hookCalls[0].body;
  assert.equal(text, "hello there");
  assert.deepEqual(hookCalls[1].body, query);
  assert.equal(readFileSync(pending, "utf8"), "[]");
});
