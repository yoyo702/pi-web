import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

// Bots with Pi in its own process, as the server runs it: the real SDK there, a model of this file, and the one
// Bot service here.
const home = realpathSync(mkdtempSync(join(tmpdir(), "tianforge-bots-process-"))), agentDir = join(home, "agent");
mkdirSync(agentDir);
process.env.PI_CODING_AGENT_DIR = agentDir;
// Its own folder, however it is started: the service below takes what runs in there for interrupted.
process.env.TIANFORGE_BOTS_DIR = join(home, "bots");
process.env.PI_WEB_ALLOWED_ROOTS_FILE = join(home, "allowed-roots.json");

/** What the model does next, by the conversation so far: a reply, tool calls, or null to never answer. */
let model = () => "ok";
const requests = [];
const textOf = (content) => typeof content === "string" ? content : (content ?? []).map((block) => block.text ?? "").join("");
const web = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const { messages, tools = [] } = JSON.parse(body);
  const chat = { messages: messages.map((message) => ({ role: message.role, text: textOf(message.content) })), tools: tools.map((tool) => tool.function.name) };
  requests.push(chat);
  const next = model(chat);
  if (next === null) return;
  const calls = Array.isArray(next) ? next.map(([name, input], index) => ({ index, id: `call-${requests.length}-${index}`, type: "function", function: { name, arguments: JSON.stringify(input) } })) : undefined;
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const send = (choice) => res.write(`data: ${JSON.stringify({ id: "r", object: "chat.completion.chunk", created: 1, model: "fake", choices: [{ index: 0, ...choice }] })}\n\n`);
  send({ delta: calls ? { role: "assistant", tool_calls: calls } : { role: "assistant", content: next }, finish_reason: null });
  send({ delta: {}, finish_reason: calls ? "tool_calls" : "stop" });
  res.end("data: [DONE]\n\n");
});
await new Promise((resolve) => web.listen(0, "127.0.0.1", resolve));
const saveModel = (contextWindow) => writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: `http://127.0.0.1:${web.address().port}/v1`, api: "openai-completions", apiKey: "none", models: [{ id: "fake", name: "Fake", contextWindow, maxTokens: 1000 }] } } }));
saveModel(100_000);
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "fake" }));

const host = createRequire(import.meta.url)("../server/pi-runtime-host.cjs").createHost();
globalThis.__piRuntimeHost = host;
const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const rpc = await jiti.import("./rpc-manager.ts");
const store = await jiti.import("./bot-store.ts");
const { startBots } = await jiti.import("./bots.ts");
startBots();
test.after(async () => {
  await globalThis.__tianforgeBots.close();
  await host.shutdown();
  web.closeAllConnections(); web.close();
  rmSync(home, { recursive: true, force: true });
});

async function until(check, label) {
  for (let i = 0; i < 1500; i++) { const value = check(); if (value) return value; await new Promise((resolve) => setTimeout(resolve, 10)); }
  assert.fail(`timed out: ${label}`);
}
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
let serial = 0;
function project() {
  const path = join(home, `project-${++serial}`);
  mkdirSync(path);
  git(path, "init", "-q", "-b", "main");
  git(path, "config", "user.email", "test@example.com"); git(path, "config", "user.name", "Test");
  writeFileSync(join(path, "a.txt"), "one\n"); git(path, "add", "."); git(path, "commit", "-qm", "first");
  return path;
}
async function chatOf(bot) {
  const { session } = await rpc.startRpcSession(`new-${++serial}`, "", store.ensureWorkspace(bot.id));
  return session;
}
const isBot = (chat) => chat.tools.includes("bot_start_work");
const last = (chat) => chat.messages.at(-1);
/** The report it is to answer; the note about the Bot's state comes after it. */
const report = (chat) => chat.messages.slice(chat.messages.findLastIndex(({ role }) => role === "assistant") + 1).find(({ text }) => text.startsWith("【Bot 回报】"))?.text;

