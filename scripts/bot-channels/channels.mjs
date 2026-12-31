import { timingSafeEqual, createHash } from "node:crypto";
import crypto from "@wecom/crypto";
import { XMLParser } from "fast-xml-parser";

function verify(left, right) {
  if (
    typeof left !== "string" ||
    !left ||
    typeof right !== "string" ||
    Buffer.byteLength(left) !== Buffer.byteLength(right) ||
    !timingSafeEqual(Buffer.from(left), Buffer.from(right))
  )
    throw Error("Invalid channel identity");
}
const xml = (text) => {
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw Error("Invalid XML");
  return new XMLParser({ parseTagValue: false, processEntities: false }).parse(text).xml;
};
export function parseEvent(env, url, headers, raw) {
  const channel = url.pathname.slice(1);
  let account, user, thread, key, text, media, destination;
  if (channel === "telegram") {
    verify(env.TG_SECRET, headers["x-telegram-bot-api-secret-token"]);
    const event = JSON.parse(raw),
      m = event.message;
    if (!m?.from || m.from.is_bot || m.sender_chat) return {};
    account = env.TG_TOKEN.split(":")[0];
    user = m.from.id;
    key = event.update_id;
    thread = String(m.chat.id) + ":" + String(m.message_thread_id ?? 0);
    destination = { chat_id: m.chat.id, message_thread_id: m.message_thread_id };
    text = m.text ?? m.caption;
    if (m.document) media = { name: m.document.file_name, id: m.document.file_id };
  } else if (channel === "feishu") {
    const data = JSON.parse(raw);
    verify(env.FS_VERIFY, data.header?.token ?? data.token);
    if (data.type === "url_verification") return { challenge: JSON.stringify({ challenge: data.challenge }) };
    verify(env.FS_APP, data.header?.app_id);
    if (data.header.event_type !== "im.message.receive_v1" || data.event.sender.sender_type !== "user") return {};
    const m = data.event.message,
      content = JSON.parse(m.content);
    account = env.FS_APP;
    user = data.event.sender.sender_id.open_id;
    thread = m.chat_id + ":" + (m.thread_id || m.root_id || "main");
    key = m.message_id;
    destination = { message: m.message_id };
    if (m.message_type === "text") text = content.text;
    if (m.message_type === "file") media = { name: content.file_name, id: content.file_key };
  } else if (channel === "wecom") {
    const p = url.searchParams,
      stamp = p.get("timestamp"),
      nonce = p.get("nonce");
    const cipher = p.get("echostr") || xml(raw)?.Encrypt;
    if (
      !env.WX_TOKEN ||
      !stamp ||
      !nonce ||
      !cipher ||
      Math.abs(Date.now() / 1000 - Number(stamp)) > 300 ||
      !/^\d+$/.test(stamp)
    )
      throw Error("Bad request");
    verify(crypto.getSignature(env.WX_TOKEN, stamp, nonce, cipher), p.get("msg_signature"));
    const { id, message } = crypto.decrypt(env.WX_AES, cipher);
    verify(env.WX_CORP, id);
    if (p.has("echostr")) return { challenge: message };
    const m = xml(message);
    verify(env.WX_AGENT, m.AgentID);
    account = id + ":" + m.AgentID;
    user = m.FromUserName;
    thread = user;
    key = m.MsgId;
    if (m.MsgType === "text") text = m.Content;
    if (m.MsgType === "file") media = { name: m.FileName, id: m.MediaId };
    if (!/^[\w@.-]+$/.test(user) || user === "@all") throw Error("Invalid recipient");
    destination = { touser: user, agentid: Number(env.WX_AGENT) };
  } else throw Error("Unknown channel");
  if (!text && !media) return {};
  if (typeof text !== "string" && text != null) throw Error("Invalid text");
  if (!account || !thread || !user || key == null || !env.ALLOW_SENDERS?.split(",").includes(channel + ":" + user))
    throw Error("Not permitted");
  if (media && (!media.id || !/^[^/\\]{1,128}\.(txt|md|json|log)$/i.test(media.name))) return {};
  const source = { channel, account, user: String(user), thread };
  return {
    source,
    destination,
    text: text ?? "",
    media,
    id: createHash("sha256")
      .update(JSON.stringify([source, key]))
      .digest("hex"),
  };
}

