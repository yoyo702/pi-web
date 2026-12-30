import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = realpathSync(mkdtempSync(join(tmpdir(), "bots-access-")));
const home = join(root, "bots");
Object.assign(process.env, { TIANFORGE_BOTS_DIR: home, PI_CODING_AGENT_DIR: join(root,"pi"), CLAUDE_CONFIG_DIR: join(root,"claude"), CODEX_HOME: join(root,"codex") });
test.after(() => rmSync(root, {recursive:true,force:true}));
const jiti = createJiti(import.meta.url, {alias:{"@":fileURLToPath(new URL("..",import.meta.url))}});
const store = await jiti.import("./bot-store.ts");
const { botTools } = await jiti.import("./bot-tools.ts");
const { skillText, callMcp, availableMcp } = await jiti.import("./bot-capabilities.ts");
const { effectiveNotes, setNote } = await jiti.import("./bot-memory.ts");
const { importBundle, exportBundle } = await jiti.import("./bot-bundle.ts");
const { receive, rotateHook, inbox, decide } = await jiti.import("./bot-webhook.ts");
const grant = label => {
  const projectRoot = join(root,label);
  mkdirSync(projectRoot);
  return { projectRoot,label,access:"read",worktree:true };
};

test("project notes override Bot and global notes only in that project, including after revocation", () => {
  const a = grant("A"), b = grant("B");
  const bot = store.createBot({name:"Memory",grants:[a,b]});
  setNote(bot.id,undefined,"Language","English");
  store.saveMemory(bot.id,{title:"Language",body:"Chinese"});
  setNote(bot.id,a.projectRoot,"Language","French");
  setNote(bot.id,a.projectRoot,"Private","A only");
  assert.equal(effectiveNotes(bot.id,a.projectRoot).find(n=>n.title==="Language").body,"French");
  assert.deepEqual(effectiveNotes(bot.id,b.projectRoot).map(n=>n.body),["Chinese"]);
  assert.equal(effectiveNotes(store.createBot({name:"Other"}).id)[0].body,"English");
  store.updateBot(bot.id,null,{grants:[b]});
  assert.throws(()=>effectiveNotes(bot.id,a.projectRoot),/granted/);
});

test("scoped skill and MCP calls use the current selection on every engine, even through a cached tool", async () => {
  const bot = store.createBot({name:"Scoped", mcp:["sample/read"]}), other = store.createBot({name:"Separate"});
  const skill = join(store.botWorkspace(bot.id),".pi","skills","demo");
  mkdirSync(skill,{recursive:true});
  writeFileSync(join(skill,"SKILL.md"),"---\nname: demo\ndescription: an example\n---\nOnly this Bot");
  assert.match(await skillText(bot.id,"demo"),/Only this Bot/);
  await assert.rejects(skillText(other.id,"demo"));
  const file=join(root,"mcp.cjs");
  writeFileSync(file, `require('node:readline').createInterface({input:process.stdin}).on('line',l=>{const msg=JSON.parse(l);if(msg.id)console.log(JSON.stringify({jsonrpc:"2.0",id:msg.id,result:msg.id===1?{}:msg.params.arguments}))})`);
  writeFileSync(join(home,"mcp.json"), JSON.stringify({sample:{command:process.execPath,args:[file],tools:["read"],bots:[bot.id]}}));
  assert.deepEqual(availableMcp(other.id),[]);
  for (const engine of ["pi","claude","codex"]) {
    const tools = botTools({engine, botId:bot.id, chatId:()=>engine, confirm:async()=>true});
    const tool = tools.find(t=>t.name==="bot_mcp");
    assert.deepEqual(await tool.run({tool:"sample/read",args:{engine}}),{engine});
    store.updateBot(bot.id,null,{disabledTools:["bot_mcp"]});
    await assert.rejects(tool.run({tool:"sample/read",args:{}}),/disabled/);
    assert.ok(botTools({botId:other.id}).some(t=>t.name==="bot_mcp"));
    store.updateBot(bot.id,null,{disabledTools:[]});
  }
  store.updateBot(bot.id,null,{mcp:[],skills:[]});
  await assert.rejects(callMcp(bot.id,"sample/read",{}));
  await assert.rejects(skillText(bot.id,"demo"));
});

