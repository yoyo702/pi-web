import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { botsRoot, botWorkspace, incomingAccess, requireBot, sessionIndex, updateBot, writePrivate } from "./bot-store";
import { badRequest, conflict } from "./http-error";

type Server = { command: string; args?: string[]; tools: string[]; bots?: string[]; managed?: boolean };
type Definition = Pick<Server, "command" | "args">;
const file = () => join(botsRoot(), "mcp.json");
function servers(): Record<string, Server> {
  const all = existsSync(file()) ? JSON.parse(readFileSync(file(), "utf8")) : {};
  if (!all || typeof all !== "object" || Array.isArray(all)) throw badRequest("Invalid MCP configuration");
  return all;
}
const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function validate(name: string, def: Definition) {
  if (typeof name !== "string" || !/^[a-zA-Z0-9][\w.-]{0,63}$/.test(name) || Object.hasOwn(Object.prototype, name) ||
      typeof def?.command !== "string" || !def.command.trim() || def.command.length > 1024 || /[\0\r\n]/.test(def.command) ||
      !Array.isArray(def.args ?? []) || (def.args?.length ?? 0) > 64 ||
      def.args?.some(s => typeof s !== "string" || s.length > 4096 || s.includes("\0"))) throw badRequest("Invalid MCP command");
  return { command: def.command, args: def.args ?? [] };
}
export function mcpServers(id: string) {
  return Object.entries(servers()).filter(([, s]) => !s.bots || s.bots.includes(id)).map(([name, s]) =>
    ({ name, tools: s.tools, managed: s.managed === true && s.bots?.length === 1, version: fingerprint(s) }));
}
export const availableMcp = (id: string) => mcpServers(id).flatMap(s => s.tools.map(tool => s.name + "/" + tool));

// Never use a shell or inherit credentials. A probe and a call both close their process.
async function exchange(id: string, server: Definition, invoke?: { tool: string; input: object; check(): void }, signal?: AbortSignal) {
  if (signal?.aborted) throw badRequest("MCP call cancelled");
  invoke?.check();
  const child = spawn(server.command, server.args ?? [], { cwd: botWorkspace(id), env: { NODE_ENV: process.env.NODE_ENV, PATH: process.env.PATH, HOME: botWorkspace(id) }, stdio: ["pipe", "pipe", "ignore"] });
  const lines = createInterface({ input: child.stdout });
  const abort = () => child.kill("SIGKILL");
  const timer = setTimeout(abort, invoke ? 30000 : 10000);
  signal?.addEventListener("abort", abort, {once:true});
  try {
    return await new Promise<unknown>((resolve, reject) => {
      child.once("close", () => reject(badRequest("MCP server closed or timed out")));
      child.once("error", () => reject(badRequest("Unable to start MCP server")));
      child.stdin.on("error", reject);
      const send = (method: string, params: object, id?: number) => child.stdin.write(JSON.stringify({ jsonrpc:"2.0", id, method, params }) + "\n");
      let seq = 1;
      const names = new Set<string>();
      lines.on("line", line => {
        try {
          if (line.length > 500000 || signal?.aborted) throw badRequest("Invalid MCP response");
          const msg = JSON.parse(line);
          if (msg.id !== seq || msg.method) return;
          if (msg.error || !Object.hasOwn(msg,"result")) throw badRequest("MCP request failed");
          if (seq === 1) {
            send("notifications/initialized", {});
            invoke?.check();
            if (invoke) send("tools/call",{ name:invoke.tool, arguments:invoke.input },++seq);
            else send("tools/list",{},++seq);
          } else if (invoke) {
            invoke.check();
            resolve(msg.result);
          } else {
            if (!Array.isArray(msg.result?.tools)) throw badRequest("Invalid MCP tool list");
            for (const {name} of msg.result.tools) {
              if (typeof name !== "string" || !/^[\w.-]{1,128}$/.test(name) || names.size >= 500) throw badRequest("Invalid MCP tool");
              names.add(name);
            }
            if (!msg.result.nextCursor) resolve([...names]);
            else if (seq > 20) throw badRequest("Too many MCP pages");
            else send("tools/list", {cursor:msg.result.nextCursor}, ++seq);
          }
        } catch (error) { reject(error); abort(); }
      });
      send("initialize",{ protocolVersion:"2025-06-18", capabilities:{}, clientInfo:{name:"TianForge",version:"1"} },1);
    });
  } finally { clearTimeout(timer); signal?.removeEventListener("abort",abort); lines.close(); abort(); }
}

export async function probeMcp(id: string, name: string, def?: Definition, signal?: AbortSignal) {
  requireBot(id);
  if (!def && !mcpServers(id).some(s => s.name === name)) throw badRequest("Server unavailable");
  const config = validate(name, def ?? servers()[name]);
  const tools = await exchange(id, config, undefined, signal) as string[];
  return { tools, version: fingerprint([id, name, config, tools]) };
}

export async function addMcp(id: string, name: string, def: Definition, version: string, signal?: AbortSignal) {
  const config = validate(name, def);
  if (Object.hasOwn(servers(),name)) throw conflict("Server already exists");
  const probe = await probeMcp(id,name,config,signal);
  if (version !== probe.version || !probe.tools.length) throw conflict("Test the server again");
  const all = servers();
  if (Object.hasOwn(all,name)) throw conflict("Server already exists");
  const bot = requireBot(id);
  // Reusing a name must never reactivate grants for a disconnected process.
  updateBot(id,bot.revision,{mcp:bot.mcp?.filter(key=>!key.startsWith(name+"/")) ?? []});
  writePrivate(file(),JSON.stringify({...all,[name]:{...config,tools:probe.tools,bots:[id],managed:true}},null,2));
}
export function disconnectMcp(id: string, name: string, version: string) {
  const current = mcpServers(id).find(s=>s.name===name);
  if (!current?.managed || current.version !== version) throw conflict("Server changed or is managed outside this page");
  const all = servers(), bot = requireBot(id);
  if (fingerprint(all[name]) !== version) throw conflict("Server changed");
  delete all[name];
  updateBot(id,bot.revision,{mcp:(bot.mcp ?? []).filter(key=>!key.startsWith(name+"/"))});
  writePrivate(file(),JSON.stringify(all,null,2));
}

export function mcpApproval(id: string, key: string, sessionId = "") {
  const bot = requireBot(id);
  if (sessionId) incomingAccess(bot,sessionId);
  const server = mcpServers(id).find(s=>s.tools.some(t=>s.name+"/"+t===key));
  if (!server || !bot.mcp?.includes(key) || bot.disabledTools?.includes("bot_mcp") || bot.paused || bot.guest ||
      (sessionId && (sessionIndex().taken(sessionId) || sessionIndex().withBot({id:sessionId}).bot))) throw badRequest("Tool unavailable");
  return fingerprint([id, key, sessionId, bot.revision, server.version]);
}
export async function callMcp(id: string, key: string, input: object, signal?: AbortSignal, sessionId = "", approved = mcpApproval(id,key,sessionId)) {
  const [name,tool] = key.split("/");
  const check = () => {
    if (approved !== mcpApproval(id,key,sessionId)) throw conflict("MCP approval expired");
  };
  return exchange(id,servers()[name],{tool,input,check},signal);
}
