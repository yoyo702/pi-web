/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const crypto = require("node:crypto");
const { readJsonBody } = require("./http-body.cjs");
const { writeJson } = require("./auth-http.cjs");

// The QR token, the issuer's private control key and the claimant's proof are
// separate. Only the first claimant can collect, even if someone copied the QR.
const random = () => crypto.randomBytes(24).toString("base64url");
function createPairings(now = Date.now) {
  const entries = new Map();
  function get(token) {
    const entry = entries.get(token);
    if (!entry) return null;
    if (entry.expiresAt > now() && entry.valid()) return entry;
    entries.delete(token);
    return null;
  }
  function control(body, valid = () => true) {
    if (body?.action === "create") {
      for (const key of entries.keys()) get(key);
      while (entries.size >= 32) entries.delete(entries.keys().next().value);
      const token = "pair_" + random();
      const owner = random();
      const expiresAt = now() + 300_000;
      entries.set(token, { owner, expiresAt, valid, state: "waiting", failures: 0 });
      return { token, owner, expiresAt };
    }
    const entry = get(body?.token);
    if (!entry || entry.owner !== body.owner) return null;
    if (body.action === "cancel") {
      entries.delete(body.token);
      return { state: "cancelled" };
    }
    if (body.action === "approve" && entry.state === "pending" && body.code === entry.code) entry.state = "approved";
    else if (body.action !== "status") return null;
    const { state, code, name, address } = entry;
    return { state, code, name, address };
  }
  function claim(token, proof, name, address, issue) {
    const entry = get(token);
    if (!entry || entry.state === "done") return null;
    if (typeof proof !== "string" || !/^[a-zA-Z0-9_-]{32,64}$/.test(proof) || (entry.proof && entry.proof !== proof)) {
      if (++entry.failures >= 5) entries.delete(token);
      return null;
    }
    if (entry.state === "waiting") {
      const code = String(crypto.randomInt(1000000)).padStart(6, "0");
      Object.assign(entry, { state: "pending", proof, code, name: String(name || "Unknown").slice(0, 300), address });
    }
    if (entry.state !== "approved") return { pending: entry.code };
    const result = issue(entry);
    entry.state = "done";
    return result;
  }
  async function manage(req, res, extra = {}) {
    const auth = require("./auth.cjs");
    if (req.method !== "POST") return writeJson(res, 405, { error: "POST required" });
    if (!auth.isSameOrigin(req) || auth.isHubRequest(req)) return writeJson(res, 403, { error: "Open this page directly." });
    let body;
    try { body = await readJsonBody(req, 4096); } catch { return writeJson(res, 400, { error: "Invalid request" }); }
    if (auth.signInRequired(req)) return writeJson(res, 401, { error: "Sign in again." });
    const result = control(body, auth.sessionValidity(req));
    if (!result) return writeJson(res, 410, { error: "Pairing expired or cancelled. Generate a new QR code." });
    return writeJson(res, 200, body.action === "create" ? { ...result, ...extra } : result);
  }
  return { control, claim, manage };
}
module.exports = { createPairings };