test("transfer previews name conflicts and excludes secrets, temporary files, symlinks and project rights", async () => {
  const bot = store.createBot({name:"Move", role:"Editor",grants:[grant("project")]});
  const cwd=store.botWorkspace(bot.id);
  store.saveMemory(bot.id,{title:"Theme",body:"Dark"});
  writeFileSync(join(cwd,"notes","a.md"),"Keep\napi_key=never-export");
  writeFileSync(join(cwd,".env"),"never-export");
  writeFileSync(join(cwd,"tmp","out"),"never-export");
  symlinkSync(join(cwd,".env"),join(cwd,"notes","link"));
  const data = await exportBundle(bot.id,["config","workspace","role","memory"]);
  assert.doesNotMatch(JSON.stringify(data),/never-export|projectRoot/);
  assert.equal(importBundle(data).conflict,true);
  assert.throws(()=>importBundle({...data,files:[{path:"../escape",text:"bad"}]},true));
  assert.equal(existsSync(join(home,"escape")),false);
  const copy = importBundle({...data,config:{...data.config,grants:bot.grants,approvals:"auto"}},true);
  const saved = store.requireBot(copy.id);
  assert.equal(saved.paused,true);
  assert.deepEqual(saved.grants,[]);
  assert.equal(saved.approvals,"ask");
  assert.equal(store.readRole(copy.id).trim(),"Editor");
  assert.equal(store.listMemories(copy.id)[0].body,"Dark");
  assert.match(readFileSync(join(store.botWorkspace(copy.id),"notes","a.md"),"utf8"),/Keep/);
});

test("webhook identity, deduplication, explicit release and revocation isolate replies", async () => {
  const {id}=store.createBot({name:"Inbox"}), other=store.createBot({name:"Another"});
  const key=rotateHook(id,true);
  assert.throws(()=>receive(other.id,key,"same","test"));
  receive(id,key,"same","test"); receive(id,key,"same","test");
  assert.equal(inbox(id).receipts.length,1);
  assert.throws(()=>receive(id,key,"same","different"));
  const generation=inbox(id).generation;
  await decide(id,generation,"same","decline");
  assert.equal(receive(id,key,"same").status,"declined");
  rotateHook(id,false);
  assert.throws(()=>receive(id,key,"same"));
  const next=rotateHook(id,true);
  receive(id,next,"same","new");
  await assert.rejects(decide(id,generation,"same","accept"));
  assert.equal(receive(id,next,"same").status,"pending");
});

test("webhook full inbox keeps existing replies addressable, startup errors are not pending approvals",async()=>{
  const {id}=store.createBot({name:"Backlog",paused:true});
  const key=rotateHook(id,true);
  receive(id,key,"first","do this");
  await assert.rejects(decide(id,inbox(id).generation,"first","accept"),/paused/);
  assert.equal(receive(id,key,"first").status,"failed");
  for (let i=1;i<200;i++) receive(id,key,"message-"+i,"task");
  assert.throws(()=>receive(id,key,"overflow","task"),/full/);
  assert.equal(receive(id,key,"first").status,"failed");
  assert.equal(inbox(id).receipts.length,200);
});

test("Hub requests bind the receipt to both the link and the machine, independently of webhook rotation", async () => {
  const { receiveHub, enableHubInbox } = await jiti.import("./bot-webhook.ts");
  const bot = store.createBot({name:"Receiver"}).id, peer = {id:"m1",name:"Desk"};
  await assert.rejects(receiveHub(bot,"link",peer,"job","start","Text"), /disabled/);
  enableHubInbox(bot,true);
  for (let n=0;n<2;n++) assert.equal((await receiveHub(bot,"link",peer,"job","start","Text")).status,"pending");
  assert.equal(inbox(bot,true).receipts.length,1);
  await assert.rejects(receiveHub(bot,"another",peer,"job","status"),/missing/);
  await assert.rejects(receiveHub(bot,"link",{...peer,id:"m2"},"job","status"),/missing/);
  await assert.rejects(receiveHub(bot,"link",peer,"job","start","Replacement"),/already/);
  rotateHook(bot,true);
  assert.equal(inbox(bot).receipts.length,0);
  const {generation,receipts} = inbox(bot,true);
  assert.equal((await receiveHub(bot,"link",peer,"job","cancel")).status,"declined");
  await assert.rejects(decide(bot,generation,receipts[0].id,"accept",true),/handled/);
});