test("a Bot's chat in Pi's process hands work out through the one Bot service, asks its user and hears of the end once", async () => {
  const root = project(), bot = store.createBot({ name: "Lead", grants: [] });
  model = (chat) => {
    if (!isBot(chat)) return "Nothing is wrong";
    if (last(chat).role === "tool") return "Handed out";
    return report(chat) ? "All is done" : [["bot_start_work", { project: root, title: "Look", task: "Look for mistakes", access: "read" }]];
  };
  const session = await chatOf(bot);
  assert.equal(session.isolated, true);
  await session.send({ type: "prompt", message: "Check the project" });
  const [question] = await until(() => session.getPendingUiRequests().length && session.getPendingUiRequests(), "it asks for the project");
  assert.match(question.title, /to read project/);
  assert.deepEqual(question.botApproval, {kind:"read", name:bot.name, path:root});
  assert.equal(store.readWorks(bot.id).length, 0);
  await session.send({ type: "extension_ui_response", id: question.id, value: "once" });
  const work = await until(() => store.readWorks(bot.id).find((item) => item.status === "done"), "the work ends");
  assert.deepEqual([work.result, work.chatId, work.model?.modelId], ["Nothing is wrong", session.sessionId, "fake"]);
  await until(() => requests.some((chat) => isBot(chat) && report(chat)?.includes("Nothing is wrong")), "the chat hears of it");
  await until(() => !store.readWorks(bot.id)[0].reportPending && !session.isRunning(), "and the report counts as told");
  assert.equal(requests.filter((chat) => !isBot(chat)).length, 1, "the work ran once");
  assert.ok(requests.filter(isBot).every((chat) => chat.messages.some(({ text }) => text.includes("Lead"))), "with the note about its state");
});

test("a Bot without projects delegates into its workspace without giving its worker Bot tools", async () => {
  const bot = store.createBot({ name: "Notes", grants: [] });
  model = (chat) => {
    if (isBot(chat)) return last(chat).role === "tool" || report(chat) ? "Fine" : [["bot_start_work", { title: "Draft", task: "Write notes", access: "write" }]];
    return last(chat).role === "tool" ? "Draft ready" : [["write", { path: "notes/draft.md", content: "Draft" }]];
  };
  const session = await chatOf(bot);
  await session.send({ type: "prompt", message: "Draft notes" });
  const work = await until(() => store.readWorks(bot.id).find((item) => item.status === "done" && !item.reportPending), "workspace work reported");
  assert.equal(work.result, "Draft ready");
  assert.equal(work.cwd, store.botWorkspace(bot.id));
  assert.equal(readFileSync(join(work.cwd, "notes/draft.md"), "utf8"), "Draft");
  assert.ok(requests.some((chat) => isBot(chat) && report(chat)?.includes("Draft ready")));
  createRequire(import.meta.url)("../server/agents/codex-catalog.cjs").configure({ command: join(home, "no-codex"), args: [] });
  const { botChats } = await jiti.import("./bot-chats.ts");
  assert.deepEqual((await botChats(bot.id)).map((item) => item.id), [session.sessionId]);
});

test("the user's Stop in the chat reaches the service, and so does what they write next", async () => {
  const bot = store.createBot({ name: "Stopped", grants: [] });
  model = () => null;
  const session = await chatOf(bot), { store: wakes } = globalThis.__tianforgeBots;
  await session.send({ type: "prompt", message: "Think" });
  await session.send({ type: "abort" });
  assert.equal(wakes.isHeld(session.sessionId), true);
  model = () => "Yes";
  await session.send({ type: "prompt", message: "Go on" });
  await until(() => !wakes.isHeld(session.sessionId), "goes on");
});

test("Stop withdraws what a tool asks, and saved models reach a chat that is open", async () => {
  const bot = store.createBot({ name: "Asking", grants: [] });
  model = (chat) => last(chat).role === "tool" ? "Fine" : [["bot_start_work", { project: project(), title: "Look", task: "Look", access: "read" }]];
  const session = await chatOf(bot);
  await session.send({ type: "prompt", message: "Look" });
  await until(() => session.getPendingUiRequests().length, "it asks");
  await session.send({ type: "abort" });
  await until(() => !session.getPendingUiRequests().length && !session.isRunning(), "nothing is asked any more");
  assert.equal(store.readWorks(bot.id).length, 0);
  assert.equal((await session.send({ type: "get_state" })).contextUsage.contextWindow, 100_000);
  saveModel(200_000);
  (await jiti.import("./models-config-file.ts")).markModelsConfigSaved();
  await rpc.getOrStartRpcSession(session.sessionId);
  assert.equal((await session.send({ type: "get_state" })).contextUsage.contextWindow, 200_000);
});

