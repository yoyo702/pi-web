/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

// The hub's side of the relay protocol; the relay itself is the Go program in relay/ (relay.go), which must agree
// with what is here: ids, the signed text, close codes, message sizes. After Kettu's relay protocol 1: a host keeps
// a control socket, the relay tells it of each device, and the host opens a socket for that device which the
// relay joins to it. Unlike Kettu's, a device is a browser that speaks TLS itself: the relay finds the host by
// the name the browser asks for (SNI) and passes the encrypted bytes on unread.
const crypto = require("node:crypto");
const { Duplex } = require("node:stream");

const PROTOCOL = 1;
/** WebSocket messages are at most this; bytes are sent in pieces of half of it. */
const MAX_MESSAGE = 64 * 1024;
const CHUNK = 32 * 1024;
/** A socket that holds more than this unsent stops reading the other side until it drained. */
const HIGH_WATER = 1024 * 1024;

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
function base32(bytes) {
  let bits = 0, value = 0, out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { out += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** A host's id: the first 16 bytes of the SHA-256 of its raw Ed25519 public key, in base32. It is also its name's first label. */
const hostId = (rawPublicKey) => base32(crypto.createHash("sha256").update(rawPublicKey).digest().subarray(0, 16));
const isHostId = (value) => typeof value === "string" && /^[a-z2-7]{26}$/.test(value);
const rawPublicKey = (keyObject) => Buffer.from((keyObject.type === "public" ? keyObject : crypto.createPublicKey(keyObject)).export({ format: "jwk" }).x, "base64url");
const publicKeyFromRaw = (raw) => crypto.createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(raw).toString("base64url") }, format: "jwk" });
/** What a host signs: bound to this relay, this id and this challenge, so that it cannot be used again elsewhere. */
const signedText = (origin, id, nonce) => `tianforge-relay/${PROTOCOL}\n${origin}\n${id}\n${nonce}`;
const randomToken = () => crypto.randomBytes(32).toString("base64url");
const isAccessKey = (value) => typeof value === "string" && /^tfr_[A-Za-z0-9_-]{43}$/.test(value);
const newAccessKey = () => `tfr_${randomToken()}`;
/** Constant time, also for keys of another length. */
function sameSecret(given, expected) {
  const a = crypto.createHash("sha256").update(String(given)).digest(), b = crypto.createHash("sha256").update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

/** `https://relay.example.com#key=tfr_...`: where the relay is and its access key. Null when it is not one. */
function parseLink(text) {
  let url;
  try { url = new URL(String(text).trim()); } catch { return null; }
  const key = new URLSearchParams(url.hash.slice(1)).get("key");
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (!(url.protocol === "https:" || (url.protocol === "http:" && loopback)) || url.pathname !== "/" || url.search || url.username || url.password || !isAccessKey(key)) return null;
  return { origin: url.origin, hostname: url.hostname.toLowerCase(), key };
}
const formatLink = (origin, key) => `${origin}#key=${key}`;

/** A WebSocket as a stream, for a server that takes connections: `remoteAddress` is the device's, as the relay saw it. */
function socketStream(socket, remoteAddress) {
  const stream = new Duplex({
    write(chunk, _, callback) {
      if (socket.readyState !== 1) return callback(new Error("relay socket closed"));
      for (let at = 0; at < chunk.length; at += CHUNK) socket.send(chunk.subarray(at, at + CHUNK), { binary: true });
      if (socket.bufferedAmount <= HIGH_WATER) return callback();
      // Until what is queued went out.
      const wait = setInterval(() => { if (socket.readyState !== 1 || socket.bufferedAmount <= HIGH_WATER) { clearInterval(wait); callback(); } }, 20);
    },
    read() { socket.resume(); },
    final(callback) { socket.close(1000); callback(); },
    destroy(error, callback) { if (socket.readyState < 2) socket.terminate(); callback(error); },
  });
  socket.on("message", (data, isBinary) => {
    if (!isBinary) return stream.destroy();
    if (!stream.push(Buffer.from(data))) socket.pause();
  });
  socket.on("close", () => stream.push(null));
  socket.on("error", (error) => stream.destroy(error));
  // What the server asks of a socket.
  Object.assign(stream, { remoteAddress, remotePort: 0, remoteFamily: remoteAddress?.includes(":") ? "IPv6" : "IPv4", setTimeout() { return stream; }, setNoDelay() { return stream; }, setKeepAlive() { return stream; }, ref() { return stream; }, unref() { return stream; } });
  return stream;
}

/** Close codes, as Kettu's relay has them. */
const CODES = { malformed: 4400, unauthorized: 4401, forbidden: 4403, offline: 4404, timeout: 4408, replaced: 4409, tooMany: 4429 };

module.exports = { PROTOCOL, MAX_MESSAGE, CHUNK, HIGH_WATER, CODES, base32, hostId, isHostId, rawPublicKey, publicKeyFromRaw, signedText, randomToken, isAccessKey, newAccessKey, sameSecret, parseLink, formatLink, socketStream };