test("adding a skill updates only its Bot, including an explicit selection, on all three engines", async () => {
  const { addBotSkill } = await jiti.import("./bot-skills.ts");
  const a = store.createBot({ name: "Writer", skills: [] }), b = store.createBot({ name: "Reader" });
  const text = "---\nname: daily-brief\ndescription: Daily notes\n---\nReport changes.";
  await addBotSkill(a.id, { text });
  assert.deepEqual(store.requireBot(a.id).skills, ["daily-brief"]);
  for (const engine of ["pi", "claude", "codex"]) {
    const lookup = id => botTools({engine, botId:id, chatId:()=>engine, confirm:async()=>true}).find(t=>t.name==="bot_skill");
    assert.equal(await lookup(a.id).run({name:"daily-brief"}), text);
    await assert.rejects(lookup(b.id).run({name:"daily-brief"}), /unavailable/);
  }
  await assert.rejects(addBotSkill(a.id, { text: text + " overwrite" }), /already exists/);
  assert.equal(await skillText(a.id,"daily-brief"), text);
  await addBotSkill(b.id, { text: text + " second" });
  assert.equal(store.requireBot(b.id).skills, undefined);
  assert.equal(await skillText(b.id,"daily-brief"), text + " second");
  await assert.rejects(addBotSkill(a.id,{ text: text.replace("daily-brief","../escape") }), /Invalid/);
  await assert.rejects(addBotSkill(a.id,{ text: "no header" }), /Invalid/);
});

test("Bot catalog installs keep only the selected folder, reject links and clean up staging", async () => {
  const { addBotSkill } = await jiti.import("./bot-skills.ts");
  const bot = store.createBot({ name:"Catalog" });
  let staging;
  const install = async (pkg,dir) => {
    staging = dir;
    const name = pkg.split("@")[1];
    const skill = join(dir,".agents","skills",name);
    mkdirSync(skill,{recursive:true});
    writeFileSync(join(skill,"SKILL.md"),"---\nname: "+name+"\ndescription: Weekly notes\n---\nFollow example.md.");
    writeFileSync(join(skill,"example.md"),"Example");
    if (name === "linked") symlinkSync(root,join(skill,"outside"));
  };
  await addBotSkill(bot.id,{package:"example/catalog@weekly-brief"},install);
  assert.equal(existsSync(staging),false);
  const dir = join(store.botWorkspace(bot.id),".pi","skills");
  assert.equal(readFileSync(join(dir,"weekly-brief","example.md"),"utf8"),"Example");
  assert.match(await skillText(bot.id,"weekly-brief"),/Follow example/);
  const { loadBotSkills } = await jiti.import("./bot-skill-catalog.ts");
  const weekly = (await loadBotSkills(bot.id)).enabled.find(s=>s.name==="weekly-brief");
  assert.equal(weekly.skillPackage,"example/catalog@weekly-brief");
  assert.equal(weekly.skillId,store.requireBot(bot.id).skillPackages[0].id);
  await assert.rejects(addBotSkill(bot.id,{package:"example/catalog@linked"},install), /Invalid/);
  assert.equal(existsSync(join(dir,"linked")),false);
  assert.equal(existsSync(staging),false);
  await assert.rejects(addBotSkill(bot.id,{package:"-g"},install), /Invalid/);
  const other = store.createBot({name:"Unsafe folder"});
  const outside = join(root,"unrelated");
  mkdirSync(outside);
  symlinkSync(outside,join(store.botWorkspace(other.id),".pi"));
  await assert.rejects(addBotSkill(other.id,{package:"example/catalog@weekly-brief"},install), /local Bot skill directory/);
  assert.equal(existsSync(join(outside,"skills")),false);
});