test("Pi's process leaves the wakes of tasks and the lock of a merge to the web process", async (t) => {
  const { noteWakeUserAction, wakeAfterJob } = await jiti.import("./dev-tasks-wake.ts"), { withLock } = await jiti.import("./dev-tasks-pipeline-tools.ts");
  const { startBotService } = await jiti.import("./bots.ts");
  const told = [], held = [], bots = globalThis.__tianforgeBots;
  t.after(() => { globalThis.__piWebProcess = undefined; globalThis.__tianforgeBots = bots; });
  globalThis.__piWebProcess = { tell: (...args) => told.push(args), async call(name, args, { answer }) { held.push([name, ...args]); await answer(null); held.push("free"); } };
  const input = { cwd: home, taskId: "task", sessionId: "chat", reason: "ended" };
  wakeAfterJob(input, "failed", "!");
  noteWakeUserAction("chat", "abort");
  assert.deepEqual(told, [["wakeAfterJob", input, "failed", "!"], ["noteWakeUserAction", "chat", "abort"]]);
  assert.equal(await withLock("merge:/w", async () => { held.push("work"); return 7; }), 7);
  assert.deepEqual(held, [["withLock", "merge:/w"], "work", "free"]);
  await assert.rejects(withLock("merge:/w", async () => { throw Object.assign(new Error("conflict"), { status: 409 }); }), { status: 409 });
  globalThis.__tianforgeBots = undefined;
  await assert.rejects(startBotService("bot", "/w", "api"), /web process/);
});

test("work cannot edit outside its worktree, and is interrupted when Pi's process ends", async () => {
  const root = project(), outside = join(root, "a.txt");
  const bot = store.createBot({ name: "Writer", grants: [{ projectRoot: root, label: "app", access: "write", worktree: true }] });
  model = (chat) => {
    if (isBot(chat)) return last(chat).role === "user" && !report(chat) ? [["bot_start_work", { project: "app", title: "Change", task: "Change it", access: "write" }]] : "Fine";
    return last(chat).role === "tool" ? null : [["write", { path: outside, content: "changed\n" }], ["write", { path: "b.txt", content: "new\n" }]];
  };
  const session = await chatOf(bot);
  await session.send({ type: "prompt", message: "Change the project" });
  const tried = await until(() => requests.find((chat) => !isBot(chat) && last(chat).role === "tool" && chat.messages.some(({ text }) => text.includes("Change it"))), "it tried");
  assert.match(tried.messages.filter(({ role }) => role === "tool")[0].text, /worktree|工作树|范围/);
  assert.equal(readFileSync(outside, "utf8"), "one\n");
  const [work] = store.readWorks(bot.id);
  assert.equal(readFileSync(join(work.worktree.path, "b.txt"), "utf8"), "new\n");
  assert.equal(existsSync(join(root, "b.txt")), false);

  const child = execFileSync("pgrep", ["-P", String(process.pid), "-f", "pi-runtime-child"], { encoding: "utf8" }).trim();
  process.kill(Number(child), "SIGKILL");
  await until(() => store.readWorks(bot.id)[0].status === "interrupted", "interrupted");
  // The chat is opened again in a new process and hears of it.
  await until(() => requests.some((chat) => isBot(chat) && report(chat)?.includes("Change")), "told in the new process");
});

