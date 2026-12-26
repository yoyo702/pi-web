/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const { createInterface } = require("node:readline/promises");
const { setTimeout: delay } = require("node:timers/promises");
const { QrCode, Ecc } = require("@rc-component/qrcode/lib/libs/qrcodegen");
const { lanAddresses, readStoredPassword } = require("./https-setup.cjs");
const { signedIn } = require("./service.cjs");

function terminalQR(link) {
  const qr = QrCode.encodeText(link, Ecc.MEDIUM);
  const rows = [];
  for (let y = -4; y < qr.size + 4; y += 2) {
    let row = "";
    for (let x = -4; x < qr.size + 4; x++) {
      row += " ▀▄█"[Number(qr.getModule(x, y)) + 2 * Number(qr.getModule(x, y + 1))];
    }
    rows.push("\x1b[30;107m" + row + "\x1b[0m");
  }
  return rows.join("\n");
}

async function pair(service, args) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Run tianforge pair in an interactive terminal.");
  const password = process.env.PI_WEB_PASSWORD || readStoredPassword();
  if (!password) throw new Error("Set PI_WEB_PASSWORD or pair in Settings → Remote access.");
  if (args.length && (args.length !== 2 || args[0] !== "--address")) throw new Error("Usage: tianforge pair [--address https://machine:30141]");
  const hosts = lanAddresses().map(ip => `https://${ip}:${service.port}`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const abort = new AbortController();
  const stop = () => abort.abort();
  rl.on("SIGINT", stop).on("close", stop);
  const { signal } = abort;
  try {
    let origin = args[1] || hosts[0];
    if (!args.length && hosts.length > 1) {
      hosts.forEach((host, i) => console.log(`${i + 1}  ${host}`));
      origin = hosts[Number(await rl.question("Hub-reachable address [1] > ", { signal }) || 1) - 1];
    }
    if (!origin || !origin.startsWith("https://") || new URL(origin).origin !== origin) throw new Error("Choose an HTTPS origin reachable from the hub.");
    await signedIn(service.url, password, async call => {
      const manage = body => call("POST", "/api/hub-link/pair", body);
      const { owner, token, expiresAt } = await manage({ action: "create" });
      const link = origin + "/hub-link#token=" + token;
      const control = (action, code) => manage({ token, owner, action, code });
      const timer = setTimeout(stop, Math.max(0, expiresAt - Date.now()));
      try {
        console.log("Hub → Add machine → Scan QR code. Expires in five minutes. Ctrl+C cancels.");
        console.log(terminalQR(link));
        console.log(link);
        while (!signal.aborted) {
          await delay(1200, undefined, { signal });
          const { state, code, name, address } = await control("status");
          if (state === "done") { console.log("Hub authorized."); return; }
          if (state !== "pending") continue;
          const clean = value => String(value).replace(/[\p{Cc}\p{Cf}]/gu, "");
          console.log(`Hub ${clean(name)} (${clean(address)}) requests full access. Verification code ${code}`);
          const answer = await rl.question("If the code matches, enter it to approve. Enter cancels > ", { signal });
          if (answer.trim() !== code) { console.log("Pairing cancelled."); return; }
          await control("approve", code);
          console.log("Approved. Waiting for the hub…");
        }
      } finally {
        clearTimeout(timer);
        await control("cancel").catch(() => {});
      }
    });
  } catch (error) {
    if (error.name === "AbortError") console.log("Pairing cancelled or expired.");
    else throw error;
  } finally { rl.close(); }
}
module.exports = { pair, terminalQR };
