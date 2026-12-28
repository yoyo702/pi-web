#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

/**
 * MCP server over stdio that Claude and Codex start for a Bot's chat (lib/bot-agents.ts). It knows no
 * tool itself: it passes `tools/list` and `tools/call` on to the TianForge server that started the chat,
 * with the chat's own token. A call can take as long as the user needs to answer a question.
 */
const http = require("node:http");
const https = require("node:https");
const readline = require("node:readline");

const url = process.env.TIANFORGE_BOT_TOOLS_URL;
const token = process.env.TIANFORGE_BOT_TOOLS_TOKEN;
/** Calls under way, by request id. */
const calls = new Map();

function forward(id, method, params) {
  return new Promise((resolve, reject) => {
    const target = new URL(url), data = JSON.stringify({ token, method, params });
    // The server's certificate names its public host, not the loopback address used here; the token authenticates.
    const request = (target.protocol === "https:" ? https : http).request(target, { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) }, rejectUnauthorized: false }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => {
        try {
          const body = JSON.parse(text);
          if (response.statusCode === 200) resolve(body); else reject(new Error(body.error || `TianForge answered ${response.statusCode}`));
        } catch { reject(new Error("TianForge did not answer")); }
      });
      response.on("error", reject);
    });
    request.on("error", () => reject(new Error("TianForge is not reachable")));
    calls.set(id, request);
    request.end(data);
  }).finally(() => calls.delete(id));
}

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

async function handle({ id, method, params }) {
  if (method === "notifications/cancelled") { calls.get(params?.requestId)?.destroy(); return; }
  if (id === undefined) return;
  try {
    let result = {};
    if (method === "initialize") result = { protocolVersion: params?.protocolVersion || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "TianForge Bot", version: "1" } };
    else if (method === "tools/list" || method === "tools/call") result = await forward(id, method, params);
    else if (method !== "ping") return send({ id, error: { code: -32601, message: `Unknown method ${method}` } });
    send({ id, result });
  } catch (error) { send({ id, error: { code: -32000, message: error.message } }); }
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  void handle(message);
}).on("close", () => process.exit(0));
