/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

// A hub's certificate from Let's Encrypt for its name on a relay. The check is over plain HTTP on port 80 of the
// relay, which passes it on to the hub unread, so that the hub's key never leaves the hub. (The relay, in Go,
// gets its own through autocert.)
const crypto = require("node:crypto");

/** Renewed once less than this is left. */
const RENEW_MS = 30 * 24 * 60 * 60_000;

const expiresAt = (cert) => { try { return Date.parse(new crypto.X509Certificate(cert).validTo); } catch { return 0; } };
const isFor = (cert, name) => { try { return new crypto.X509Certificate(cert).checkHost(name) === name; } catch { return false; } };
const needsRenewal = (saved, name, now = Date.now()) => !saved?.cert || !saved.key || !isFor(saved.cert, name) || expiresAt(saved.cert) - now < RENEW_MS;

/**
 * A certificate for `name`; `challenges` is where the answers to Let's Encrypt's checks are put for port 80.
 * `accountKey` (PEM) is kept by the caller and used again.
 */
async function issueCertificate({ name, accountKey, email, staging = false, challenges }) {
  const acme = require("acme-client");
  const client = new acme.Client({ directoryUrl: staging ? acme.directory.letsencrypt.staging : acme.directory.letsencrypt.production, accountKey });
  const [key, csr] = await acme.crypto.createCsr({ commonName: name, altNames: [name] });
  const cert = await client.auto({
    csr, termsOfServiceAgreed: true, challengePriority: ["http-01"], ...(email ? { email } : {}),
    challengeCreateFn: async (_, challenge, keyAuthorization) => { challenges.set(challenge.token, keyAuthorization); },
    challengeRemoveFn: async (_, challenge) => { challenges.delete(challenge.token); },
  });
  return { key: key.toString(), cert: cert.toString() };
}

async function newAccountKey() {
  return (await require("acme-client").crypto.createPrivateKey()).toString();
}

module.exports = { RENEW_MS, expiresAt, isFor, needsRenewal, issueCertificate, newAccountKey };
