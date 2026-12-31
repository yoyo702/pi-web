import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import crypto from "@wecom/crypto";
import { parseEvent, channelIO, deliverApproved } from "./channels.mjs";

const env = {
  TG_TOKEN: "15:test",
  TG_SECRET: "token",
  FS_VERIFY: "verify",
  FS_APP: "app",
  FS_SECRET: "secret",
  WX_AGENT: "24",
  WX_TOKEN: "sample",
  WX_SECRET: "secret",
  WX_CORP: "corp",
  WX_AES: randomBytes(32).toString("base64").slice(0, 43),
  ALLOW_SENDERS: "telegram:2,feishu:person,wecom:person",
};
const local = (path) => new URL("https://example.com/" + path);
const telegram = (props = {}, secret = env.TG_SECRET) =>
  parseEvent(
    env,
    local("telegram"),
    { "x-telegram-bot-api-secret-token": secret },
    JSON.stringify({
      update_id: 123,
      message: { from: { id: 2 }, chat: { id: -12 }, message_thread_id: 6, text: "hello", ...props },
    }),
  );
const feishu = (app_id = env.FS_APP) =>
  parseEvent(
    env,
    local("feishu"),
    {},
    JSON.stringify({
      header: { token: env.FS_VERIFY, app_id, event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_id: { open_id: "person" }, sender_type: "user" },
        message: { chat_id: "room", message_id: "123", message_type: "text", content: '{"text":"hello"}' },
      },
    }),
  );
function wecom(agent = env.WX_AGENT, challenge = false, signature) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const msg = challenge
    ? "proof"
    : `<xml><AgentID>${agent}</AgentID><FromUserName><![CDATA[person]]></FromUserName><MsgId>123</MsgId><MsgType>text</MsgType><Content><![CDATA[hello]]></Content></xml>`;
  const cipher = crypto.encrypt(env.WX_AES, msg, env.WX_CORP),
    url = local("wecom");
  url.search = new URLSearchParams({
    timestamp,
    nonce: "n",
    msg_signature: signature ?? crypto.getSignature(env.WX_TOKEN, timestamp, "n", cipher),
    ...(challenge ? { echostr: cipher } : {}),
  });
  return parseEvent(env, url, {}, challenge ? "" : `<xml><Encrypt><![CDATA[${cipher}]]></Encrypt></xml>`);
}

test("channel identities, callback challenges, retries and thread boundaries", () => {
  assert.equal(telegram().id, telegram().id);
  assert.notEqual(telegram().id, telegram({ message_thread_id: 7 }).id);
  assert.throws(() => telegram({}, "wrong"));
  assert.throws(() => telegram({ from: { id: 3 } }));
  assert.deepEqual(telegram({ from: { id: 2, is_bot: true } }), {});
  assert.throws(() => feishu("other"));
  assert.deepEqual(
    parseEvent(
      env,
      local("feishu"),
      {},
      JSON.stringify({ type: "url_verification", token: env.FS_VERIFY, challenge: "id" }),
    ),
    { challenge: '{"challenge":"id"}' },
  );
  assert.equal(wecom("24", true).challenge, "proof");
  assert.throws(() => wecom("11"));
  assert.throws(() => wecom("24", false, "bad"));
  const events = [telegram(), feishu(), wecom()];
  assert.deepEqual(
    events.map((e) => e.text),
    ["hello", "hello", "hello"],
  );
  assert.equal(new Set(events.map((e) => e.id)).size, 3);
});
test("only released replies go back to the original thread, message or sender", async (t) => {
  const sends = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    if (url.includes("tenant_access")) return Response.json({ tenant_access_token: "a" });
    if (url.includes("gettoken")) return Response.json({ access_token: "a" });
    sends.push([url, JSON.parse(opts.body)]);
    return Response.json({ ok: true });
  });
  for (const event of [telegram(), feishu(), wecom()]) {
    let saves = 0;
    const run = (status) =>
      deliverApproved(
        env,
        event,
        () => ({ status, reply: "approved" }),
        () => {
          saves++;
        },
      );
    assert.equal(await run("pending"), false);
    assert.equal(await run("started"), false);
    assert.equal(await run("replied"), true);
    assert.equal(await run("replied"), false);
    assert.equal(saves, 1);
  }
  assert.equal(sends.length, 3);
  assert.deepEqual(sends[0][1], { chat_id: -12, message_thread_id: 6, text: "approved" });
  assert.match(sends[1][0], /messages\/123\/reply$/);
  assert.equal(sends[2][1].touser, "person");
  await assert.rejects(() => channelIO({ ...env, TG_TOKEN: "16:new" }, telegram(), "hidden"));
  await assert.rejects(() => channelIO({ ...env, ALLOW_SENDERS: "" }, feishu(), "hidden"));
  assert.equal(sends.length, 3);
});
test("ambiguous delivery is not sent twice", async (t) => {
  const event = telegram();
  const mock = t.mock.method(globalThis, "fetch", async () => {
    throw Error("offline");
  });
  let saved;
  const send = (e) =>
    deliverApproved(
      env,
      e,
      () => ({ status: "replied", reply: "approved" }),
      () => {
        saved = structuredClone(event);
      },
    );
  await assert.rejects(() => send(event));
  assert.equal(await send(saved), false);
  assert.equal(mock.mock.callCount(), 1);
});
test("attachment limits apply even without a content length", async (t) => {
  const document = { file_name: "sample.txt", file_id: "21" };
  assert.deepEqual(telegram({ document: { ...document, file_name: "../file.txt" } }), {});
  const event = telegram({ document });
  let content = "text";
  t.mock.method(globalThis, "fetch", async (url) =>
    url.includes("getFile") ? Response.json({ result: { file_path: "docs/f.txt" } }) : new Response(content),
  );
  assert.deepEqual(await channelIO(env, event), { name: "sample.txt", text: "text" });
  content = "a".repeat(8193);
  await assert.rejects(() => channelIO(env, event), /large/);
});
