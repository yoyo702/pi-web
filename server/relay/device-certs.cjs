/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

/**
 * Certificates of the devices that may open the hub through its relay. The hub is their only issuer: its key
 * is kept in `file` (0600) and never leaves the hub. A device gets its certificate and key as a PKCS#12 file,
 * locked with a one-time password shown on the hub's page; the file is fetched once from a link in a QR code,
 * the only thing the hub answers through the relay without a certificate. Whoever lacks a certificate gets no
 * page at all, not even the sign-in.
 *
 * Only the certificates, never the devices' keys, are kept. A revoked one is refused at once, open connections too.
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const MAX_DEVICES = 50;
/** A link to fetch a device's file, and the file, are kept this long, and only in memory. */
const PENDING_MS = 10 * 60_000;
const DEVICE_DAYS = 825;
const AUTHORITY_YEARS = 20;
const NAME = /^[^\u0000-\u001f\u007f]{1,60}$/;
// Without 0/o, 1/l/i: typed from the screen on a phone.
const PASSWORD_LETTERS = "abcdefghjkmnpqrstuvwxyz23456789";

const forge = () => require("node-forge");
/** By Node, not by forge, whose JavaScript key generation would hold the hub for seconds. */
const rsaKeys = () => new Promise((resolve, reject) => crypto.generateKeyPair("rsa", { modulusLength: 2048 }, (error, publicKey, privateKey) => {
  if (error) return reject(error);
  const { pki } = forge();
  resolve({ publicKey: pki.publicKeyFromPem(publicKey.export({ type: "spki", format: "pem" })), privateKey: pki.privateKeyFromPem(privateKey.export({ type: "pkcs1", format: "pem" })) });
}));

function password() {
  const bytes = crypto.randomBytes(12);
  const letters = [...bytes].map((byte) => PASSWORD_LETTERS[byte % PASSWORD_LETTERS.length]).join("");
  return `${letters.slice(0, 4)}-${letters.slice(4, 8)}-${letters.slice(8)}`;
}
const serial = () => `7${crypto.randomBytes(15).toString("hex")}`;

