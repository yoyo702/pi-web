/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

// A hub reduced to one page with one frame, as its own process: the frame goes
// through the real proxy with a real grant, the page only records and sends
// messages. Usage: hub-parent.cjs <machine address> <hub port> <machine's port on the hub>.
//
// In the page: `received` holds the messages, `send(message)` answers, and
// `init` is what every `ready` is answered with. `?init=` changes it (JSON),
// `?path=` is what the frame loads, `?hidden` hides it from the start.
const http = require("node:http");
const auth = require("../../server/auth.cjs");
const { createUpstream } = require("../../server/hub/upstream.cjs");
const { createMachineProxy } = require("../../server/hub/proxy.cjs");

const [address, hubPort, machinePort] = [process.argv[2], Number(process.argv[3]), Number(process.argv[4])];
const HOST = "127.0.0.1";

const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Hub</title>
<style>html,body{margin:0;height:100%}iframe{display:block;width:100vw;height:100vh;border:0}</style></head><body><iframe id="machine" allow="clipboard-read; clipboard-write; fullscreen; autoplay"></iframe><script>
const params = new URLSearchParams(location.search);
const frame = document.getElementById("machine");
const origin = "http://${HOST}:${machinePort}";
window.received = [];
window.init = { type: "init", machineId: "m1", visible: true, barProjects: [], barFull: false, ...JSON.parse(params.get("init") || "{}") };
window.send = (message) => frame.contentWindow.postMessage({ source: "pi-web-hub", protocol: 1, ...message }, origin);
window.addEventListener("message", (event) => {
  if (event.source !== frame.contentWindow || event.origin !== origin) return;
  window.received.push(event.data);
  if (event.data.type === "ready") window.send(window.init);
});
if (params.has("hidden")) frame.style.display = "none";
frame.src = origin + (params.get("path") || "/");
</script></body></html>`;

async function post(path, body) {
  const response = await fetch(address + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response.json();
}

async function main() {
  const { token } = await post("/api/hub-link/create", {});
  const { grantId, secret } = await post("/api/hub-link/redeem", { token, hubName: "Test hub" });
  const machine = { id: "m1", name: "dev1", address, port: machinePort, grantId, secret, fingerprint: null, plainHttpAccepted: false };
  const upstream = createUpstream(machine);
  const isAllowedHost = (host) => host === `${HOST}:${hubPort}` || host === `${HOST}:${machinePort}`;
  const proxy = createMachineProxy({ machine, upstream, hubPort, protocol: "http", isAllowedHost });
  const ignoreClosed = (_req, res) => res.on("error", () => res.destroy());
  http.createServer((req, res) => { ignoreClosed(req, res); proxy.handle(req, res); }).on("upgrade", proxy.upgrade).listen(machinePort, HOST, () => {
    http.createServer((_req, res) => {
      const { token: session, expiresAt } = auth.createSession();
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Set-Cookie": auth.cookieValue(session, expiresAt, false) });
      res.end(page);
    }).listen(hubPort, HOST, () => process.send("ready"));
  });
  // Leaves no grant behind on the machine.
  process.once("disconnect", async () => {
    await upstream.json("DELETE", "/api/hub-link/grant").catch(() => {});
    process.exit(0);
  });
}

main().catch((error) => { console.error(error); process.exit(1); });