test("Bot skill references isolate same-name packages and recheck attachments, source and version", async () => {
  const a = store.createBot({ name:"Release A", skills:["release-check","lost"] });
  const b = store.createBot({ name:"Release B" });
  const fixture = (cwd, marker) => {
    const dir = join(cwd,".pi","skills","release-check");
    mkdirSync(join(dir,"references"),{recursive:true});
    writeFileSync(join(dir,"SKILL.md"),"---\nname: release-check\ndescription: Check a release\n---\nUse references/rules.md");
    writeFileSync(join(dir,"references","rules.md"),marker);
    return dir;
  };
  const dir = fixture(store.botWorkspace(a.id),"A");
  fixture(store.botWorkspace(b.id),"B");
  const before = readFileSync(join(store.botDir(a.id),"bot.json"),"utf8");
  const { loadBotSkills } = await jiti.import("./bot-skill-catalog.ts");
  const [first,second] = await Promise.all([loadBotSkills(a.id), loadBotSkills(b.id)]);
  assert.deepEqual(first.missing,["lost"]);
  assert.equal(readFileSync(join(store.botDir(a.id),"bot.json"),"utf8"),before);
  const {handOver} = await jiti.import("./bot-chats.ts");
  store.updateBot(b.id,null,{skills:["release-check"]});
  await assert.rejects(handOver(b.id,"Check",{
    sessionId:"a-chat",cwd:store.botWorkspace(a.id),title:"Release",engine:"pi"
  },()=>{}),/wider skill access/);
  const [skill] = first.enabled;
  assert.notEqual(skill.skillId,second.enabled.find(s=>s.name==="release-check").skillId);
  const ref = {name:skill.name, id:skill.skillId};
  store.updateBot(a.id,null,{skills:[skill.name],skillRefs:[ref]});
  const resource = "references/rules.md";
  assert.equal(await skillText(a.id,skill.name,resource,skill.version),"A");
  await assert.rejects(skillText(a.id,skill.name,"../bot.json",skill.version));
  writeFileSync(join(dir,resource),"changed");
  await assert.rejects(skillText(a.id,skill.name,resource,skill.version));
  const [changed] = (await loadBotSkills(a.id)).enabled;
  assert.equal(changed.skillId,skill.skillId);
  assert.notEqual(changed.version,skill.version);
  store.updateBot(b.id,null,{skills:[skill.name],skillRefs:[ref]});
  await assert.rejects(skillText(b.id,skill.name),/unavailable/);
  symlinkSync(join(dir,"SKILL.md"),join(dir,"link"));
  await assert.rejects(skillText(a.id,skill.name,"link",changed.version));
  store.updateBot(a.id,null,{skills:[]});
  assert.deepEqual((await loadBotSkills(a.id)).enabled,[]);
});

test("ambiguous legacy selection stays unavailable until a specific source is selected", async () => {
  const { loadBotSkills } = await jiti.import("./bot-skill-catalog.ts");
  const bot = store.createBot({name:"Collision",skills:["same-release"]});
  for (const kind of [".agents",".pi"]) {
    const path = join(store.botWorkspace(bot.id),kind,"skills","same-release");
    mkdirSync(path,{recursive:true});
    writeFileSync(join(path,"SKILL.md"),"---\nname: same-release\ndescription: Check\n---\n"+kind);
  }
  const catalog = await loadBotSkills(bot.id);
  const matches = catalog.skills.filter(s=>s.name==="same-release");
  assert.equal(matches.length,2);
  assert.ok(matches.every(s=>s.reason==="conflict"));
  await assert.rejects(skillText(bot.id,"same-release"));
  const pick = matches.find(s=>s.filePath.includes("/.agents/"));
  store.updateBot(bot.id,null,{skills:[pick.name],skillRefs:[{name:pick.name,id:pick.skillId}]});
  assert.match(await skillText(bot.id,pick.name),/\.agents$/);
});