function createDeviceCertificates({ file, now = () => Date.now() }) {
  let saved = read();
  /** token → { id, p12, name, expiresAt } */
  const pending = new Map();
  /** id → sockets that came with its certificate. */
  const open = new Map();
  // Keep failed revocations visible for retry, but deny them in this process.
  const revoking = new Set();

  function read() {
    try {
      const value = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!value?.authority?.key || !value.authority.cert || !Array.isArray(value.devices)) throw new Error("damaged");
      return value;
    } catch (error) {
      if (error.code === "ENOENT") return null;
      // Set aside, never written over: devices with its certificates can be issued new ones.
      try { fs.renameSync(file, `${file}.damaged-${Date.now()}`); } catch { /* read-only */ }
      console.warn(`[pi-web hub] ${path.basename(file)} cannot be read; devices need new certificates`);
      return null;
    }
  }
  function save(next) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(next), { mode: 0o600, flag: "wx" });
      fs.renameSync(temp, file);
      saved = next;
    } finally { fs.rmSync(temp, { force: true }); }
  }

  /** Made the first time a device is added. */
  async function authority() {
    if (saved) return saved.authority;
    const { pki, md } = forge();
    const keys = await rsaKeys();
    if (saved) return saved.authority;
    const cert = pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = serial();
    cert.validity.notBefore = new Date(now() - 60_000);
    cert.validity.notAfter = new Date(now() + AUTHORITY_YEARS * 365 * 24 * 3600_000);
    const subject = [{ name: "commonName", value: "TianForge hub devices" }, { name: "organizationName", value: "TianForge" }];
    cert.setSubject(subject);
    cert.setIssuer(subject);
    // Only for devices' sign-in: should someone trust it for websites, it still vouches for none.
    cert.setExtensions([{ name: "basicConstraints", cA: true, pathLenConstraint: 0, critical: true }, { name: "keyUsage", keyCertSign: true, cRLSign: true, critical: true },
      { name: "extKeyUsage", clientAuth: true }, { name: "subjectKeyIdentifier" }]);
    cert.sign(keys.privateKey, md.sha256.create());
    save({ authority: { key: pki.privateKeyToPem(keys.privateKey), cert: pki.certificateToPem(cert) }, devices: [] });
    return saved.authority;
  }

  const live = () => (saved?.devices ?? []).filter((device) => !device.revokedAt && device.expiresAt > now());
  const shown = (device) => ({ id: device.id, name: device.name, createdAt: device.createdAt, expiresAt: device.expiresAt,
    installedAt: device.installedAt ?? null, revokedAt: device.revokedAt ?? null,
    pendingUntil: [...pending.values()].find((entry) => entry.id === device.id)?.expiresAt ?? null });

  function sweep() {
    for (const [token, entry] of pending) if (entry.expiresAt <= now()) pending.delete(token);
  }

  return {
    /** What the relay's TLS asks devices for; null while no device was added. */
    authorityCert: () => saved?.authority.cert ?? null,

    list() { sweep(); return (saved?.devices ?? []).filter((device) => !device.revokedAt).map(shown); },

    /** A device's file and its password, fetched once from `/device-cert/<token>` within ten minutes. */
    async add(name) {
      const label = String(name ?? "").trim();
      if (!NAME.test(label)) throw Object.assign(new Error("Give the device a name of up to 60 characters."), { status: 400 });
      if (live().length >= MAX_DEVICES) throw Object.assign(new Error(`At most ${MAX_DEVICES} devices. Remove one first.`), { status: 409 });
      sweep();
      const { pki, md, pkcs12, asn1 } = forge();
      const ca = await authority();
      const caCert = pki.certificateFromPem(ca.cert), caKey = pki.privateKeyFromPem(ca.key);
      const keys = await rsaKeys();
      if (live().length >= MAX_DEVICES) throw Object.assign(new Error(`At most ${MAX_DEVICES} devices. Remove one first.`), { status: 409 });
      const cert = pki.createCertificate();
      const id = serial();
      cert.publicKey = keys.publicKey;
      cert.serialNumber = id;
      cert.validity.notBefore = new Date(now() - 60_000);
      cert.validity.notAfter = new Date(now() + DEVICE_DAYS * 24 * 3600_000);
      cert.setSubject([{ name: "commonName", value: label }, { name: "organizationName", value: "TianForge" }]);
      cert.setIssuer(caCert.subject.attributes);
      cert.setExtensions([{ name: "basicConstraints", cA: false, critical: true }, { name: "keyUsage", digitalSignature: true, keyEncipherment: true, critical: true }, { name: "extKeyUsage", clientAuth: true }]);
      cert.sign(caKey, md.sha256.create());
      const secret = password();
      // 3DES and SHA-1: what iOS and Android both install. The device's own certificate only: the hub knows it by
      // that, and the issuer's would only be something a device could be talked into trusting.
      const p12 = pkcs12.toPkcs12Asn1(keys.privateKey, [cert], secret, { algorithm: "3des", friendlyName: `TianForge · ${label}` });
      const bytes = Buffer.from(asn1.toDer(p12).getBytes(), "binary");
      const device = { id, name: label, createdAt: now(), expiresAt: cert.validity.notAfter.getTime(), cert: pki.certificateToPem(cert) };
      const devices = [...saved.devices.filter((entry) => !entry.revokedAt || entry.revokedAt > now() - 365 * 24 * 3600_000), device];
      save({ ...saved, devices });
      const token = crypto.randomBytes(32).toString("base64url");
      const expiresAt = now() + PENDING_MS;
      pending.set(token, { id, p12: bytes, name: label, expiresAt });
      return { device: shown(device), token, password: secret, expiresAt };
    },

    /** The file for a link; null when it is unknown or expired. Fetching does not use it up: installing does. */
    download(token) {
      sweep();
      const entry = typeof token === "string" ? pending.get(token) : undefined;
      return entry ? { p12: entry.p12, name: entry.name } : null;
    },

    /** The device a connection's certificate belongs to, or null: issued here, not revoked, not expired. */
    deviceOf(peer) {
      if (!peer?.raw || !saved) return null;
      let presented;
      try { presented = new crypto.X509Certificate(peer.raw); } catch { return null; }
      const id = presented.serialNumber.toLowerCase().replace(/^0+/, "");
      const device = live().find((entry) => entry.id.replace(/^0+/, "") === id);
      if (!device || revoking.has(device.id) || new crypto.X509Certificate(device.cert).fingerprint256 !== presented.fingerprint256) return null;
      if (!device.installedAt) {
        try {
          save({ ...saved, devices: saved.devices.map(entry => entry === device ? { ...device, installedAt: now() } : entry) });
        } catch { return null; }
        for (const [token, entry] of pending) if (entry.id === device.id) pending.delete(token);
      }
      return device.id;
    },

    /** Keeps `socket` so that revoking its device closes it. */
    track(id, socket) {
      if (!open.has(id)) open.set(id, new Set());
      open.get(id).add(socket);
      socket.once("close", () => { open.get(id)?.delete(socket); if (!open.get(id)?.size) open.delete(id); });
    },

    revoke(id) {
      const device = saved?.devices.find((entry) => entry.id === id && !entry.revokedAt);
      if (!device) throw Object.assign(new Error("That device is not in the list."), { status: 404 });
      revoking.add(id);
      for (const [token, entry] of pending) if (entry.id === id) pending.delete(token);
      for (const socket of open.get(id) ?? []) socket.destroy();
      open.delete(id);
      save({ ...saved, devices: saved.devices.map(entry => entry === device ? { ...device, revokedAt: now() } : entry) });
      revoking.delete(id);
      return { revoked: true };
    },
  };
}

module.exports = { createDeviceCertificates, PENDING_MS, MAX_DEVICES };
