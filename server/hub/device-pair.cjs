/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";
const auth = require("../auth.cjs");
const { writeJson } = require("../auth-http.cjs");
const { readJsonBody } = require("../http-body.cjs");
const { createPairings } = require("../confirmed-pairing.cjs");

// No third-party resources or Next scripts have access to the fragment.
const page = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pair with TianForge Hub</title>
<style>body{margin:0;background:#111318;color:white;font:16px system-ui;display:grid;place-items:center;min-height:100dvh}main{width:min(80vw,340px);text-align:center}h1{font-size:21px}p{line-height:1.55;color:#bbc1cd}strong{font:600 36px monospace;letter-spacing:.13em}a{color:#94b9ff}</style>
<main><h1>TianForge Hub</h1><strong></strong><p role="status">Requesting access…</p><a href="/login">Use password instead</a></main>
<script>
const token = new URLSearchParams(location.hash.slice(1)).get("token");
history.replaceState(null,"",location.pathname);
const proof = Array.from(crypto.getRandomValues(new Uint8Array(24)), n => n.toString(16).padStart(2,"0")).join("");
const statusLine = document.querySelector("p");
async function poll() {
  try {
    const response = await fetch("/device-pair", {method:"POST", headers:{"Content-Type":"application/json"},body:JSON.stringify({token,proof}),cache:"no-store"});
    if (response.status === 200) return location.replace("/hub");
    if (response.status === 202) {
      document.querySelector("strong").textContent = (await response.json()).pending;
      statusLine.textContent = "Check that this code matches on the device showing the QR code, then approve there.";
      return setTimeout(poll,1500);
    }
    document.querySelector("strong").textContent = "";
    statusLine.textContent = "This code expired, was declined or was already used. Scan a new code.";
  } catch { statusLine.textContent = "Connection lost. Retrying…"; setTimeout(poll,3000); }
}
poll();
</script></html>`;

function createDevicePairing() {
  const pairs = createPairings();
  async function handle(req, res, url) {
    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'" });
      return res.end(page);
    }
    if (req.method !== "POST") return writeJson(res, 405, {});
    if (!auth.isSameOrigin(req) || !req.headers.origin || !/^application\/json\b/i.test(req.headers["content-type"] || "")) return writeJson(res, 403, {});
    let body;
    try { body = await readJsonBody(req, 1024); } catch { return writeJson(res, 400, {}); }
    const meta = auth.requestMeta(req, "pair");
    const answer = pairs.claim(body?.token, body?.proof, meta.userAgent, meta.address, () => auth.createSession(meta));
    if (!answer) return writeJson(res, 410, {});
    if (answer.pending) return writeJson(res, 202, answer);
    return writeJson(res, 200, { authenticated: true }, { "Set-Cookie": auth.cookieValue(answer.token, answer.expiresAt, auth.usesHttps(req, url)) });
  }
  return { handle, manage: pairs.manage };
}
module.exports = { createDevicePairing };