const fs = "https://open.feishu.cn/open-apis/",
  wx = "https://qyapi.weixin.qq.com/cgi-bin/";
const enc = encodeURIComponent;
async function get(url, init = {}) {
  const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw Error("Channel unavailable");
  return response;
}
export async function json(url, body, headers = {}) {
  const response = await get(
    url,
    body
      ? { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...headers } }
      : { headers },
  );
  const data = await response.json();
  if (data.ok === false || data.code || data.errcode || data.invaliduser) throw Error("Channel refused request");
  return data;
}
export async function channelIO(env, event, reply) {
  const {
    source: { channel, user, account },
    media,
    destination,
  } = event;
  if (!env.ALLOW_SENDERS?.split(",").includes(channel + ":" + user)) throw Error("Revoked sender");
  const current = { telegram: env.TG_TOKEN?.split(":")[0], feishu: env.FS_APP, wecom: env.WX_CORP + ":" + env.WX_AGENT };
  verify(current[channel], account);
  let url,
    headers = {};
  if (channel === "telegram") {
    const base = "https://api.telegram.org/bot" + env.TG_TOKEN + "/";
    if (reply) return json(base + "sendMessage", { ...destination, text: reply });
    const file = (await json(base + "getFile", { file_id: media.id })).result;
    if (!file.file_path || file.file_path.includes("..") || file.file_size > 8192) throw Error("Bad attachment");
    url = "https://api.telegram.org/file/bot" + env.TG_TOKEN + "/" + file.file_path;
  } else if (channel === "feishu") {
    const auth = await json(fs + "auth/v3/tenant_access_token/internal", { app_id: env.FS_APP, app_secret: env.FS_SECRET });
    headers = { Authorization: "Bearer " + auth.tenant_access_token };
    const base = fs + "im/v1/messages/" + enc(destination.message);
    if (reply)
      return json(
        base + "/reply",
        { msg_type: "text", content: JSON.stringify({ text: reply }), uuid: event.id.slice(0, 32) },
        headers,
      );
    url = base + "/resources/" + enc(media.id) + "?type=file";
  } else if (channel === "wecom") {
    const token = (await json(wx + "gettoken?corpid=" + enc(env.WX_CORP) + "&corpsecret=" + enc(env.WX_SECRET)))
      .access_token;
    if (reply)
      return json(wx + "message/send?access_token=" + enc(token), {
        ...destination,
        msgtype: "text",
        text: { content: reply },
        enable_duplicate_check: 1,
      });
    url = wx + "media/get?access_token=" + enc(token) + "&media_id=" + enc(media.id);
  } else throw Error("Invalid channel");
  const response = await get(url, { headers });
  if (
    channel === "wecom" &&
    response.headers.get("content-type")?.includes("json") &&
    !response.headers.has("content-disposition")
  )
    throw Error("No attachment");
  const parts = [];
  let size = 0;
  for await (const chunk of response.body) {
    if ((size += chunk.length) > 8192) throw Error("Attachment too large");
    parts.push(chunk);
  }
  return { name: media.name, text: new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts)) };
}

// Persist the ambiguous state before crossing the network. A restart must not send twice.
export async function deliverApproved(env, event, hook, save) {
  if (event.uncertain) return false;
  const { status, reply } = await hook(event, {});
  if (status === "declined" || status === "failed") return true;
  if (status !== "replied" || !reply) return false;
  event.uncertain = true;
  save();
  await channelIO(env, event, reply);
  return true;
}