test("folder import preserves bytes and rolls back invalid resources without writing outside the package", async () => {
  const { addBotSkill } = await jiti.import("./bot-skills.ts");
  const bot = store.createBot({name:"Folder",skills:[]});
  const text = "---\nname: imported\ndescription: Check documents\n---\nUse assets/example.bin";
  const bytes = Buffer.from([0,1,255]), data=bytes.toString("base64");
  const dir = join(store.botWorkspace(bot.id),".pi","skills");
  for (const path of ["../escape","/outside","nested/../../file","SKILL.md","nested/SKILL.md",".env","a\\b","C:/path"]) {
    await assert.rejects(addBotSkill(bot.id,{text,resources:[{path,data}]}));
    assert.ok(!existsSync(join(dir,"imported")));
    assert.ok(!existsSync(join(dir,"escape")));
  }
  await addBotSkill(bot.id,{text,resources:[{path:"assets/example.bin",data}]});
  assert.deepEqual(readFileSync(join(dir,"imported","assets","example.bin")),bytes);
  assert.equal((await skillText(bot.id))[0].name,"imported");
  assert.equal(store.requireBot(bot.id).skillRefs[0].id,store.requireBot(bot.id).skillPackages[0].id);
});

test("work ownership, engine, project grant and takeover are checked when a session is reopened",async()=>{
  const {sessionSkills} = await jiti.import("./bot-session-skills.ts");
  const {addBotSkill} = await jiti.import("./bot-skills.ts");
  const project = grant("read-scope"), {id} = store.createBot({name:"Work scope",grants:[project],skills:[]});
  await addBotSkill(id,{text:"---\nname: scoped\ndescription: Check a package\n---\nCheck"});
  for (const engine of ["pi","codex","claude"]) {
    const sessionId = "scope-"+engine, cwd = project.projectRoot;
    const work = {id:"w-"+engine,botId:id,engine,cwd,projectRoot:cwd,access:"read",sessionId,status:"done"};
    store.addWork(work);
    store.noteWorkSessions(store.requireBot(id));
    const check = () => sessionSkills(engine,cwd,sessionId);
    assert.equal((await check()).enabled.length,1);
    assert.equal((await sessionSkills(engine==="pi"?"claude":"pi",cwd,sessionId)).enabled.length,0);
    assert.equal(await sessionSkills(engine,cwd,"ordinary"),null);
    store.updateBot(id,null,{grants:[]});
    assert.equal((await check()).enabled.length,0);
    store.updateBot(id,null,{grants:[project]});
    store.sessionIndex().visibility(sessionId,"user");
    assert.equal(await check(),null);
  }
});

test("private versions are shared explicitly, pinned, rolled back, and protected from uninstall while referenced",async()=>{
  const { addBotSkill } = await jiti.import("./bot-skills.ts");
  const { loadBotSkills } = await jiti.import("./bot-skill-catalog.ts");
  const { shareSkill,changeLink,linkCount } = await jiti.import("./bot-skill-library.ts");
  const [a,b,c] = ["Author","Reader","Observer"].map(name=>store.createBot({name,skills:[]}).id);
  await addBotSkill(a,{text:"---\nname: shared-ref\ndescription: Version test\n---\nOne"});
  const get = async id=>(await loadBotSkills(id)).enabled.find(s=>s.name==="shared-ref");
  const {skillId,version,filePath}=await get(a);
  for (const to of [b,c]) await shareSkill(a,to,skillId,version);
  assert.equal(linkCount(skillId,version),2);
  assert.throws(()=>changeLink(c,skillId,version,"uninstall"),/still in use/);
  writeFileSync(filePath,readFileSync(filePath,"utf8")+" changed");
  await assert.rejects(shareSkill(a,b,skillId,version),/Refresh/);
  const updated=(await get(a)).version;
  await shareSkill(a,b,skillId,updated);
  assert.equal((await get(b)).version,updated);
  assert.equal((await get(c)).version,version);
  changeLink(b,skillId,updated,"rollback");
  assert.equal((await get(b)).version,version);
  changeLink(c,skillId,version,"unlink");
  changeLink(b,skillId,version,"uninstall");
  assert.equal(await get(b),undefined);
  assert.equal((await get(a)).version,updated);
});

