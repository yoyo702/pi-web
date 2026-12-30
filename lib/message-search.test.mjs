import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { messageSnippet, searchMessages } = await jiti.import("./message-search.ts");
const { messageQueryReady } = await jiti.import("./message-search-summary.ts");

const T0 = Date.parse("2026-09-28T10:00:00.000Z");
const at = (minutes) => new Date(T0 + minutes * 60_000).toISOString();

function write(file, records, mtime) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  if (mtime) fs.utimesSync(file, mtime / 1000, mtime / 1000);
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-message-search-"));
  const roots = { pi: path.join(root, "pi"), claude: path.join(root, "claude"), codex: path.join(root, "codex") };
  write(path.join(roots.pi, "sessions", "--work-web--", "a.jsonl"), [
    { type: "session", id: "pi-1", timestamp: at(0), cwd: "/work/web" },
    { type: "message", id: "m1", timestamp: at(1), message: { role: "user", content: [{ type: "text", text: "Fix the build\nplease" }] } },
    { type: "message", id: "m2", timestamp: at(2), message: { role: "assistant", content: [{ type: "text", text: "The Parser fails on \"quoted\" input." }] } },
    // Tool output doesn't count.
    { type: "message", id: "m3", timestamp: at(3), message: { role: "toolResult", content: [{ type: "text", text: "parser tool output" }] } },
    { type: "session_info", timestamp: at(4), name: "Build fix" },
  ], T0 + 4 * 60_000);
  write(path.join(roots.claude, "projects", "-work-api", "c1.jsonl"), [
    { type: "user", cwd: "/work/api", timestamp: at(0), isMeta: true, message: { role: "user", content: "parser meta" } },
    { type: "user", cwd: "/work/api", timestamp: at(1), message: { role: "user", content: "<command-name>/parser</command-name>" } },
    { type: "user", cwd: "/work/api", timestamp: at(2), message: { role: "user", content: "重构解析器 parser" } },
    { type: "user", cwd: "/work/api", timestamp: at(2), message: { role: "user", content: "<div> breaks the layout" } },
    { type: "assistant", cwd: "/work/api", timestamp: at(3), message: { role: "assistant", content: [{ type: "tool_use", name: "Read", input: { path: "parser.ts" } }] } },
    { type: "user", cwd: "/work/api", timestamp: at(4), message: { role: "user", content: [{ type: "tool_result", content: "parser source" }] } },
    { type: "user", cwd: "/work/api", timestamp: at(5), isCompactSummary: true, message: { role: "user", content: "Summary: the parser" } },
  ], T0 + 5 * 60_000);
  // A subagent's work shows in its parent session.
  write(path.join(roots.claude, "projects", "-work-api", "c1", "subagents", "agent-x.jsonl"), [
    { type: "assistant", cwd: "/work/api", isSidechain: true, timestamp: at(1), message: { role: "assistant", content: [{ type: "text", text: "parser" }] } },
  ]);
  write(path.join(roots.codex, "sessions", "2026", "09", "28", "rollout-x.jsonl"), [
    { type: "session_meta", timestamp: at(0), payload: { id: "x-1", cwd: "/work/cli" } },
    { type: "event_msg", timestamp: at(1), payload: { type: "user_message", message: "Speed up startup" } },
    { type: "event_msg", timestamp: at(2), payload: { type: "agent_message", message: "The PARSER was slow" } },
    { type: "response_item", timestamp: at(2), payload: { type: "function_call_output", output: "parser" } },
  ], T0 + 2 * 60_000);
  write(path.join(roots.codex, "archived_sessions", "rollout-y.jsonl"), [
    { type: "session_meta", timestamp: at(0), payload: { id: "x-2", session_id: "y-1", cwd: "/work/old" } },
    { type: "event_msg", timestamp: at(1), payload: { type: "user_message", message: "old parser work" } },
  ], T0 + 60_000);
  return { root, roots };
}

test("finds user and assistant messages of every CLI, most recently active first, not tool output or injected text", async (t) => {
  const { root, roots } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { results, truncated } = await searchMessages(roots, "Parser");
  assert.equal(truncated, false);
  assert.deepEqual(results.map((result) => [result.provider, result.id, result.cwd, result.title, result.matches, result.role]), [
    ["claude", "c1", "/work/api", "重构解析器 parser", 1, "user"],
    ["pi", "pi-1", "/work/web", "Build fix", 1, "assistant"],
    ["codex", "x-1", "/work/cli", "Speed up startup", 1, "assistant"],

  ]);
  const codex = results[2];
  assert.equal(codex.snippet.slice(codex.match.start, codex.match.start + codex.match.length), "PARSER");
  assert.equal(codex.lastActive, T0 + 2 * 60_000);
});

