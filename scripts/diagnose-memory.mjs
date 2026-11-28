#!/usr/bin/env node
// Agent-facing report/capture helper. Passwords and cookies never enter output.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Agent, fetch } from "undici";

let dispatcher;
async function main() {
  const args = process.argv.slice(2);
  let base = "http://127.0.0.1:30141", seconds = null;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--url") base = args[++index];
    else if (args[index] === "--capture") seconds = Number(args[++index]);
    else throw new Error("Usage: node scripts/diagnose-memory.mjs [--url http(s)://host:port] [--capture 1..120]");
  }
  if (seconds !== null && (!Number.isInteger(seconds) || seconds < 1 || seconds > 120)) throw new Error("--capture must be an integer from 1 to 120");
  const url = new URL(base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== "/") throw new Error("--url must be an HTTP(S) origin");
  // The local HTTPS dev launcher uses a self-signed certificate. Keep normal
  // certificate verification on every non-loopback connection.
  if (url.protocol === "https:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) dispatcher = new Agent({ connect: { rejectUnauthorized: false } });
  let cookie = "";
  const send = (path, body, contentType = "application/json") => fetch(new URL(path, url), {
    ...(dispatcher ? { dispatcher } : {}), redirect: "manual", signal: AbortSignal.timeout(15_000),
    headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { origin: url.origin, "content-type": contentType } : {}) },
    ...(body !== undefined ? { method: "POST", body } : {}),
  });
  async function call(path, body, retry = true) {
    const response = await send(path, body === undefined ? undefined : JSON.stringify(body));
    if (retry && (response.status === 401 || (response.status >= 300 && response.status < 400))) {
      const password = process.env.PI_WEB_PASSWORD ?? (await readFile(process.env.PI_WEB_PASSWORD_FILE || join(homedir(), ".pi-web/dev-password"), "utf8")).trim();
      const login = await send("/login", new URLSearchParams({ password }).toString(), "application/x-www-form-urlencoded");
      cookie = login.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
      await login.body?.cancel();
      await response.body?.cancel();
      if (!cookie) throw new Error("Authentication failed; set PI_WEB_PASSWORD or PI_WEB_PASSWORD_FILE");
      return call(path, body, false);
    }
    if (!response.ok) { await response.body?.cancel(); throw new Error(`Memory diagnostics returned HTTP ${response.status}`); }
    return response.json();
  }
  if (seconds !== null) {
    await call("/api/server-memory/attribution", { action: "start", durationSeconds: seconds });
    process.stderr.write(`Sampling allocations for ${seconds}s…\n`);
    const deadline = Date.now() + (seconds + 15) * 1000;
    while (true) {
      await delay(1000);
      const report = await call("/api/server-memory/attribution");
      if (!report.profile.active) break;
      if (Date.now() > deadline) throw new Error("Capture result timed out; read the report again later");
    }
  }
  const report = await call("/api/server-memory?diagnostics=1");
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}
try { await main(); }
catch (error) { process.stderr.write(`${error instanceof Error ? error.message : "Memory diagnostics failed"}\n`); process.exitCode = 1; }
finally { await dispatcher?.close(); }