test("target machine resolves only the exact approved package for a granted project, including guest session reload",async()=>{
  const {addBotSkill}=await jiti.import("./bot-skills.ts");
  const {loadBotSkills,portableSkill}=await jiti.import("./bot-skill-catalog.ts");
  const {setRemoteSkill,incomingSkills}=await jiti.import("./bot-skill-library.ts");
  const {sessionSkills}=await jiti.import("./bot-session-skills.ts");
  const project=grant("portable");
  const {id}=store.createBot({name:"Target",skills:[],grants:[project]});
  await addBotSkill(id,{package:"demo/repo@portable"},async(_,dir)=>{
    const folder=join(dir,".pi","skills","portable");
    mkdirSync(folder,{recursive:true});
    writeFileSync(join(folder,"SKILL.md"),"---\nname: portable\ndescription: Portable test\n---\nHi");
  });
  const skill=(await loadBotSkills(id)).enabled[0], ref=portableSkill(skill);
  assert.deepEqual(Object.keys(ref).sort(),["id","name","source","version"]);
  const resolve=(machine="source",r=ref)=>incomingSkills(machine,project.projectRoot,[r]);
  assert.equal((await resolve()).length,0);
  await setRemoteSkill(id,"source",skill.skillId,skill.version,true);
  assert.equal((await resolve()).length,1);
  assert.equal((await resolve("other")).length,0);
  assert.equal((await resolve("source",{...ref,version:"0".repeat(64)})).length,0);
  const guest=store.saveGuest("remote-123456",{id:"source",name:"Dev"},{name:"Visit"},project);
  const work={botId:guest.id,id:"w-00abc123",engine:"pi",projectRoot:project.projectRoot,cwd:project.projectRoot,access:"read",requestedSkills:[ref]};
  store.addWork(work);
  const list=async()=>(await sessionSkills("pi",work.cwd,"",{botId:guest.id,workId:work.id})).enabled;
  assert.equal((await list()).length,1);
  await setRemoteSkill(id,"source",skill.skillId,skill.version,false);
  assert.equal((await list()).length,0);
});

test("MCP test, paginated discovery, consent revision and disconnect",async()=>{
  const {probeMcp,addMcp,mcpApproval,mcpServers,disconnectMcp}=await jiti.import("./bot-mcp.ts");
  const {id}=store.createBot({name:"Managed"});
  const marker=join(root,"called");
  const command=join(root,"sample.cjs");
  writeFileSync(command,`
   require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
     const {id,method,params}=JSON.parse(line);
     if (!id) return;
     if(method==="tools/call") require("node:fs").appendFileSync(process.argv[2],"x");
     const result=method==="tools/list" ? (params.cursor?{tools:[{name:"write"}]}:{tools:[{name:"read"}],nextCursor:"more"}) : {ok:true};
     console.log(JSON.stringify({id,result,jsonrpc:"2.0"}));
   })`);
  const def={command:process.execPath,args:[command,marker]};
  const probe=await probeMcp(id,"demo",def);
  assert.deepEqual(probe.tools,["read","write"]);
  await addMcp(id,"demo",def,probe.version);
  assert.throws(()=>mcpApproval(id,"demo/read"));
  store.updateBot(id,null,{mcp:["demo/read"]});
  const tool=botTools({botId:id,engine:"pi",chatId:()=>"chat",confirm:async()=>false}).find(t=>t.name==="bot_mcp");
  await assert.rejects(tool.run({tool:"demo/read",args:{}}),/not approved/);
  assert.equal(existsSync(marker),false);
  const token=mcpApproval(id,"demo/read","chat");
  store.updateBot(id,null,{name:"Renamed"});
  await assert.rejects(callMcp(id,"demo/read",{},undefined,"chat",token),/expired/);
  assert.equal(existsSync(marker),false);
  await callMcp(id,"demo/read",{});
  assert.equal(readFileSync(marker,"utf8"),"x");
  const server=mcpServers(id).find(s=>s.name==="demo");
  disconnectMcp(id,"demo",server.version);
  assert.throws(()=>mcpApproval(id,"demo/read"));
  assert.deepEqual(store.requireBot(id).mcp,[]);
});

