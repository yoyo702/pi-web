import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// Compare the public catalogs and Bot reads against the same files. No chat process or model is needed.
const home = realpathSync(mkdtempSync(join(tmpdir(), "bot-session-contract-")));
const agent = join(home, "pi"), root = join(home, "shop"), other = join(home, "elsewhere", "shop");
const checkout = join(home, "shop-worktrees", "review");
for (const dir of [root, other, agent]) mkdirSync(dir, { recursive: true });
Object.assign(process.env, {
  PI_CODING_AGENT_DIR: agent, CLAUDE_CONFIG_DIR: join(home, "claude"), CODEX_HOME: join(home, "codex"),
  TIANFORGE_BOTS_DIR: join(home, "bots"), PI_WEB_ALLOWED_ROOTS_FILE: join(home, "roots.json"),
  PI_WEB_ARCHIVE_FILE: join(home, "archive.json"), PI_WEB_SESSION_INFO_FILE: join(home, "info.json"),
  PI_WEB_CLAUDE_SESSION_META_FILE: join(home, "claude-meta.json"),
});
const require = createRequire(import.meta.url);
const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const { listProjectSessions, findProjectSession, readProjectSession } = await jiti.import("./bot-sessions.ts");
const { setPiSessionArchived } = await jiti.import("./pi-web-archive.ts");
const { allowFileRoot } = await jiti.import("./allowed-roots.ts");
const pi = await jiti.import("../app/api/sessions/route.ts");
const claude = require("../server/agents/claude-sessions.cjs");
const catalog = require("../server/agents/codex-catalog.cjs");
const state = join(home, "threads.json"), log = join(home, "codex.log");
catalog.configure({ command: process.execPath, args: [require.resolve("../server/agents/fixtures/fake-codex-app-server.cjs")],
  env: { ...process.env, FAKE_CODEX_STATE: state, FAKE_CODEX_LOG: log } });
test.after(() => { catalog.configure(null); rmSync(home, { recursive: true, force: true }); });
const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
git("init", "-q", "-b", "main");
git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "first");
git("worktree", "add", "-qb", "review", checkout);
allowFileRoot(home);