test("a topic is a silent draft until started and its new work is routed to the new conversation", async () => {
  const { splitTopic, startTopic, topics } = await jiti.import("./bot-topics.ts");
  const { invalidateSessionListCache } = await jiti.import("./session-reader.ts");
  const { exportBundle, importBundle } = await jiti.import("./bot-bundle.ts");
  const bot = store.createBot({name:"Topics"});
  model = () => "Original answer";
  const original = await chatOf(bot);
  await original.send({type:"prompt",message:"Original note"});
  await until(()=>!original.isRunning(),"first topic");
  invalidateSessionListCache();
  const count=requests.length;
  const draft=await splitTopic(bot.id,original.sessionId,"New topic","Only the summary");
  assert.equal(requests.length,count);
  assert.equal(topics(bot.id)[0].chat,undefined);
  model = chat => !isBot(chat) ? "Finished new work" : last(chat).role === "tool" || report(chat) ? "Thanks" :
    [["bot_start_work",{title:"Independent",task:"Finish new work",access:"read"}]];
  const [a,b]=await Promise.all([startTopic(bot.id,draft.id), startTopic(bot.id,draft.id)]);
  assert.equal(a.chat.id,b.chat.id);
  assert.notEqual(a.chat.id,original.sessionId);
  await until(()=>store.readWorks(bot.id).some(w=>w.status==="done" && !w.reportPending),"independent work");
  assert.deepEqual(store.readWorks(bot.id).map(w=>w.chatId),[a.chat.id]);
  assert.equal(a.from.sessionId,original.sessionId);
  invalidateSessionListCache();
  const bundle=await exportBundle(bot.id,["chats"]);
  const copy=importBundle(bundle,true);
  assert.ok(bundle.files.some(f=>readFileSync(join(store.botWorkspace(copy.id),f.path),"utf8").includes("Original note")));
});

test("one-hop delegation sends the selected message once, without source history or wider grants", async () => {
  const { handToBot }=await jiti.import("./bots.ts");
  const { settleHandoffs, recoverHandoffs }=await jiti.import("./bot-chats.ts");
  const owner=store.createBot({name:"Source"}), target=store.createBot({name:"Receiver"});
  const more=store.createBot({name:"Other grant",grants:[{projectRoot:project(),label:"Extra",access:"read",worktree:false}]});
  model=()=>"Private answer";
  const chat=await chatOf(owner);
  await chat.send({type:"prompt",message:"Private context"});
  await until(()=>!chat.isRunning(),"source done");
  const from={cwd:store.botWorkspace(owner.id),title:"Source",engine:"pi",sessionId:chat.sessionId};
  await assert.rejects(handToBot(more.id,"look",from),/wider/);
  const count=requests.length;
  model=()=>"Shared result";
  const [first,replay]=await Promise.all([handToBot(target.id,"One thing",from),handToBot(target.id,"One thing",from)]);
  assert.equal(first.id,replay.id);
  await until(()=>requests.length>count && !rpc.getRpcSession(first.chatId)?.isRunning(),"receiver done");
  assert.doesNotMatch(JSON.stringify(requests.slice(count)),/Private context/);
  await assert.rejects(handToBot(owner.id,"back",{...from,cwd:store.botWorkspace(target.id),sessionId:first.chatId}),/hop/);
  await settleHandoffs(()=>{});
  recoverHandoffs();
  await settleHandoffs(()=>{});
  assert.deepEqual(store.readHandoffs(target.id).map(h=>h.result),["Shared result"]);
  const { delegate } = await jiti.import("./bot-delegation.ts");
  const next = store.createBot({name:"Final"});
  const forwarded = await delegate(target.id, "", first.id, next.handle, "Edited summary");
  assert.deepEqual(forwarded.trail, [target.id,next.id]);
  assert.deepEqual(forwarded.from,from);
  await until(()=>!rpc.getRpcSession(forwarded.chatId)?.isRunning(),"second hop");
  await settleHandoffs(()=>{});
  await assert.rejects(delegate(next.id, "", forwarded.id, target.handle, "Again"), /hop/);
  await assert.rejects(delegate(next.id, "", forwarded.id, owner.handle, "Loop"), /hop/);
});

