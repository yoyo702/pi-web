/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const authDir = path.join(os.homedir(), ".pi-web");
const passwordFile = path.join(authDir, "dev-password");

function readStoredPassword() {
  try {
    const stat = fs.statSync(passwordFile);
    if ((stat.mode & 0o077) !== 0) fs.chmodSync(passwordFile, 0o600);
    const value = fs.readFileSync(passwordFile, "utf8").trim();
    return value || null;
  } catch { return null; }
}

function localPassword() {
  if (process.env.PI_WEB_PASSWORD) return process.env.PI_WEB_PASSWORD;
  const stored = readStoredPassword();
  if (stored) return stored;
  const generated = crypto.randomBytes(18).toString("base64url");
  fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(passwordFile, `${generated}\n`, { mode: 0o600, flag: "wx" });
  console.log(`Generated a persistent TianForge password: ${generated}`);
  console.log(`Stored securely at ${passwordFile}. This message is shown only once.`);
  return generated;
}

function lanAddresses() {
  return Object.values(os.networkInterfaces()).flat().filter((entry) => entry && entry.family === "IPv4" && !entry.internal).map((entry) => entry.address);
}

/** The mkcert certificate for this machine's current addresses, made anew when one is missing. */
function ensureCertificate(root, ips) {
  const certDir = path.join(root, ".certs");
  const cert = path.join(certDir, "pi-web.pem");
  const key = path.join(certDir, "pi-web-key.pem");
  fs.mkdirSync(certDir, { recursive: true, mode: 0o700 });
  const coversCurrentAddresses = () => {
    if (!fs.existsSync(cert) || !fs.existsSync(key)) return false;
    const inspected = spawnSync("openssl", ["x509", "-in", cert, "-noout", "-checkend", "86400", "-ext", "subjectAltName"], { encoding: "utf8" });
    if (inspected.status !== 0) return false;
    const details = `${inspected.stdout || ""}\n${inspected.stderr || ""}`;
    return ips.every((ip) => details.includes(`IP Address:${ip}`));
  };
  if (!coversCurrentAddresses()) {
    const install = spawnSync("mkcert", ["-install"], { stdio: "inherit" });
    if (install.status !== 0) throw new Error("mkcert -install failed");
    const generated = spawnSync("mkcert", ["-cert-file", cert, "-key-file", key, "localhost", "127.0.0.1", "::1", ...ips], { stdio: "inherit" });
    if (generated.status !== 0) throw new Error("mkcert certificate generation failed");
    fs.chmodSync(key, 0o600);
  }
  return { cert, key };
}

module.exports = { readStoredPassword, ensureCertificate, lanAddresses, localPassword };