const threads = [];
const lines = (records) => records.map((record) => JSON.stringify(record)).join("\n") + "\n";
function seed(engine, cwd, title, archived = false) {
  const id = randomUUID(), timestamp = new Date().toISOString();
  const pair = [["user", title], ["assistant", "Answer"]];
  if (engine === "pi") {
    const dir = join(agent, "sessions", "--test--");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, id + ".jsonl"), lines([{ type: "session", version: 3, id, timestamp, cwd },
      ...pair.map(([role, text], i) => ({ type: "message", id: String(i + 1), parentId: i ? "1" : null, timestamp,
        message: { role, content: [{ type: "text", text }], timestamp: Date.now() } }))]));
    if (archived) setPiSessionArchived(id, true);
  } else if (engine === "claude") {
    const dir = join(process.env.CLAUDE_CONFIG_DIR, "projects", claude.encodeCwd(cwd));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, id + ".jsonl"), lines(pair.map(([role, text]) => ({
      type: role, cwd, sessionId: id, uuid: randomUUID(), timestamp, message: { role, content: [{ type: "text", text }] },
    }))));
    if (archived) claude.setArchived(id, cwd, true);
  } else {
    const path = join(home, id + ".jsonl");
    writeFileSync(path, lines([{ type: "session_meta", payload: { id, cwd } }, ...pair.map(([role, text]) => ({
      type: "response_item", timestamp, payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] },
    }))]));
    threads.push({ id, cwd, path, archived, updatedAt: Math.floor(Date.now() / 1000), name: title });
    writeFileSync(state, JSON.stringify({ threads }));
  }
  return id;
}
async function publicList(engine, cwd, archived = false) {
  if (engine === "pi") {
    const response = await pi.GET(new Request("http://localhost/api/sessions"));
    return (await response.json()).sessions.filter((s) => s.cwd === cwd && !!s.archived === archived);
  }
  const api = require(`../server/agents/${engine}-sessions-api.cjs`);
  const url = new URL(`http://localhost/api/${engine}/sessions`);
  url.searchParams.set("cwd", cwd);
  url.searchParams.set("archived", String(archived));
  let status, body;
  const handle = engine === "claude" ? api.handle : api.handleCodexSessionRequest;
  await handle({ method: "GET" }, { writeHead(code) { status = code; }, end(text) { body = JSON.parse(text); } }, url);
  assert.equal(status, 200, JSON.stringify(body));
  return body.sessions;
}
const grant = { projectRoot: root, label: "shop", access: "read", worktree: true };
for (const engine of ["pi", "claude", "codex"]) {
  const main = seed(engine, root, "Question"), branch = seed(engine, checkout, "Review");
  const hidden = seed(engine, root, "Past", true), outside = seed(engine, other, "Elsewhere");
  test(`${engine}: public and Bot catalogs agree on identity, worktrees, archive and idle history`, async () => {
    const sessions = await listProjectSessions([grant], { engine });
    assert.deepEqual(sessions.map((s) => s.id).sort(), [main, branch].sort());
    for (const [id, cwd] of [[main, root], [branch, checkout], [hidden, root]]) {
      const [listed] = await publicList(engine, cwd, id === hidden);
      const found = await findProjectSession([grant], engine, id);
      assert.equal(listed.id, id);
      assert.equal(found.cwd, cwd);
      assert.equal(found.updatedAt, listed.updatedAt ?? listed.modified);
      assert.equal(found.title, listed.title || listed.name || listed.firstMessage);
      assert.equal(found.state, "idle");
      assert.deepEqual(await readProjectSession(engine, id, cwd), [
        { role: "user", text: found.title }, { role: "assistant", text: "Answer" },
      ]);
    }
    assert.deepEqual((await listProjectSessions([grant], { engine, archived: true })).map((s) => s.id), [hidden]);
    await assert.rejects(findProjectSession([grant], engine, outside), /授权/);
    await assert.rejects(findProjectSession([], engine, main), /授权/);
    assert.equal(globalThis.__piSessions?.get(main), undefined);
    assert.ok(!require("../server/agents/claude-chat-runtime.cjs").get(main));
    assert.ok(!require("../server/agents/codex-app-server.cjs").get(main));
    if (engine === "codex") assert.doesNotMatch(readFileSync(log, "utf8"), /thread\/(start|resume)|turn\/start/);
  });
}

test("Pi history follows the selected branch, leaving abandoned replies out of a handoff", async () => {
  const id = seed("pi", other, "Pick a branch");
  const path = join(agent, "sessions", "--test--", id + ".jsonl");
  const previous = readFileSync(path, "utf8");
  writeFileSync(path, previous + lines([{ type: "message", id: "3", parentId: "1", timestamp: new Date().toISOString(),
    message: { role: "assistant", content: [{ type: "text", text: "Replacement" }], timestamp: Date.now() } }]));
  const { invalidateSessionListCache } = await jiti.import("./session-reader.ts");
  invalidateSessionListCache();
  assert.deepEqual((await readProjectSession("pi", id, other)).map((item) => item.text), ["Pick a branch", "Replacement"]);
});

for (const engine of ["claude", "codex"]) {
  test(`${engine}: a workspace worker at the top of the catalog does not hide the next main chat`, async () => {
    const cwd = join(home, engine + "-pages");
    mkdirSync(cwd);
    seed(engine, cwd, "One");
    seed(engine, cwd, "Two");
    const [first, next] = await publicList(engine, cwd);
    const page = await listProjectSessions([{ ...grant, projectRoot: cwd }], {
      engine, onlyRoot: true, limit: 1, exclude: (id) => id === first.id,
    });
    assert.deepEqual(page.map((item) => item.id), [next.id]);
  });
}

test("a grant for a Git subdirectory never includes the repository or its linked checkouts", async () => {
  const child = join(root, "docs");
  mkdirSync(child);
  const scoped = [{ ...grant, projectRoot: child }];
  assert.deepEqual(await listProjectSessions(scoped), []);
  for (const engine of ["pi", "claude", "codex"]) {
    const [main] = await publicList(engine, root);
    await assert.rejects(findProjectSession(scoped, engine, main.id), /授权/);
    await assert.rejects(readProjectSession(engine, main.id, other));
  }
});