test("a webhook result goes only to its own receipt and only after review", async () => {
  const { receive, rotateHook, inbox, decide }=await jiti.import("./bot-webhook.ts");
  const { settleHandoffs }=await jiti.import("./bot-chats.ts");
  const bot=store.createBot({name:"External"}), key=rotateHook(bot.id,true);
  const {generation}=inbox(bot.id);
  model=()=>"Reviewed result";
  receive(bot.id,key,"job","question");
  receive(bot.id,key,"other","another");
  const results=await Promise.allSettled([decide(bot.id,generation,"job","accept"),decide(bot.id,generation,"job","accept")]);
  assert.equal(results.filter(r=>r.status==="fulfilled").length,1);
  const [job]=store.readHandoffs(bot.id);
  await until(()=>!rpc.getRpcSession(job.chatId)?.isRunning(),"webhook settled");
  await settleHandoffs(()=>{});
  assert.equal(receive(bot.id,key,"job").reply,undefined);
  await decide(bot.id,generation,"job","release");
  assert.equal(receive(bot.id,key,"job").reply,"Reviewed result");
  assert.equal(receive(bot.id,key,"other").reply,undefined);
});

test("Pi consults the current Bot grants on cached tools, leaving other chats alone", async () => {
  const bot=store.createBot({name:"Live settings"}), second=store.createBot({name:"Other settings"});
  const original=await chatOf(bot);
  store.updateBot(bot.id,null,{disabledTools:["bot_notes","bot_skill"]});
  const count=requests.length;
  model=chat=>last(chat).role==="tool" ? "OK" : [["bot_notes",{}]];
  await original.send({type:"prompt",message:"Read current memory"});
  await until(()=>requests.slice(count).some(chat=>chat.messages.some(m=>m.role==="tool" && m.text.includes("Tool disabled"))),"live denial");
  model=()=>"OK";
  const other=await chatOf(second);
  await other.send({type:"prompt",message:"Independent chat"});
  const secondRequest = await until(() => requests.slice(count).find(r => r.messages.some(m => m.text.includes("Independent chat"))),"other chat registered");
  assert.ok(secondRequest.tools.includes("bot_notes"));
  const newChat=await chatOf(bot);
  await newChat.send({type:"prompt",message:"New chat"});
  const restricted = await until(() => requests.slice(count).find(r => r.messages.some(m => m.text.includes("New chat"))),"new chat registered");
  assert.ok(!restricted.tools.includes("bot_notes"));
});

test("cancelled delegation never gets a late success after restart", async () => {
  const { handToBot }=await jiti.import("./bots.ts");
  const { settleHandoffs,recoverHandoffs }=await jiti.import("./bot-chats.ts");
  const {PATCH}=await jiti.import("../app/api/bots/route.ts");
  const owner=store.createBot({name:"Controller"}), target=store.createBot({name:"Executor"});
  model=()=>null;
  const from=await chatOf(owner);
  const job=await handToBot(target.id,"Wait",{engine:"pi",sessionId:from.sessionId,cwd:store.botWorkspace(owner.id),title:"Control"});
  const leaf=store.createBot({name:"Nested cancellation"});
  const {handOver}=await jiti.import("./bot-chats.ts");
  await handOver(leaf.id,"Wait too",{engine:"pi",sessionId:job.chatId,cwd:store.botWorkspace(target.id),title:"Subtask"},()=>{},job.trail,undefined,job.id);
  const response=await PATCH(new Request("http://localhost/api/bots",{method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify({action:"cancel-handoff",id:target.id,handoffId:job.id})}));
  assert.equal(response.status,200);
  recoverHandoffs();
  await settleHandoffs(()=>{});
  const jobs=store.readHandoffs(target.id);
  assert.equal(jobs.length,1);
  assert.equal(jobs[0].error,"Cancelled");
  assert.equal(store.readHandoffs(leaf.id)[0].error,"Cancelled");
  assert.equal(jobs[0].result,undefined);
  model=()=>"OK";
});