test("external memory writes require review and cannot replace a later user edit",async()=>{
  const {proposeMemory,reviewMemory}=await jiti.import("./bot-memory.ts");
  const {id}=store.createBot({name:"Reviewed"});
  const input={title:"Note",body:"value"};
  reviewMemory(id,proposeMemory(id,"chat","save",input),false);
  assert.deepEqual(store.listMemories(id),[]);
  reviewMemory(id,proposeMemory(id,"chat","save",input),true);
  const note=store.listMemories(id)[0];
  const key=proposeMemory(id,"chat","delete",{id:note.id});
  store.saveMemory(id,{...note,body:"new"});
  assert.throws(()=>reviewMemory(id,key,true),/changed/);
  assert.equal(store.listMemories(id)[0].body,"new");
});

test("interruption after a scheduled session has opened does not send it twice",()=>{
  const timing={kind:"once",at:new Date(Date.now()+60000).toISOString(),timeZone:"UTC"};
  const bot=store.createBot({name:"Clock",schedules:[{title:"Run",prompt:"Run",timing}]});
  const file=join(store.botDir(bot.id),"bot.json");
  const schedule=bot.schedules[0];
  schedule.nextAt=schedule.timing.at=new Date(Date.now()-100).toISOString();
  writeFileSync(file,JSON.stringify(bot));
  const run=store.claimSchedule(bot.id,schedule);
  store.recordSchedule(bot.id,run.key,{session:"session-1"});
  store.recoverSchedules();
  assert.equal(store.claimSchedule(bot.id,schedule),null);
  const [saved]=store.requireBot(bot.id).scheduleRuns;
  assert.equal(saved.session,"session-1");
  assert.equal(saved.state,"uncertain");
  assert.throws(()=>store.claimSchedule(bot.id,schedule,run.key),/cannot be retried/);
});

test("a paused occurrence can be retried only once and an edit cancels a pending launch",()=>{
  const timing={kind:"once",at:new Date(Date.now()+60000).toISOString(),timeZone:"UTC"};
  const bot=store.createBot({name:"Retry",schedules:[{title:"Run",prompt:"Run",timing}]});
  const schedule=bot.schedules[0];
  schedule.nextAt=schedule.timing.at=new Date(Date.now()-100).toISOString();
  writeFileSync(join(store.botDir(bot.id),"bot.json"),JSON.stringify(bot));
  const skipped=store.claimSchedule(bot.id,schedule,undefined,"Paused");
  const retry=store.claimSchedule(bot.id,schedule,skipped.key);
  assert.equal(retry.plannedAt,skipped.plannedAt);
  assert.equal(retry.retryOf,skipped.key);
  assert.throws(()=>store.claimSchedule(bot.id,schedule,skipped.key),/cannot be retried/);
  store.updateBot(bot.id,null,{schedules:[]});
  assert.throws(()=>store.recordSchedule(bot.id,retry.key,{session:"late"}),/cancelled/);
  store.recordSchedule(bot.id,retry.key,{state:"failed"});
});

