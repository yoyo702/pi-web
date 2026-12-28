"use strict";

/**
 * The address under which programs this server starts reach it: over loopback when it listens on every
 * interface, else at the one address it is bound to.
 */
function localUrl(pathname) {
  const host = process.env.PI_WEB_RUNTIME_HOST || "127.0.0.1";
  const port = process.env.PI_WEB_RUNTIME_PORT || process.env.PI_WEB_INTERNAL_PORT || "30141";
  const address = ["0.0.0.0", ""].includes(host) ? "127.0.0.1" : ["::", "[::]"].includes(host) ? "[::1]" : host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `${process.env.PI_WEB_RUNTIME_PROTOCOL === "https" ? "https" : "http"}://${address}:${port}${pathname}`;
}

module.exports = { localUrl };
