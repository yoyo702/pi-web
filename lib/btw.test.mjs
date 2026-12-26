import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

test("BTW sends only validated side turns without tools or a session", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-btw-"));
  const before = process.env.PI_CODING_AGENT_DIR;
  const calls = [];
  let finish;
  let cancelled = false;
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    calls.push(JSON.parse(text));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunk = { id: "reply", model: "test", object: "chat.completion.chunk", choices: [
      { index: 0, delta: { role: "assistant", content: "An isolated answer" }, finish_reason: "stop" },
    ] };
    if (calls.at(-1).messages.at(-1).content === "Stream") {
      res.on("close", () => { if (!res.writableEnded) cancelled = true; });
      const first = { ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "First " }, finish_reason: null }] };
      res.write("data: " + JSON.stringify(first) + "\n\n");
      finish = () => res.end("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n");
      return;
    }
    res.end("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n");
  });
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    delete globalThis.__piAllowedRootsCache;
    if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = before;
    await rm(dir, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  process.env.PI_CODING_AGENT_DIR = dir;
  globalThis.__piAllowedRootsCache = { roots: new Set([dir]), expiresAt: Date.now() + 60000 };
  await writeFile(join(dir, "settings.json"), JSON.stringify({ defaultProvider: "btw-test", defaultModel: "test" }));
  await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { "btw-test": {
    baseUrl: "http://127.0.0.1:" + server.address().port + "/v1", api: "openai-completions", apiKey: "test",
    models: [{ id: "test", name: "test" }, { id: "vision", name: "vision", input: ["text", "image"] }],
  } } }));
  const { POST } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("../app/api/btw/route.ts");
  const ask = (question, history, accept = "application/json", options = {}) => POST(new Request("http://localhost/api/btw", { method: "POST",
    headers: { "Content-Type": "application/json", accept },
    body: JSON.stringify({ cwd: dir, question, history, ...options, sessionId: "ignored", messages: ["private main draft"] }) }));
  assert.equal((await ask(" ")).status, 400);
  assert.equal((await ask("x".repeat(16001))).status, 400);
  const response = await ask("Side question");
  const answer = await response.json();
  assert.equal(response.status, 200, JSON.stringify(answer));
  assert.equal(answer.text, "An isolated answer");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].messages, [{ role: "user", content: "Side question" }]);
  assert.equal(calls[0].tools?.length ?? 0, 0);
  assert.equal((await ask("next", [{ role: "system", content: "ignored" }])).status, 400);
  assert.equal((await ask("next", [{ question: "a", answer: "b".repeat(48000) }])).status, 400);
  assert.equal((await ask("next", [{ question: "Side question", answer: answer.text }])).status, 200);
  assert.deepEqual(calls[1].messages, [
    { role: "user", content: "Side question" },
    { role: "assistant", content: "An isolated answer" },
    { role: "user", content: "next" },
  ]);
  const withOptions = options => ask("Inspect", [], "application/json", options);
  const images = [{ data: "AQID", mimeType: "image/png" }];
  assert.equal((await withOptions({ images })).status, 400);
  assert.equal((await withOptions({ images: [{ ...images[0], data: "?" }] })).status, 400);
  assert.equal((await withOptions({ model: { provider: "btw-test", id: "missing" } })).status, 400);
  assert.equal((await withOptions({ images, model: { provider: "btw-test", id: "vision" } })).status, 200);
  assert.equal(calls.at(-1).model, "vision");
  assert.equal(calls.at(-1).messages.at(-1).content[1].image_url.url, "data:image/png;base64,AQID");
  const stream = await ask("Stream", [], "application/x-ndjson");
  assert.match(stream.headers.get("content-type"), /ndjson/);
  const reader = stream.body.getReader();
  const decode = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value));
  assert.deepEqual(await decode(), { delta: "First " });
  finish();
  assert.deepEqual(await decode(), { delta: "An isolated answer" });
  assert.deepEqual(await decode(), { text: "First An isolated answer" });
  assert.equal((await reader.read()).done, true);
  const interrupted = (await ask("Stream", [], "application/x-ndjson")).body.getReader();
  await interrupted.read();
  await interrupted.cancel();
  for (let i = 0; !cancelled && i < 50; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(cancelled, true);
  assert.equal((await readdir(dir, { recursive: true })).some(name => name.endsWith(".jsonl")), false);
});

test("side context keeps only complete recent pairs within both limits", async () => {
  const { recentSideTurns, parseSideTurns } = await createJiti(import.meta.url).import("./btw-context.ts");
  const turns = Array.from({ length: 7 }, (_, i) => ({ question: String(i), answer: "reply" }));
  assert.deepEqual(recentSideTurns(turns), turns.slice(1));
  assert.equal(parseSideTurns(turns), null);
  const large = { question: "a", answer: "b".repeat(47999) };
  assert.deepEqual(recentSideTurns([...turns, large]), [large]);
  assert.deepEqual(parseSideTurns([large]), [large]);
});

test("BTW decodes split UTF-8, handles legacy nodes and rejects truncated answers", async () => {
  const { readSideAnswer } = await createJiti(import.meta.url).import("./btw-response.ts");
  const stream = text => new Response(new ReadableStream({
    start(controller) {
      for (const byte of new TextEncoder().encode(text)) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  }), { headers: { "Content-Type": "application/x-ndjson" } });
  const partial = [];
  const answer = await readSideAnswer(stream('{"delta":"你"}\n{"delta":"好"}\n{"text":"你好"}'), text => partial.push(text));
  assert.equal(answer, "你好");
  assert.deepEqual(partial, ["你", "你好"]);
  await assert.rejects(readSideAnswer(stream('{"delta":"partial"}\n'), () => {}), /interrupted/);
  await assert.rejects(readSideAnswer(stream('{"error":"No model"}\n'), () => {}), /No model/);
  assert.equal(await readSideAnswer(Response.json({ text: "Legacy" }), () => {}), "Legacy");
});
