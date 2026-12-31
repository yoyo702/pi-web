// Loopback service. Only expose individual provider paths through an HTTPS proxy.
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { parseEvent, json, channelIO, deliverApproved } from "./channels.mjs";

const env = process.env,
  bot = env.BOT_ID,
  endpoint = new URL(env.BOT_HOOK);
if (
  !bot ||
  !env.ALLOW_SENDERS ||
  !env.BOT_KEY ||
  (endpoint.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(endpoint.hostname))
)
  throw Error("Configure BOT_ID, BOT_HOOK, BOT_KEY and ALLOW_SENDERS");
const scope = createHash("sha256")
  .update(JSON.stringify([bot, endpoint.href, env.BOT_KEY]))
  .digest("hex");
const dir = join(homedir(), ".pi-web", "bridge", scope);
mkdirSync(dir, { mode: 0o700, recursive: true });
const path = join(dir, "pending.json");
const pending = new Map(existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : []);
const save = () => {
  writeFileSync(path + ".tmp", JSON.stringify([...pending]), { mode: 0o600 });
  renameSync(path + ".tmp", path);
};
const hook = (event, fields) =>
  json(endpoint, { bot, id: event.id, source: event.source, ...fields }, { Authorization: "Bearer " + env.BOT_KEY });
createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (req.method !== "POST" && !(req.method === "GET" && url.pathname === "/wecom" && url.searchParams.has("echostr")))
      throw Error();
    const parts = [];
    let bytes = 0;
    for await (const part of req) {
      if ((bytes += part.length) > 131072) throw Error();
      parts.push(part);
    }
    const event = parseEvent(env, url, req.headers, Buffer.concat(parts).toString());
    if (event.id && !pending.has(event.id)) {
      if (pending.size >= 200) throw Error("Inbox full");
      const attachment = event.media ? await channelIO(env, event) : undefined;
      const { status } = await hook(event, { text: event.text, attachment });
      if (!pending.has(event.id) && ["started", "pending"].includes(status)) {
        pending.set(event.id, { source: event.source, id: event.id, destination: event.destination });
        save();
      }
    }
    res.setHeader("Content-Type", url.pathname === "/feishu" ? "application/json" : "text/plain");
    res.end(event.challenge ?? (url.pathname === "/feishu" ? "{}" : "success"));
  } catch {
    res.writeHead(400);
    res.end("Rejected");
  }
}).listen(Number(env.PORT || 30148), "127.0.0.1");
async function poll() {
  for (const [id, event] of pending) {
    if (event.uncertain || !env.ALLOW_SENDERS.split(",").includes(event.source.channel + ":" + event.source.user)) continue;
    try {
      if (!(await deliverApproved(env, event, hook, save))) continue;
      pending.delete(id);
      save();
    } catch {
      console.warn(
        "Channel request incomplete",
        id.slice(0, 10),
        event.uncertain ? "check delivery manually" : "retry later",
      );
    }
  }
  setTimeout(poll, 5000);
}
void poll();
