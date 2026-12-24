/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const os = require("node:os");

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const LOCAL_HOST_REFRESH_MS = 30_000;

function isLoopbackHost(hostname) { return LOOPBACK_HOSTS.has(hostname); }

function hostnameOf(hostHeader) {
  const value = String(hostHeader || "").toLowerCase();
  if (value.startsWith("[")) return value.slice(0, value.indexOf("]") + 1);
  return value.replace(/:\d+$/, "");
}

// DNS rebinding defense: a hostile page whose domain resolves to 127.0.0.1
// sends matching Origin/Host headers, so same-origin checks alone are not
// enough. Only accept Host names that actually belong to this machine, plus
// anything listed in PI_WEB_ALLOWED_HOSTS (defaults to Tailscale Serve names;
// entries starting with "*." match any subdomain).
function createAllowedHost(hostname) {
  const extraAllowedHosts = String(process.env.PI_WEB_ALLOWED_HOSTS ?? "*.ts.net").split(",").map((value) => value.trim().toLowerCase()).filter(Boolean);
  // isAllowedHost runs for every request, so snapshot this machine's names and
  // interface addresses instead of querying the OS each time. Refreshing keeps
  // newly acquired LAN/Tailscale addresses working without a restart.
  let localHostNames = null;
  let localHostNamesAt = 0;
  function getLocalHostNames() {
    const now = Date.now();
    if (localHostNames && now - localHostNamesAt < LOCAL_HOST_REFRESH_MS) return localHostNames;
    const machine = os.hostname().toLowerCase();
    const names = new Set([...LOOPBACK_HOSTS, hostname.toLowerCase(), machine, `${machine.replace(/\.local$/, "")}.local`]);
    for (const addresses of Object.values(os.networkInterfaces())) {
      for (const address of addresses || []) {
        const value = address.address.toLowerCase();
        names.add(address.family === "IPv6" ? `[${value}]` : value);
      }
    }
    localHostNames = names;
    localHostNamesAt = now;
    return names;
  }
  function isAllowedHost(hostHeader) {
    const name = hostnameOf(hostHeader);
    if (!name) return false;
    if (getLocalHostNames().has(name)) return true;
    return extraAllowedHosts.some((allowed) => allowed.startsWith("*.") ? name.endsWith(allowed.slice(1)) : name === allowed);
  }

  return { isAllowedHost, isLocalName: (name) => getLocalHostNames().has(name) };
}

module.exports = { createAllowedHost, isLoopbackHost };
