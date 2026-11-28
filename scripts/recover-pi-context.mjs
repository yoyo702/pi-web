#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { homedir } from "node:os";
import { createJiti } from "jiti";
import { buildSessionProjection, createAgentSessionServices, createAgentSessionFromServices, SessionManager } from "@earendil-works/pi-coding-agent";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => args[args.indexOf(name) + 1];
const origin = flag("--origin") ? value("--origin") : "http://127.0.0.1:30141";
const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent");
const jiti = createJiti(import.meta.url);
const { createContextRecovery, createContextRecoveryExtension, estimateRequestTokens } = await jiti.import("../lib/context-recovery.ts");
const { createContextRecoveryBackup } = await jiti.import("../lib/context-recovery-backup.ts");
const { recoveryCheckpointPath } = await jiti.import("../lib/context-recovery-checkpoint.ts");

async function main() {
  const usage = "Usage: node scripts/recover-pi-context.mjs --file <session.jsonl> [--apply] [--origin <URL>] [--server-stopped]";
  if (flag("--help")) { console.log(usage); return; }
  const fileArg = flag("--file") ? value("--file") : undefined;
  if (!fileArg || fileArg.startsWith("--")) throw new Error(usage);
  const file = resolve(fileArg);
  const entries = readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const header = entries.find((entry) => entry.type === "session");
  if (!header?.id || !header.cwd) throw new Error("Session header is invalid");
  const projection = buildSessionProjection(entries.filter((entry) => entry.type !== "session"));
  console.log(JSON.stringify({ sessionId: header.id, cwd: header.cwd, file, originalEntries: entries.length, estimatedTokens: estimateRequestTokens(projection.messages), apply: flag("--apply") }, null, 2));
  if (!flag("--apply")) {
    console.log("Preview only. Add --apply to back up and recover this same conversation.");
    return;
  }
  const headers = { "Content-Type": "application/json", Origin: new URL(origin).origin, ...(process.env.PI_WEB_RECOVERY_COOKIE ? { Cookie: process.env.PI_WEB_RECOVERY_COOKIE } : {}) };
  let online = false;
  try {
    await fetch(`${origin}/api/agent/${encodeURIComponent(header.id)}`, { headers, signal: AbortSignal.timeout(5000) });
    online = true;
  } catch (error) {
    if (error.cause?.code !== "ECONNREFUSED") throw new Error(`Cannot verify the server's writer state: ${error.message}. No session file was changed.`);
  }
  if (online) {
    const response = await fetch(`${origin}/api/agent/${encodeURIComponent(header.id)}`, {
      method: "POST", headers, body: JSON.stringify({ type: "recover_context" }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Recovery HTTP ${response.status}; load the updated server and use Session info → Recover context in the signed-in browser.`);
    console.log(JSON.stringify(data.data, null, 2));
    return;
  }
  if (!flag("--server-stopped")) throw new Error("The server is unreachable. Verify it is stopped, then repeat with --server-stopped; no offline writer was opened.");
  const backup = createContextRecoveryBackup(file, agentDir);
  const services = await createAgentSessionServices({
    cwd: header.cwd, agentDir,
    resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, extensionFactories: [createContextRecoveryExtension()] },
  });
  const originalModel = entries.filter((entry) => entry.type === "model_change").at(-1);
  const model = originalModel ? services.modelRuntime.getModel(originalModel.provider, originalModel.modelId) : undefined;
  if (originalModel && !model) throw new Error("Original model is unavailable; session file was not opened for writing");
  const { session } = await createAgentSessionFromServices({ services, sessionManager: SessionManager.open(file), ...(model ? { model } : {}) });
  try {
    if (originalModel && (session.model?.id !== originalModel.modelId || session.model?.provider !== originalModel.provider)) throw new Error("Original model is unavailable; refusing to switch the conversation's model silently");
    const recovery = createContextRecovery(session, { checkpointPath: recoveryCheckpointPath(agentDir, session.sessionId) });
    await recovery.prepare(true);
    console.log(JSON.stringify({ recovered: true, sessionId: session.sessionId, backup, contextUsage: session.getContextUsage() }, null, 2));
  } finally { session.dispose(); }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
