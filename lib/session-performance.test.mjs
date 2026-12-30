import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const dir = mkdtempSync(join(tmpdir(), "pi-web-performance-"));
after(() => rmSync(dir, { force: true, recursive: true }));
process.env.PI_WEB_ALLOWED_ROOTS_FILE = join(dir, "allowed.json");
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });

test("combined history respects idle branches and follows active runs even with a pinned leaf", async t => {
  const { cacheSessionPath } = await jiti.import("./session-reader.ts");
  const { GET } = await jiti.import("../app/api/sessions/[id]/route.ts");
  const id = randomUUID();
  const file = join(dir, "session.jsonl");
  const timestamp = new Date().toISOString();
  const rows = [
    { type: "session", version: 3, id, timestamp, cwd: dir },
    ...["old", "tip"].map((id, i) => ({
      type: "message", id, parentId: i ? "old" : null, timestamp,
      message: { role: "user", content: id, timestamp: i + 1 },
    })),
  ];
  writeFileSync(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  cacheSessionPath(id, file);
  const sessions = globalThis.__piSessions ??= new Map();
  t.after(() => sessions.delete(id));
  let busy = false;
  const rpc = { contextMeterVersion: 2, isAlive: () => true, send: async () => ({ isStreaming: busy }) };
  sessions.set(id, rpc);
  async function read(include = true) {
    const req = new Request(`http://localhost/api/sessions/${id}?leafId=old&limit=12${include ? "&includeState=1" : ""}`);
    const res = await GET(req, { params: Promise.resolve({ id }) });
    assert.equal(res.status, 200);
    return res.json();
  }
  assert.equal((await read()).leafId, "old");
  busy = true;
  const active = await read();
  assert.equal(active.agentState.state.isStreaming, true);
  assert.equal(active.leafId, "tip");
  assert.equal((await read(false)).agentState, undefined);
  rpc.send = async () => { throw new Error("runtime closed"); };
  const fallback = await read();
  assert.equal(fallback.agentState, null);
  assert.equal(fallback.leafId, "old");
});

test("reading before the first Pi flush leaves the live session intact, missing idle files return JSON 404", async t => {
  const {cacheSessionPath,invalidateSessionPathCache}=await jiti.import("./session-reader.ts");
  const {GET}=await jiti.import("../app/api/sessions/[id]/route.ts");
  const id=randomUUID(), file=join(dir,id+".jsonl"), sessions=globalThis.__piSessions ??= new Map();
  t.after(()=>{sessions.delete(id);invalidateSessionPathCache(id);});
  cacheSessionPath(id,file);
  sessions.set(id,{sessionFile:file,isAlive:()=>true,contextMeterVersion:2,send:async()=>({isStreaming:true})});
  const read=()=>GET(new Request("http://localhost/api/sessions/"+id+"?includeState=1"),{params:Promise.resolve({id})});
  const pending=await read();
  assert.equal(pending.status,200);
  const data=await pending.json();
  assert.equal(data.agentState.state.isStreaming,true);
  assert.deepEqual(data.context.messages,[]);
  assert.equal(existsSync(file),false);
  const timestamp=new Date().toISOString();
  writeFileSync(file,[{type:"session",version:3,id,timestamp,cwd:dir},
    {type:"message",id:"first",parentId:null,timestamp,message:{role:"user",content:"First",timestamp:1}}].map(r=>JSON.stringify(r)).join("\n")+"\n");
  assert.equal((await (await read()).json()).leafId,"first");
  sessions.delete(id);
  rmSync(file);
  const gone=await read();
  assert.equal(gone.status,404);
  assert.equal((await gone.json()).error,"Session not found");
});

test("batch validation grants only existing directories and bounds request size", async () => {
  const { POST } = await jiti.import("../app/api/cwd/validate/route.ts");
  const validate = cwds => POST(new Request("http://localhost/api/cwd/validate", {
    method: "POST", body: JSON.stringify({ cwds }),
  }));
  const result = await validate([dir, dir, join(dir, "missing"), process.env.PI_WEB_ALLOWED_ROOTS_FILE]);
  assert.deepEqual(await result.json(), { granted: [dir] });
  assert.deepEqual(await (await validate([dir, "relative", "", null, 7])).json(), { granted: [dir] });
  assert.equal((await validate([])).status, 400);
  assert.equal((await validate(Array(31).fill(dir))).status, 400);
});

test("visible polling slows down when idle, preserves busy work and pauses when hidden", async t => {
  const { startVisiblePoll } = await jiti.import("./visible-poll.ts");
  let now = 0, tick, busy = false, stopped = false;
  t.mock.method(Date, "now", () => now);
  globalThis.window = Object.assign(new EventTarget(), {
    setInterval(fn) { tick = fn; return 1; },
    clearInterval() { stopped = true; },
  });
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  const calls = [];
  const stop = startVisiblePoll(() => calls.push(now), 20000, 60000, () => busy);
  const advance = () => { now += 20000; tick(); };
  for (let i = 0; i < 5; i++) advance();
  assert.deepEqual(calls, [20000, 40000, 100000]);
  busy = true;
  advance();
  document.visibilityState = "hidden";
  advance();
  busy = false;
  document.visibilityState = "visible";
  window.dispatchEvent(new Event("pointerdown"));
  advance();
  assert.deepEqual(calls, [20000, 40000, 100000, 120000, 160000]);
  stop();
  assert.ok(stopped);
});