test("a read-only Pi worker gets its Bot's selected skills, ordinary sessions and revoked turns do not", async () => {
  const root = project(), bot = store.createBot({name:"Skill lead", grants:[{projectRoot:root,access:"read",worktree:true}],skills:["release-check"]});
  const dir = join(store.botWorkspace(bot.id),".pi","skills","release-check");
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,"SKILL.md"),"---\nname: release-check\ndescription: Check release packages\n---\nRead references/rules.md");
  const mark = requests.length;
  model = chat => !isBot(chat) || last(chat).role==="tool" || report(chat) || last(chat).text.includes("again")
    ? "OK" : [["bot_start_work",{ project:root,title:"Check",task:"Review",access:"read" }]];
  const session = await chatOf(bot);
  await session.send({type:"prompt",message:"Review"});
  await until(()=>store.readWorks(bot.id).some(w=>w.status==="done" && !w.reportPending) && !session.isRunning(),"review ended");
  const sees = chat => chat.messages.some(m=>m.role==="system" && m.text.includes(join(dir,"SKILL.md")));
  const worker = requests.slice(mark).find(chat=>!isBot(chat));
  assert.ok(sees(requests[mark]));
  assert.ok(sees(worker));
  const {liveSkillStatus}=await jiti.import("./bot-session-skills.ts");
  const {loadBotSkills}=await jiti.import("./bot-skill-catalog.ts");
  const states=liveSkillStatus(bot.id,(await loadBotSkills(bot.id)).fingerprint);
  assert.deepEqual(states.map(s=>s.role).sort(),["chat","worker"]);
  assert.ok(states.every(s=>s.state==="loaded"));
  assert.ok(!worker.tools.includes("bash") && !worker.tools.includes("bot_delegate"));
  store.updateBot(bot.id,null,{skills:[]});
  const again = requests.length;
  model = () => "OK";
  await session.send({type:"prompt",message:"again"});
  await until(()=>requests.length>again && !session.isRunning(),"revoked turn");
  assert.ok(!sees(requests[again]));
  const user = (await rpc.startRpcSession("normal-control","",root)).session;
  await user.send({type:"prompt",message:"control"});
  await until(()=>requests.length>again+1 && !user.isRunning(),"control");
  assert.ok(!sees(requests.at(-1)));
});

test("approved local nested delegation collects one result, rejects loops and waits for its child",async()=>{
  const {handToBot}=await jiti.import("./bots.ts");
  const {settleHandoffs}=await jiti.import("./bot-chats.ts");
  const {botTools}=await jiti.import("./bot-tools.ts");
  const owner=store.createBot({name:"Nested owner"}), middle=store.createBot({name:"Nested middle"}), last=store.createBot({name:"Nested last"});
  model=()=>"Owner only";
  const origin=await chatOf(owner);
  await origin.send({type:"prompt",message:"Private background"});
  await until(()=>!origin.isRunning(),"owner ready");
  model=chat=>chat.messages.some(m=>m.text.includes("Inspect tests")) ? "Result from leaf" : "Summary from coordinator";
  const first=await handToBot(middle.id,"Review only",{cwd:store.botWorkspace(owner.id),title:"Initial",engine:"pi",sessionId:origin.sessionId});
  const tool=botTools({botId:middle.id,engine:"pi",cwd:store.botWorkspace(middle.id),chatId:()=>first.chatId,confirm:async()=>true})
    .find(t=>t.name==="bot_delegate");
  await assert.rejects(tool.run({handle:owner.handle,task:"loop"}),/available Bot/);
  await assert.rejects(tool.run({machineId:"remote",handle:last.handle,task:"away"}),/unavailable/);
  const count=requests.length;
  await until(()=>!rpc.getRpcSession(first.chatId)?.isRunning(),"coordinator finished its response");
  const reply=await tool.run({handle:last.handle,task:"Inspect tests"});
  const child=store.readHandoffs(last.id)[0];
  assert.equal(reply.id,child.id);
  assert.equal(child.parentId,first.id);
  assert.deepEqual(child.trail,[middle.id,last.id]);
  await until(()=>requests.length>count && !rpc.getRpcSession(child.chatId)?.isRunning() && !rpc.getRpcSession(first.chatId)?.isRunning(),"nested chat ended");
  assert.doesNotMatch(JSON.stringify(requests.slice(count)),/Private background/);
  for(let i=0;i<3;i++) await settleHandoffs(()=>{});
  const [saved]=store.readHandoffs(middle.id);
  assert.equal(saved.status,"done");
  assert.equal(saved.result.split("Result from leaf").length,2);
  assert.match(saved.result,/Summary from coordinator/);
  await assert.rejects(tool.run({handle:last.handle,task:"again"}),/unavailable/);
});