test("bot_sessions respects a selected project even when reading by id", async () => {
  const { createBot, addWork } = await jiti.import("./bot-store.ts");
  const { botTools } = await jiti.import("./bot-tools.ts");
  const bot = createBot({ name: "Scoped", grants: [grant, { ...grant, projectRoot: other, label: "elsewhere" }] });
  const tool = botTools({ botId: bot.id }).find((tool) => tool.name === "bot_sessions");
  const [{ id }] = await publicList("pi", root);
  await assert.rejects(tool.run({ project: "elsewhere", id }), /授权/);
  addWork({ botId: bot.id, id: "w-00000001", sessionId: id, engine: "pi", adopted: true, status: "done" });
  const { session } = await tool.run({ project: "shop", id });
  assert.equal(session.id, id);
  assert.equal(session.work, "w-00000001");
  const { sessions } = await tool.run({ project: "shop", agent: "pi" });
  assert.equal(sessions.find((s) => s.id === id).startedBy, "user");
});

for (const engine of ["claude", "codex"]) {
  test(`${engine}: ordinary and Bot lists show the current writer and pending approvals`, async (t) => {
    const [{ id }] = await publicList(engine, root);
    const chat = require(engine === "claude" ? "../server/agents/claude-chat-runtime.cjs" : "../server/agents/codex-app-server.cjs");
    const terminal = require("../server/agents/terminal-manager.cjs");
    let state = "idle";
    t.mock.method(chat, "runtimeForSession", (key) => key === id ? { owner: "chat", state } : null);
    t.mock.method(terminal, "runtimeForSession", (key) => key === id ? { owner: "terminal", state: "running" } : null);
    for (const [live, expected] of [["running", "running"], ["approval", "waiting"]]) {
      assert.equal((await publicList(engine, root))[0].runtime.state, live);
      assert.equal((await listProjectSessions([grant], { engine, onlyRoot: true }))[0].state, expected);
      assert.equal((await findProjectSession([grant], engine, id)).state, expected);
      state = "approval";
    }
  });
}

test("Codex history honors the requested count while the ordinary preview stays at six", async () => {
  const id = seed("codex", other, "Older");
  const { path } = threads.at(-1);
  const texts = Array.from({ length: 12 }, (_, i) => "Message " + i);
  writeFileSync(path, readFileSync(path, "utf8") + lines(texts.map((text) => ({
    type: "response_item", timestamp: new Date().toISOString(),
    payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
  }))));
  assert.equal((await require("../server/agents/codex-sessions.cjs").getSessionPreview(id)).recentMessages.length, 6);
  assert.deepEqual((await readProjectSession("codex", id, other)).map((m) => m.text), texts.slice(-10));
});

test("Pi background work stays visible while the composer can already accept a new prompt", async (t) => {
  const [{ id }] = await publicList("pi", root);
  const sessions = globalThis.__piSessions;
  t.after(() => { globalThis.__piSessions = sessions; });
  const pending = [];
  globalThis.__piSessions = new Map([[id, {
    sessionId: id, isAlive: () => true, isRunning: () => true, wakeState: () => "idle", getPendingUiRequests: () => pending,
  }]]);
  const response = await pi.GET(new Request("http://localhost/api/sessions?running=1"));
  assert.deepEqual((await response.json()).runningSessionIds, [id]);
  assert.equal((await listProjectSessions([grant], { engine: "pi", onlyRoot: true }))[0].state, "running");
  pending.push({ id: "approval" });
  assert.equal((await findProjectSession([grant], "pi", id)).state, "waiting");
});

test("a Bot can resolve an older chat by id and search beyond its first hundred",async()=>{
  const {createBot,botWorkspace}=await jiti.import("./bot-store.ts");
  const {botChats}=await jiti.import("./bot-chats.ts");
  const {id}=createBot({name:"History"});
  for(let i=0;i<105;i++) seed("pi",botWorkspace(id),"History-"+i+"-test");
  (await jiti.import("./session-reader.ts")).invalidateSessionListCache();
  const all=await botChats(id,false,{limit:110});
  assert.equal(all.length,105);
  const old=all.at(-1);
  assert.equal((await botChats(id,false,{find:old.id}))[0]?.id,old.id);
  assert.equal((await botChats(id,false,{query:old.title}))[0]?.id,old.id);
});
