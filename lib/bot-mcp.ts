import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { remoteDefinition, remoteExchange, type RemoteMcp } from "./bot-mcp-http";
import { isScheduledChat, setTrustedTool, isDelegatedChat, botsRoot, botWorkspace, incomingAccess, requireBot, sessionIndex, updateBot, writePrivate } from "./bot-store";
import { badRequest, conflict } from "./http-error";

export type ToolSpec = { name:string; description?:string; inputSchema?: Record<string,unknown> };
type Definition = {command:string; args?:string[]} | RemoteMcp;
type Server = Definition & { specs?:ToolSpec[]; tools: string[]; bots?: string[]; managed?: boolean };
const file = () => join(botsRoot(), "mcp.json");
function servers(): Record<string, Server> {
  const all = existsSync(file()) ? JSON.parse(readFileSync(file(), "utf8")) : {};
  if (!all || typeof all !== "object" || Array.isArray(all)) throw badRequest("Invalid MCP configuration");
  return all;
}
const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const validName = (name: string) => typeof name==="string" && /^[a-zA-Z0-9][\w.-]{0,63}$/.test(name) && !Object.hasOwn(Object.prototype,name);
function validate(name: string, def: Definition) {
  if (def && typeof def==="object" && "url" in def) {
    if (!validName(name) || "command" in def || "args" in def) throw badRequest("Invalid MCP server");
    return remoteDefinition(def);
  }
  if (!validName(name) ||
      typeof def?.command !== "string" || !def.command.trim() || def.command.length > 1024 || /[\0\r\n]/.test(def.command) ||
      !Array.isArray(def.args ?? []) || (def.args?.length ?? 0) > 64 ||
      def.args?.some(s => typeof s !== "string" || s.length > 4096 || s.includes("\0"))) throw badRequest("Invalid MCP command");
  return { command: def.command, args: def.args ?? [] };
}
export function mcpServers(id: string) {
  return Object.entries(servers()).filter(([, s]) => !s.bots || s.bots.includes(id)).map(([name, s]) =>
    ({ name, ...("url" in s && {remote:true}), tools: s.tools, specs:s.specs, managed: s.managed === true && s.bots?.length === 1, version: fingerprint(s) }));
}
export const availableMcp = (id: string) => mcpServers(id).flatMap(s => s.tools.map(tool => s.name + "/" + tool));

// Never use a shell or inherit credentials. A probe and a call both close their process.
async function exchange(id: string, server: Definition & {specs?:ToolSpec[]}, invoke?: { tool: string; input: object; check(): void }, signal?: AbortSignal) {
  if (signal?.aborted) throw badRequest("MCP call cancelled");
  invoke?.check();
  if ("url" in server) return remoteExchange(server,invoke,signal);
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
      const specs: ToolSpec[] = [];
      let calling = false;
      let size = 0;
      const call = () => {
        if (!invoke) return;
        invoke.check();
        calling = true;
        send("tools/call",{name:invoke.tool,arguments:invoke.input},++seq);
      };
      lines.on("line", line => {
        try {
          if (line.length > 500000 || signal?.aborted) throw badRequest("Invalid MCP response");
          const msg = JSON.parse(line);
          if (msg.id !== seq || msg.method) return;
          if (msg.error || !Object.hasOwn(msg,"result")) throw badRequest("MCP request failed");
          if (seq === 1) {
            send("notifications/initialized", {});
            invoke?.check();
            if (invoke && !server.specs) call();
            else send("tools/list",{},++seq);
          } else if (invoke && calling) {
            invoke.check();
            resolve(msg.result);
          } else {
            if (!Array.isArray(msg.result?.tools)) throw badRequest("Invalid MCP tool list");
            for (const {name,description,inputSchema} of msg.result.tools) {
              if (typeof name !== "string" || !/^[\w.-]{1,128}$/.test(name) || names.size >= 500) throw badRequest("Invalid MCP tool");
              if (names.has(name) || (description !== undefined && typeof description !== "string") ||
                  (inputSchema !== undefined && (!inputSchema || typeof inputSchema !== "object" || Array.isArray(inputSchema))))
                throw badRequest("Invalid MCP tool definition");
              names.add(name);
              const spec = {name,description,inputSchema};
              size += JSON.stringify(spec).length;
              if (size > 500000) throw badRequest("MCP tool definitions too large");
              specs.push(spec);
            }
            if (!msg.result.nextCursor) {
              if (!invoke) resolve(specs);
              else {
                const expected = server.specs?.find(t => t.name === invoke.tool);
                const actual = specs.find(t => t.name === invoke.tool);
                if (!expected || !actual || fingerprint(actual) !== fingerprint(expected))
                  throw conflict("MCP tool definition changed. Review and reconnect the server.");
                call();
              }
            }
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
  const specs = await exchange(id, config, undefined, signal) as ToolSpec[];
  return { tools:specs.map(s=>s.name), specs, version: fingerprint([id, name, config, specs]) };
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
  writePrivate(file(),JSON.stringify({...all,[name]:{...config,tools:probe.tools,specs:probe.specs,bots:[id],managed:true}},null,2));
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

export function changeMcpTrust(id:string, key:string, version:string, revision:number, trust:boolean) {
  const bot = requireBot(id);
  if (bot.revision!==revision || typeof key!=="string") throw conflict("Refresh this Bot");
  if (trust) {
    mcpApproval(id,key);
    const server=mcpServers(id).find(s=>s.name===key.split("/")[0]);
    if (!server || server.version!==version || !server.specs?.some(t=>server.name+"/"+t.name===key))
      throw conflict("Review the tool definition first");
  }
  setTrustedTool(bot,key,version,trust);
}

export function trustedMcpCall(id:string, key:string, session:string) {
  const bot = requireBot(id);
  if (!session || isDelegatedChat(id,session) || isScheduledChat(bot,session)) return false;
  const server = mcpServers(id).find(s=>s.name===key.split("/")[0]);
  return !!server?.specs && bot.trustedMcp?.some(g=>g.key===key && g.version===server.version);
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
