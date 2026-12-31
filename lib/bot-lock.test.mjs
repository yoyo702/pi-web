import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const home = realpathSync(mkdtempSync(join(tmpdir(), "tianforge-bots-lock-")));
process.env.TIANFORGE_BOTS_DIR = join(home, "bots");
process.env.PI_CODING_AGENT_DIR = join(home, "agent");
test.after(() => { globalThis.__tianforgeBots?.close(); rmSync(home, { recursive: true, force: true }); });
const alias = { "@": fileURLToPath(new URL("..", import.meta.url)) };
const jiti = createJiti(import.meta.url, { alias });
const { lockBots } = await jiti.import("./bot-lock.ts");
const store = await jiti.import("./bot-store.ts");
const { startBots } = await jiti.import("./bots.ts");
const file = join(process.env.TIANFORGE_BOTS_DIR, "service.lock");

/** Another process that runs the Bots of `root` until it is killed. */
async function other(root) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    const { createJiti } = await import(${JSON.stringify(import.meta.resolve("jiti"))});
    const { lockBots } = await createJiti(${JSON.stringify(import.meta.url)}, { alias: ${JSON.stringify(alias)} }).import("./bot-lock.ts");
    lockBots(${JSON.stringify(root)}); console.log("locked"); setInterval(() => {}, 1000);`], { stdio: ["ignore", "pipe", "inherit"] });
  await once(child.stdout, "data");
  return child;
}

test("a second process neither runs the Bots of another one nor touches their work", async (t) => {
  const bot = store.createBot({ name: "Busy" });
  store.addWork({ id: "w-00000001", botId: bot.id, chatId: "chat", title: "Work", prompt: "Do it", engine: "pi", access: "read", projectRoot: home, projectLabel: "p",
    status: "running", cwd: home, sessionId: "s", createdAt: 1, startedAt: 1, endedAt: null });
  const ledger = readFileSync(join(process.env.TIANFORGE_BOTS_DIR, bot.id, "work.json"), "utf8");
  const child = await other(process.env.TIANFORGE_BOTS_DIR);
  t.after(() => child.kill("SIGKILL"));
  assert.throws(startBots, (error) => error.status === 503 && error.message.includes(String(child.pid)));
  assert.equal(readFileSync(join(process.env.TIANFORGE_BOTS_DIR, bot.id, "work.json"), "utf8"), ledger);

  // It crashed: its lock is still there, and nobody holds it.
  child.kill("SIGKILL");
  await once(child, "exit");
  assert.ok(existsSync(file));
  startBots();
  assert.equal(JSON.parse(readFileSync(file, "utf8")).pid, process.pid);
  for (let i = 0; i < 500 && store.readWorks(bot.id)[0].status === "running"; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(store.readWorks(bot.id)[0].status, "interrupted");
});

test("a process that only got the id of the last holder does not hold the lock", { skip: process.platform === "win32" }, () => {
  const root = join(home, "again");
  lockBots(root);
  writeFileSync(join(root, "service.lock"), JSON.stringify({ pid: process.ppid, started: "Mon Jan  1 00:00:00 2001" }));
  lockBots(root);
  assert.equal(JSON.parse(readFileSync(join(root, "service.lock"), "utf8")).pid, process.pid);
  writeFileSync(join(root, "service.lock"), "");
  lockBots(root);
});
