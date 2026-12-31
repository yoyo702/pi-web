// Server only. A session and its OAuth tokens last for one probe or invocation.
import { badRequest, conflict } from "./http-error";
import type { ToolSpec } from "./bot-mcp";

export type RemoteMcp = {
  url: string;
  oauth?: { expectedIssuer: string; clientId: string; clientSecret: string; scope?: string };
};

function endpoint(value: string) {
  const url = typeof value === "string" && value.length <= 2048 ? URL.parse(value) : null;
  if (!url || url.username || url.password || url.hash || url.search ||
      !(url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1","[::1]","localhost"].includes(url.hostname))))
    throw badRequest("Use an HTTPS MCP URL without credentials or query parameters");
  return url;
}

export function remoteDefinition({url,oauth}: RemoteMcp): RemoteMcp {
  const target = endpoint(url);
  if (oauth === undefined) return {url:target.href};
  if (!oauth || [oauth.clientId,oauth.clientSecret].some(v => typeof v !== "string" || !v.trim() || v.length>4096) ||
      (oauth.scope !== undefined && (typeof oauth.scope !== "string" || oauth.scope.length>1024)))
    throw badRequest("Invalid OAuth settings");
  const issuer = endpoint(oauth.expectedIssuer);
  return {url:target.href, oauth:{expectedIssuer:issuer.href.replace(/\/$/,""),clientId:oauth.clientId,
    clientSecret:oauth.clientSecret,scope:oauth.scope || undefined}};
}

export async function remoteExchange(server: RemoteMcp & {specs?:ToolSpec[]},
  invoke?: {tool:string; input:object; check():void}, signal?:AbortSignal) {
  const {url,oauth} = remoteDefinition(server);
  const [{Client},{StreamableHTTPClientTransport},{ClientCredentialsProvider}] = await Promise.all([
    import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/client/streamableHttp.js"),
    import("@modelcontextprotocol/sdk/client/auth-extensions.js"),
  ]);
  const target = new URL(url);
  const issuer = oauth && new URL(oauth.expectedIssuer);
  const timeout = AbortSignal.timeout(invoke ? 30_000 : 10_000);
  const deadline = signal ? AbortSignal.any([timeout,signal]) : timeout;
  let bytes = 0;
  const client = new Client({name:"TianForge",version:"1"});
  const transport = new StreamableHTTPClientTransport(target,{
    authProvider:oauth ? new ClientCredentialsProvider({...oauth}) : undefined,
    fetch:async (address, init) => {
      // Do not follow server-provided metadata to an unrelated host, forward
      // credentials on redirects, or let a pending request outlive its grant.
      const dest = new URL(address);
      if (dest.username || dest.password || (dest.origin!==target.origin && dest.origin!==issuer?.origin))
        throw badRequest("MCP origin not approved");
      if (init?.method==="POST" && dest.href!==target.href && dest.origin!==issuer?.origin)
        throw badRequest("OAuth origin not approved");
      const header = new Headers(init?.headers).get("authorization");
      if (header && (/^Basic /i.test(header) ? dest.origin!==issuer?.origin : dest.href!==target.href))
        throw badRequest("Unexpected authorization target");
      invoke?.check();
      const response = await fetch(dest,{...init,redirect:"error",cache:"no-store",credentials:"omit",
        signal:init?.signal ? AbortSignal.any([deadline,init.signal]) : deadline});
      if (!response.body) return response;
      const bounded = response.body.pipeThrough(new TransformStream<Uint8Array,Uint8Array>({
        transform(chunk,controller) {
          bytes += chunk.byteLength;
          if (bytes>1_500_000) throw badRequest("MCP response too large");
          controller.enqueue(chunk);
        },
      }));
      return new Response(bounded,{status:response.status,headers:response.headers});
    },
  });
  const options = {signal:deadline,timeout:invoke ? 30_000 : 10_000};
  try {
    await client.connect(transport,options);
    const specs:ToolSpec[] = [], names = new Set<string>();
    let cursor:string|undefined;
    for (let page=0;page<20;page++) {
      const result=await client.listTools({cursor},options);
      for (const {name,description,inputSchema} of result.tools) {
        if (names.size>=500 || !/^[\w.-]{1,128}$/.test(name) || names.has(name)) throw badRequest("Invalid tool list");
        names.add(name);
        specs.push({name,description,inputSchema});
      }
      cursor=result.nextCursor;
      if (!cursor) break;
    }
    if (cursor || JSON.stringify(specs).length>500000) throw badRequest("Too many MCP tools");
    if (!invoke) return specs;
    const current = specs.find(s=>s.name===invoke.tool);
    if (!current || JSON.stringify(current)!==JSON.stringify(server.specs?.find(s=>s.name===invoke.tool)))
      throw conflict("MCP tool definition changed. Review and reconnect the server.");
    invoke.check();
    const result = await client.callTool({name:invoke.tool, arguments:invoke.input as Record<string,unknown>},undefined,options);
    invoke.check();
    return result;
  } catch (error) {
    // Provider responses and URLs can contain sensitive data.
    if (error instanceof Error && "status" in error && error.status===409) throw error;
    throw badRequest("MCP connection, authorization or call failed");
  } finally {
    if (transport.sessionId && !deadline.aborted) await transport.terminateSession().catch(()=>{});
    await client.close().catch(()=>{});
  }
}