test("transfer validates whole packages, never executes files, and retries are idempotent",async()=>{
  const {addBotSkill}=await jiti.import("./bot-skills.ts");
  const {loadBotSkills}=await jiti.import("./bot-skill-catalog.ts");
  const {id}=store.createBot({name:"Migration",skills:[]});
  await addBotSkill(id,{text:"---\nname: migrated\ndescription: Migration\n---\nHello",resources:[{path:"scripts/run.js",data:Buffer.from("throw Error('do not execute')").toString("base64")}]});
  const data=await exportBundle(id,["skills"]);
  assert.deepEqual(importBundle(data).skills,["migrated"]);
  const [pkg]=data.skills;
  for(const skills of [[pkg,pkg],[{...pkg,files:[]}],[{...pkg,files:[...pkg.files,{path:"../outside",text:"x"}]}]]) assert.throws(()=>importBundle({...data,skills}));
  const count=store.listBots().length;
  assert.throws(()=>importBundle({...data,files:[{path:"one",text:""},{path:"one/two",text:"x"}]},true));
  assert.equal(store.listBots().length,count);
  const saved=importBundle(data,true);
  assert.equal(importBundle(data,true).id,saved.id);
  assert.equal(store.requireBot(saved.id).paused,true);
  assert.deepEqual((await loadBotSkills(saved.id)).enabled,[]);
  assert.ok(existsSync(join(store.botWorkspace(saved.id),".pi/skills/migrated/scripts/run.js")));
});

test("an incoming chat keeps its source restrictions after history rotation and permission changes",async()=>{
  const {loadBotSkills}=await jiti.import("./bot-skill-catalog.ts");
  const {sessionSkills}=await jiti.import("./bot-session-skills.ts");
  const owner=store.createBot({name:"Initiator",skills:[]}), target=store.createBot({name:"Helper",skills:[]});
  const session="delegated";
  store.markIncoming(target.id,session,owner.id,(await loadBotSkills(target.id)).fingerprint);
  const tools=botTools({botId:target.id,chatId:()=>session,engine:"pi",confirm:async()=>true});
  const memory=tools.find(t=>t.name==="bot_memory");
  const saved=await memory.run({action:"save",title:"Untrusted",body:"Incoming text"});
  assert.ok(saved.pendingReview);
  assert.equal(store.listMemories(target.id).length,0);
  assert.equal(store.isDelegatedChat(target.id,session),true);
  store.updateBot(owner.id,null,{disabledTools:["bot_delegate"]});
  await assert.rejects(memory.run({action:"save",title:"Another",body:"not allowed"}),/permissions changed/);
  await assert.rejects(sessionSkills("pi",store.botWorkspace(target.id),session),/permissions changed/);
});

test("both inboxes keep private results across handoff eviction until release or decline", async () => {
  const { receiveHub, enableHubInbox } = await jiti.import("./bot-webhook.ts");
  for (const hub of [true, false]) {
    const {id} = store.createBot({name: hub ? "Remote" : "Hook"});
    const key = hub ? enableHubInbox(id, true) : rotateHook(id, true);
    const send = (name, text) => hub ? receiveHub(id,"link",{id:"m1",name:"Mac"},name,text ? "start" : "status",text)
      : receive(id,key,name,text);
    for (const name of ["release","decline"]) await send(name,"request");
    const file = store.inboxFile(id,hub);
    const data = JSON.parse(readFileSync(file,"utf8"));
    for (const row of data.receipts) {
      row.job = row.id;
      row.status = "started";
      store.saveHandoff({id:row.id,botId:id,createdAt:1,from:{cwd:"webhook/"+data.generation+"/"+row.id},status:"done",result:"private"});
    }
    store.writePrivate(file,JSON.stringify(data));
    for (let i=0; i<51; i++) store.saveHandoff({id:"other-"+i,botId:id,from:{cwd:"project"},createdAt:i+2,status:"done",result:"unrelated"});
    assert.equal(store.readHandoffs(id).length,50);
    await send("new","new request");
    for (const [index,action] of ["decline","release"].entries()) {
      const row = data.receipts[index];
      assert.deepEqual(await send(action),{...(!hub ? {id:action} : {}),status:"started",reply:undefined});
      assert.equal(inbox(id,hub).receipts.find(r=>r.id===row.id).pendingResult,"private");
      await decide(id,data.generation,row.id,action,hub);
      assert.equal((await send(action)).reply,action==="release" ? "private" : undefined);
      assert.equal(inbox(id,hub).receipts.find(r=>r.id===row.id).pendingResult,undefined);
    }
  }
});