test("matches text JSON escapes (quotes) and non-ASCII text", async (t) => {
  const { root, roots } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.deepEqual((await searchMessages(roots, 'on "quoted"')).results.map((result) => result.id), ["pi-1"]);
  assert.deepEqual((await searchMessages(roots, "解析器")).results.map((result) => result.id), ["c1"]);
  // Starts with a tag but was typed.
  assert.deepEqual((await searchMessages(roots, "breaks the layout")).results.map((result) => result.id), ["c1"]);
  // Only in tool output.
  assert.deepEqual((await searchMessages(roots, "parser source")).results, []);
  assert.deepEqual((await searchMessages(roots, "no such words")).results, []);
});

test("reads the newest files until the limit and says more may match", async (t) => {
  const { root, roots } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { results, truncated } = await searchMessages(roots, "parser", { limit: 1 });
  assert.equal(truncated, true);
  assert.deepEqual(results.map((result) => result.id), ["c1"]);
});

test("a missing CLI folder has no matches", async () => {
  const missing = path.join(os.tmpdir(), "pi-web-message-search-missing");
  assert.deepEqual(await searchMessages({ pi: missing, claude: missing, codex: missing }, "parser"), { results: [], truncated: false });
});

test("a folder that can't be searched makes the results incomplete", async (t) => {
  const { root, roots } = fixture();
  const path_ = process.env.PATH;
  t.after(() => { process.env.PATH = path_; fs.rmSync(root, { recursive: true, force: true }); });
  // No git to run.
  process.env.PATH = "";
  assert.deepEqual(await searchMessages(roots, "parser"), { results: [], truncated: true });
});

test("snippets keep the text around the match", () => {
  const long = `${"a ".repeat(60)}needle${" b".repeat(80)}`;
  const found = messageSnippet(long, "needle");
  assert.ok(found.snippet.startsWith("…") && found.snippet.endsWith("…"));
  assert.equal(found.snippet.slice(found.match.start, found.match.start + found.match.length), "needle");
  assert.deepEqual(messageSnippet("one\n\n  Needle two", "needle"), { snippet: "one Needle two", match: { start: 4, length: 6 } });
  assert.equal(messageSnippet("nothing", "needle"), null);
});

test("queries need three characters, or two not ASCII-only", () => {
  assert.equal(messageQueryReady("ab"), false);
  assert.equal(messageQueryReady(" abc "), true);
  assert.equal(messageQueryReady("会话"), true);
  assert.equal(messageQueryReady("会"), false);
  assert.equal(messageQueryReady("x".repeat(201)), false);
});


test("archived rollouts and hits rejected by the active catalog stay out of search",async t=>{
 const {root,roots}=fixture();
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 assert.deepEqual((await searchMessages(roots,"old parser work")).results,[]);
 const {results}=await searchMessages(roots,"parser",{accept:async row=>row.provider==="pi"});
 assert.deepEqual(results.map(row=>row.id),["pi-1"]);
});

test("catalog matches share pages, reject stale rollouts and time out within the read budget", async () => {
  const { searchCatalog } = await jiti.import("./search-catalog.ts");
  const signal = new AbortController().signal;
  let calls = 0;
  const catalog = searchCatalog(async ({cursor}) => {
    calls++;
    return cursor ? {data:[{id:"b",path:"/b"}]} : {data:[{id:"a",path:"/a"}],nextCursor:"2"};
  },signal);
  const accepted = (id,path)=>catalog.accepts({id,path},Date.now()+1000);
  assert.deepEqual(await Promise.all([accepted("a","/a"),accepted("b","/b"),accepted("b","/wrong"),accepted("x","/x")]),[true,true,false,false]);
  assert.equal(calls,2);
  assert.equal(catalog.partial(),false);
  const stalled = searchCatalog(()=>new Promise(()=>{}), signal);
  assert.equal(await stalled.accepts({id:"x",path:"/x"},Date.now()+20),false);
  assert.equal(stalled.partial(),true);
});
