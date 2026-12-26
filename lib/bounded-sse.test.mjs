import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createBoundedSseWriter, SSE_QUEUE_BYTES, SSE_PENDING_BYTES } = await jiti.import("./bounded-sse.ts");
const decoder = new TextDecoder();

function fixture(refreshEvent) {
  let writer, controller, overflows = 0;
  const stream = new ReadableStream({
    start(next) { controller = next; writer = createBoundedSseWriter(next, () => { overflows++; }, refreshEvent); },
    pull() { writer.flush(); },
    cancel() { writer.close(); },
  }, { highWaterMark: SSE_QUEUE_BYTES, size: (chunk) => chunk.byteLength });
  return { stream, writer, controller, overflows: () => overflows };
}

test("a paused browser retains bounded latest progress and receives the newest update when it resumes", async () => {
  const { stream, writer, controller, overflows } = fixture();
  const reader = stream.getReader();
  // Holding a reader without reading emulates a backgrounded/slow device.
  for (let i = 0; i < 4000; i++) writer.send({ type: "tool_execution_update", sequence: i, output: "x".repeat(32768) }, "tool:1");
  assert.ok(controller.desiredSize >= 0);
  assert.ok(writer.pendingBytes <= SSE_PENDING_BYTES);
  assert.equal(overflows(), 0);
  let latest = -1;
  while (latest < 3999) {
    const { value } = await reader.read();
    latest = JSON.parse(decoder.decode(value).slice(6)).sequence;
  }
  assert.equal(latest, 3999);
  await reader.cancel();
  assert.equal(writer.pendingBytes, 0);
});

test("many parallel progress keys cannot grow the pending map indefinitely", async () => {
  const { stream, writer } = fixture();
  for (let i = 0; i < 2000; i++) writer.send({ type: "progress", output: "x".repeat(20000) }, `tool:${i}`);
  assert.ok(writer.pendingBytes <= SSE_PENDING_BYTES);
  assert.ok(writer.pendingCount <= 32);
  await stream.cancel();
});

test("critical-event overflow closes and releases the stream instead of retaining an unlimited queue", async () => {
  const { stream, writer, overflows } = fixture();
  for (let i = 0; i < 1000; i++) writer.send({ type: "message_end", content: "x".repeat(32768) });
  assert.equal(overflows(), 1);
  assert.equal(writer.pendingBytes, 0);
  await assert.rejects(stream.getReader().read(), /stopped reading/);
  writer.send({ type: "agent_end" }); // A closed browser must not throw into the model run.
  assert.equal(overflows(), 1);
});

test("oversized events become a small refresh hint and do not expose their large payload", async () => {
  const { stream, writer } = fixture();
  writer.send({ type: "message_end", payload: "x".repeat(SSE_QUEUE_BYTES * 2) });
  const reader = stream.getReader();
  assert.deepEqual(JSON.parse(decoder.decode((await reader.read()).value).slice(6)), { type: "session_refresh" });
  await reader.cancel();
});

test("oversized global snapshots and evicted pending kinds request workspace reconciliation", async () => {
  const { stream, writer } = fixture({ type: "workspace_refresh" });
  writer.send({ type: "projects", payload: "x".repeat(SSE_QUEUE_BYTES * 2) }, "projects");
  const reader = stream.getReader();
  assert.deepEqual(JSON.parse(decoder.decode((await reader.read()).value).slice(6)), { type: "workspace_refresh" });
  writer.send({ type: "fill", payload: "x".repeat(SSE_QUEUE_BYTES - 80) });
  writer.send({ type: "terminals", payload: "x".repeat(150_000) }, "terminals");
  writer.send({ type: "projects", payload: "x".repeat(150_000) }, "projects");
  assert.equal(writer.pendingCount, 1);
  await reader.read(); // Drain fill; pull then delivers refresh before the retained snapshot.
  assert.deepEqual(JSON.parse(decoder.decode((await reader.read()).value).slice(6)), { type: "workspace_refresh" });
  await reader.cancel();
});

test("global status snapshots survive unrelated completion events while backpressured", async () => {
  const { stream, writer, controller } = fixture();
  writer.send({ type: "fill", payload: "x".repeat(SSE_QUEUE_BYTES - 80) });
  writer.send({ type: "terminals", sequence: 2, payload: "x".repeat(1000) }, "terminals");
  writer.send({ type: "message_end" });
  assert.equal(writer.pendingCount, 1);
  assert.ok(controller.desiredSize >= 0);
  const reader = stream.getReader();
  let found = false;
  for (let i = 0; i < 3; i++) {
    const event = JSON.parse(decoder.decode((await reader.read()).value).slice(6));
    if (event.type === "terminals") found = true;
  }
  assert.equal(found, true);
  await reader.cancel();
});

test("hundreds of MB of progress traffic fit in a process with a 64 MB heap", () => {
  const script = `
    import {createJiti} from 'jiti';
    const {createBoundedSseWriter,SSE_QUEUE_BYTES,SSE_PENDING_BYTES}=await createJiti(import.meta.url).import('./lib/bounded-sse.ts');
    let writer, controller;
    const stream=new ReadableStream({start(c){controller=c;writer=createBoundedSseWriter(c,()=>{});}}, {highWaterMark:SSE_QUEUE_BYTES,size:c=>c.byteLength});
    const payload='x'.repeat(32768);
    for(let i=0;i<10000;i++)writer.send({type:'tool_execution_update',sequence:i,payload},'tool:1');
    if(writer.pendingBytes>SSE_PENDING_BYTES||controller.desiredSize<0)throw Error('Unbounded queue');
    await stream.cancel();
    process.stdout.write('bounded');
  `;
  const output = execFileSync(process.execPath, ["--max-old-space-size=64", "--input-type=module", "-e", script], { cwd: process.cwd(), encoding: "utf8", timeout: 20000 });
  assert.equal(output, "bounded");
});

test("browser-visible heartbeats are named events, leaving ordinary message handlers untouched", async () => {
  const { stream, writer } = fixture();
  const reader = stream.getReader();
  writer.heartbeat(true);
  writer.heartbeat();
  assert.equal(decoder.decode((await reader.read()).value), "event: heartbeat\ndata: {}\n\n");
  assert.equal(decoder.decode((await reader.read()).value), ":\n\n");
  await reader.cancel();
});
