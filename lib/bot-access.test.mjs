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
  await assert.rejects(skillText(a.id,skill.name,undefined,skill.version),/version/);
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
    const {skills,skillRefs}=store.requireBot(id);
    const connecting=check();
    store.updateBot(id,null,{skills:[]});
    assert.equal((await connecting).enabled.length,0);
    assert.equal((await check()).enabled.length,0);
    store.updateBot(id,null,{skills,skillRefs});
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
     const result=method==="tools/list" ? (params.cursor?{tools:[{name:"write"}]}:{tools:[{name:"read",description:"Lookup",inputSchema:{type:"object",properties:{path:{type:"string"}}}}],nextCursor:"more"}) : {ok:true};
     console.log(JSON.stringify({id,result,jsonrpc:"2.0"}));
   })`);
  const def={command:process.execPath,args:[command,marker]};
  const probe=await probeMcp(id,"demo",def);
  assert.deepEqual(probe.tools,["read","write"]);
  await addMcp(id,"demo",def,probe.version);
  assert.throws(()=>mcpApproval(id,"demo/read"));
  store.updateBot(id,null,{mcp:["demo/read"]});
  const tool=botTools({botId:id,engine:"pi",chatId:()=>"chat",confirm:async()=>false}).find(t=>t.name==="bot_mcp");
  const info=await tool.run({tool:"demo/read",describe:true});
  assert.equal(info.inputSchema.properties.path.type,"string");
  await assert.rejects(tool.run({tool:"demo/write",describe:true}));
  await assert.rejects(tool.run({tool:"demo/read",args:{}}),/not approved/);
  assert.equal(existsSync(marker),false);
  const token=mcpApproval(id,"demo/read","chat");
  store.updateBot(id,null,{name:"Renamed"});
  await assert.rejects(callMcp(id,"demo/read",{},undefined,"chat",token),/expired/);
  assert.equal(existsSync(marker),false);
  await callMcp(id,"demo/read",{});
  assert.equal(readFileSync(marker,"utf8"),"x");
  writeFileSync(command,readFileSync(command,"utf8").replace("Lookup","New operation"));
  await assert.rejects(callMcp(id,"demo/read",{}),/definition changed/);
  assert.equal(readFileSync(marker,"utf8"),"x");
  const server=mcpServers(id).find(s=>s.name==="demo");
  const {trustedMcpCall}=await jiti.import("./bot-mcp.ts");
  const current=store.updateBot(id,null,{schedules:[{title:"Rotation",prompt:"test",timing:{kind:"interval",minutes:15,timeZone:"UTC"}}]});
  store.setTrustedTool(current,"demo/read",server.version,true);
  for(let i=0;i<=100;i++){
    const run=store.claimSchedule(id,store.requireBot(id).schedules[0]);
    store.recordSchedule(id,run.key,{session:"scheduled-"+i,state:"started"});
  }
  assert.ok(!store.requireBot(id).scheduleRuns.some(r=>r.session==="scheduled-0"));
  assert.equal(trustedMcpCall(id,"demo/read","scheduled-0"),false);
  assert.equal(trustedMcpCall(id,"demo/read","chat"),true);
  disconnectMcp(id,"demo",server.version);
  assert.throws(()=>mcpApproval(id,"demo/read"));
  assert.deepEqual(store.requireBot(id).mcp,[]);
});

test("external memory writes require review and cannot replace a later user edit",async()=>{
  const {proposeMemory,reviewMemory}=await jiti.import("./bot-memory.ts");
  const {id}=store.createBot({name:"Reviewed"});
  const input={title:"Note",body:"value"};
  await reviewMemory(id,proposeMemory(id,"chat","save",input),false);
  assert.deepEqual(store.listMemories(id),[]);
  await reviewMemory(id,proposeMemory(id,"chat","save",input),true);
  const note=store.listMemories(id)[0];
  const key=proposeMemory(id,"chat","delete",{id:note.id});
  store.saveMemory(id,{...note,body:"new"});
  await assert.rejects(()=>reviewMemory(id,key,true),/changed/);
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

test("review a revision from a chat, reject stale edits, undo only the exact applied version",async()=>{
  const {reviewMemory,undoRevision,memoryProposals}=await jiti.import("./bot-memory.ts");
  const {packageVersion}=await jiti.import("./bot-skill-catalog.ts");
  const {id}=store.createBot({name:"Proposals",skills:["demo"]});
  const folder=join(store.botWorkspace(id),".pi","skills","demo"),file=join(folder,"SKILL.md");
  mkdirSync(folder,{recursive:true});
  const text="---\nname: demo\ndescription: example\n---\nFirst\n";
  writeFileSync(file,text);
  const tools=botTools({engine:"pi",botId:id,chatId:()=>"chat",confirm:async()=>true});
  const run=(name,input)=>tools.find(t=>t.name===name).run(input);
  const draft=()=>run("bot_skill",{name:"demo",version:packageVersion(file),proposal:"Second"});
  const {pendingReview:key}=await draft();
  assert.equal(memoryProposals(id)[0].session,"chat");
  assert.equal(readFileSync(file,"utf8"),text);
  await reviewMemory(id,key,true);
  assert.match(readFileSync(file,"utf8"),/Second/);
  undoRevision(id,key);
  assert.equal(readFileSync(file,"utf8"),text);
  const disabled=(await draft()).pendingReview;
  store.updateBot(id,null,{skills:[]});
  await assert.rejects(()=>reviewMemory(id,disabled,true),/enabled/);
  assert.equal(readFileSync(file,"utf8"),text);
  await reviewMemory(id,disabled,false);
  store.updateBot(id,null,{skills:["demo"]});
  const stale=(await draft()).pendingReview;
  writeFileSync(file,text+"Other");
  await assert.rejects(()=>reviewMemory(id,stale,true));
  await reviewMemory(id,stale,false);
  const change=(await run("bot_memory",{action:"save",title:"How",body:"A",propose:true})).pendingReview;
  assert.equal(store.listMemories(id).length,0);
  await reviewMemory(id,change,true);
  undoRevision(id,change);
  assert.equal(store.listMemories(id).length,0);
});

test("only published turns of the same sender and thread continue, attachments stay on their own receipt",async()=>{
  const {channelPrompt}=await jiti.import("./bot-webhook.ts");
  const {id}=store.createBot({name:"Channels"});
  const key=rotateHook(id,true);
  const a={channel:"telegram",account:"my-bot",user:"one",thread:"room"};
  const b={...a,user:"two"};
  receive(id,key,"same","alpha",a,{name:"sample.json",text:"secret attachment"});
  receive(id,key,"same","beta",b);
  assert.throws(()=>receive(id,key,"same","replace",a));
  assert.throws(()=>receive(id,key,"bad","alpha",a,{name:"../a.txt",text:"abc"}));
  const data=inbox(id);
  const [other,first]=data.receipts;
  assert.notEqual(first.id,other.id);
  assert.match(channelPrompt(data,first),/secret attachment/);
  assert.throws(()=>receive(id,key,first.id));
  first.status="replied";first.reply="published";
  assert.doesNotMatch(channelPrompt(data,other),/published|secret attachment/);
  const follow={id:"follow",source:a,text:"again"};
  assert.match(channelPrompt(data,follow),/published/);
  assert.doesNotMatch(channelPrompt(data,follow),/secret attachment/);
  assert.doesNotMatch(channelPrompt(data,{...follow,source:{...a,thread:"room2"}}),/published/);
  first.status="started";
  assert.throws(()=>channelPrompt(data,follow));
  rotateHook(id,false);
  assert.throws(()=>receive(id,key,"same",undefined,a));
});

test("delegation stops cycles and releases only a complete group to the originating chat",async()=>{
 const {handOver}=await jiti.import("./bot-chats.ts");
 const owner=store.createBot({name:"Coordinator",skills:[]});
 const first=store.createBot({name:"Editor",skills:[]});
 const next=store.createBot({name:"Test",skills:[]});
 const from={sessionId:"original",engine:"pi",title:"Release",cwd:store.botWorkspace(owner.id)};
 await assert.rejects(()=>handOver(owner.id,"cycle",from,()=>{}),/repeated target/);
 await assert.rejects(()=>handOver(first.id,"cycle",from,()=>{},[first.id,next.id]),/repeated target/);
 await assert.rejects(()=>handOver(next.id,"limit",from,()=>{},["one","two","three","four"]),/hop/);
 const job={id:"h-edit",botId:first.id,delegatedBy:owner.id,goal:"ship",from,createdAt:2,status:"done",result:"updated"};
 store.saveHandoff(job);
 const pending={...job,id:"h-tests",botId:next.id,status:"running",result:"private"};
 store.saveHandoff(pending);
 const results=(chat,engine="pi")=>botTools({engine,botId:owner.id,chatId:()=>chat,confirm:async()=>false})
  .find(t=>t.name==="bot_delegate").run({action:"results",goal:"ship"});
 assert.deepEqual(await results("original"),{done:1,total:2,failed:0,summary:undefined});
 await assert.rejects(()=>results("other"),/Unknown goal/);
 await assert.rejects(()=>results("original","codex"),/Unknown goal/);
 store.saveHandoff({...pending,status:"done",result:"verified"});
 const result=await results("original");
 assert.equal(result.done,2);
 assert.match(result.summary,/updated/);
 assert.match(result.summary,/verified/);
 assert.doesNotMatch(result.summary,/private/);
});

test("only the current reviewing chat can record findings and it cannot interrupt or restart stale work", async()=>{
  const {trackBotReports}=await jiti.import("./bot-triage.ts");
  const {memoryProposals}=await jiti.import("./bot-memory.ts");
  const {id:botId}=store.createBot({name:"Progress"});
  const id="w-01234567",chatId="lead";
  const tools=botTools({engine:"pi",botId,chatId:()=>chatId,confirm:async()=>true});
  const run=(name,input)=>tools.find(t=>t.name===name).run(input);
  const record=()=>run("bot_work",{id,observedAt:12,note:"Waiting for a build."});
  store.addWork({id,botId,chatId,engine:"pi",title:"Example",status:"running",runAt:1,reportPending:true,inspection:{at:12,turn:1,reason:"late"}});
  await assert.rejects(record,/no longer active/);
  const release=trackBotReports([{sessionId:chatId,taskId:id,reasons:["inspection 12"]}],()=>{});
  try {
    await record();
    assert.equal(store.readWorks(botId)[0].assessment.text,"Waiting for a build.");
    await assert.rejects(run("bot_send_work",{id,message:"Stop",interrupt:true}),/non-interrupting/);
    await assert.rejects(run("bot_stop_work",{id}),/cannot stop/);
    store.patchWork(botId,id,{status:"done",endedAt:13});
    await assert.rejects(record,/no longer active/);
    await assert.rejects(run("bot_send_work",{id,message:"Go on"}),/out of date/);
    const propose=()=>run("bot_memory",{action:"save",title:"Build",body:"Check the logs first."});
    assert.ok((await propose()).undo);
    assert.equal(memoryProposals(botId).length,0);
    assert.equal(store.listMemories(botId).length,1);
  } finally {release();}
});

test("memory reads page through summaries, keep provenance and undo a direct chat write on every engine", async () => {
  const {undoRevision, memoryChanges} = await jiti.import("./bot-memory.ts");
  for (const engine of ["pi","claude","codex"]) {
    const {id} = store.createBot({name:"Notes "+engine});
    const tool = botTools({botId:id,engine,chatId:()=>"owner"}).find(t=>t.name==="bot_memory");
    const save = input => tool.run({action:"save",...input});
    const first = await save({title:"Build Command",body:"Run tests with pnpm",summary:"Build guide"});
    const note = (await tool.run({action:"read",id:first.saved})).memory;
    assert.equal(note.summary,"Build guide");
    assert.equal(note.source.engine,engine);
    assert.equal(note.source.session,"owner");
    assert.ok(note.createdAt);
    assert.equal(memoryChanges(id)[0].key,first.undo);
    await assert.rejects(save({title:"  buiLD    command  ",body:"other"}),/already exists/);
    await assert.rejects(save({title:"Token",body:"Authorization: Bearer "+"a".repeat(30)}),/credentials/);
    const second = await save({title:"Publish",body:"pnpm publish"});
    const page = await tool.run({action:"list",limit:1,query:"pnpm"});
    assert.equal(page.nextOffset,1);
    assert.equal(page.total,2);
    assert.equal(page.memories[0].body,undefined);
    assert.equal((await tool.run({action:"list",offset:1,limit:1})).nextOffset,undefined);
    await assert.rejects(tool.run({action:"list",limit:500}));
    undoRevision(id,second.undo);
    const changed=await save({id:first.saved,version:(await tool.run({action:"read",id:first.saved})).version,title:"Build Command",body:"New command",summary:"New summary"});
    assert.throws(()=>undoRevision(id,first.undo),/changed/);
    undoRevision(id,changed.undo);
    assert.equal(store.listMemories(id)[0].summary,note.summary);
    assert.equal(store.listMemories(id)[0].createdAt,note.createdAt);
  }
});

test("legacy memory remains readable and a full layer asks for consolidation without evicting valid notes",async()=>{
  const {id}=store.createBot({name:"Full notes"});
  const {BOT_LIMITS}=await jiti.import("./bot-types.ts");
  for(let i=0;i<BOT_LIMITS.memories;i++)
    writeFileSync(join(store.botDir(id),"memory","m-"+i.toString(16).padStart(8,"0")+".md"),"# Entry "+i+"\n\nOld text\n");
  assert.throws(()=>store.saveMemory(id,{title:"Extra"}),/merge duplicates/);
  const notes=store.listMemories(id);
  assert.equal(notes.length,BOT_LIMITS.memories);
  assert.equal(notes[0].body,"Old text");
  const {reviewQueue,reviewMemory,proposeMemory}=await jiti.import("./bot-memory.ts");
  const pending=()=>proposeMemory(id,"owner","save",{title:"Extra",body:"Keep this"});
  const key=pending();
  assert.equal(pending(),key);
  assert.ok(reviewQueue(id)[0].waitingForSpace);
  await assert.rejects(reviewMemory(id,key,true),/merge duplicates/);
  store.deleteMemory(id,notes[1].id);
  assert.equal(reviewQueue(id)[0].waitingForSpace,undefined);
  await reviewMemory(id,key,true);
  assert.equal(reviewQueue(id).length,0);
  assert.ok(store.listMemories(id).some(n=>n.title==="Extra"));
  store.saveMemory(id,{...notes[0],body:"Verified"});
  assert.equal(store.listMemories(id).length,BOT_LIMITS.memories);
});

test("explicit project proposals require approval and recheck the original grant and value",async()=>{
  const p=grant("shared-notes");
  const {id}=store.createBot({name:"Project reviewer",grants:[p]});
  const {reviewMemory,undoRevision,sharedNotes}=await jiti.import("./bot-memory.ts");
  const tool=botTools({botId:id,engine:"pi",chatId:()=>"owner"}).find(t=>t.name==="bot_memory");
  const propose=async fields=>(await tool.run({action:"save",title:"Build",body:"Run checks",propose:true,project:p.projectRoot,...fields})).pendingReview;
  const key=await propose();
  assert.deepEqual(sharedNotes(id,p.projectRoot),[]);
  await reviewMemory(id,key,true);
  assert.equal(sharedNotes(id,p.projectRoot)[0].body,"Run checks");
  undoRevision(id,key);
  assert.deepEqual(sharedNotes(id,p.projectRoot),[]);
  const stale=await propose();
  setNote(id,p.projectRoot,"Build","Newer");
  await assert.rejects(reviewMemory(id,stale,true),/exists/);
  assert.equal(sharedNotes(id,p.projectRoot)[0].body,"Newer");
  const pending=await propose({title:"Another"});
  store.updateBot(id,null,{grants:[]});
  await assert.rejects(reviewMemory(id,pending,true),/granted/);
});

test("a delayed thread keeps receipt order, other senders can proceed and failed requests do not block",async()=>{
  const {channelPrompt}=await jiti.import("./bot-webhook.ts");
  const source={channel:"webhook",account:"sample",user:"first",thread:"build"};
  const a={source,id:"1",text:"A",status:"pending"};
  const b={...a,id:"2",text:"B"};
  const c={...a,id:"3",text:"C",source:{...source,user:"another"}};
  const data={receipts:[c,b,a]};
  assert.throws(()=>channelPrompt(data,b),/earlier/);
  assert.match(channelPrompt(data,c),/Current request: C/);
  a.status="failed";
  assert.match(channelPrompt(data,b),/Current request: B/);
});

test("a scheduled parent stays active while its children run or await reporting",async()=>{
  const {scheduleActive}=await jiti.import("./bots.ts");
  const bot=store.createBot({name:"Overlap",schedules:[{title:"Task",prompt:"test",timing:{kind:"interval",minutes:30,timeZone:"UTC"}}]});
  const schedule=bot.schedules[0];
  const run=store.claimSchedule(bot.id,schedule);
  assert.ok(scheduleActive(bot.id,schedule.id));
  store.recordSchedule(bot.id,run.key,{state:"started",session:"parent"});
  store.addWork({id:"work",botId:bot.id,chatId:"parent",status:"running"});
  assert.ok(scheduleActive(bot.id,schedule.id));
  assert.equal(scheduleActive(bot.id,"different"),false);
  store.patchWork(bot.id,"work",{status:"done",reportPending:true});
  assert.ok(scheduleActive(bot.id,schedule.id));
  store.patchWork(bot.id,"work",{reportPending:undefined});
  const target=store.createBot({name:"Helper"});
  for(const recipient of [target.id,bot.id]){
    const job={id:"delegate",botId:recipient,delegatedBy:bot.id,status:"running",createdAt:Date.now(),
      from:{sessionId:"parent",engine:run.engine,cwd:store.botWorkspace(bot.id)},
      ...(recipient===bot.id ? {remote:{machine:{id:"m",name:"peer"}}} : {})};
    store.saveHandoff(job);
    assert.ok(scheduleActive(bot.id,schedule.id));
    store.saveHandoff({...job,status:"done"});
    assert.equal(scheduleActive(bot.id,schedule.id),false);
  }
  assert.equal(scheduleActive(bot.id,schedule.id),false);
});

test("stale shared note editors cannot replace a newer version or erase by reusing an old title",()=>{
  const {id}=store.createBot({name:"Shared editor"});
  setNote(id,undefined,"Test first","One",{},null);
  const first=effectiveNotes(id).find(n=>n.title==="Test first");
  setNote(id,undefined,first.title,"Two",{},first.updatedAt);
  assert.throws(()=>setNote(id,undefined,first.title,"",{},first.updatedAt),/changed/);
  assert.throws(()=>setNote(id,undefined,first.title,"stale",{},null),/changed/);
  assert.equal(effectiveNotes(id).find(n=>n.title===first.title).body,"Two");
  setNote(id,undefined,first.title,"");
});

test("private checks bind the observed revision, exclude stale facts and preserve the original note", async () => {
  const { botNote } = await jiti.import("./bot-tools.ts");
  for (const engine of ["pi", "codex", "claude"]) {
    const {id} = store.createBot({ name:"Check " + engine });
    const note = store.saveMemory(id, {title:"Old deployment",body:"use-the-old-branch"});
    const run = input => botTools({botId:id,engine,chatId:()=>"owner"}).find(t=>t.name==="bot_memory").run(input);
    const read = () => run({action:"read",id:note.id});
    const {version} = await read();
    const input = {action:"verify", id:note.id, version, verdict:"stale", evidence:"Deployment config now references main."};
    await assert.rejects(run({...input,evidence:" "}),/evidence/);
    await assert.rejects(run({...input,evidence:"password=123456789"}),/credentials/);
    const result = await run(input);
    assert.equal(result.health.stale,1);
    assert.equal(result.check.engine,engine);
    assert.equal((await read()).memory.updatedAt,note.updatedAt);
    assert.equal((await read()).memory.check.evidence,input.evidence);
    assert.equal((await run({action:"list"})).memories[0].check,"stale");
    assert.doesNotMatch(botNote(id),/use-the-old-branch/);
    assert.deepEqual(effectiveNotes(id).filter(n=>n.scope==="bot"),[]);
    assert.deepEqual((await exportBundle(id,["memory"])).memories,[]);
    await assert.rejects(run({...input,verdict:"verified"}),/changed/);
    const current = (await read()).version;
    assert.equal((await run({...input,version:current,verdict:"verified",evidence:"Rechecked config after rollback."})).health.verified,1);
    assert.match(botNote(id),/use-the-old-branch/);
    const previous = (await read()).version;
    store.saveMemory(id,{...note,body:"Use main"});
    assert.equal((await read()).memory.check,undefined);
    await assert.rejects(run({...input,version:previous}),/changed/);
  }
});

test("incoming chats cannot mark private facts stale and damaged verification records never enable a fact",async()=>{
  const {id}=store.createBot({name:"Owner only"});
  const note=store.saveMemory(id,{title:"Target",body:"preview"});
  store.markIncoming(id,"incoming");
  const run=(session,input)=>botTools({botId:id,engine:"pi",chatId:()=>session}).find(t=>t.name==="bot_memory").run(input);
  const {version}=await run("owner",{action:"read",id:note.id});
  const input={action:"verify",id:note.id,version,verdict:"stale",evidence:"Observed a different target."};
  await assert.rejects(run("incoming",input),/owner chat/);
  assert.equal(effectiveNotes(id).filter(n=>n.scope==="bot").length,1);
  const file=join(store.botDir(id),"memory-checks.json");
  writeFileSync(file,"{");
  assert.equal((await run("owner",{action:"list"})).health.state,"unavailable");
  assert.equal(effectiveNotes(id).filter(n=>n.scope==="bot").length,0);
  await assert.rejects(run("owner",input),/changed/);
  assert.equal(readFileSync(file,"utf8"),"{");
});

test("a full layer distinguishes checks remaining, stale entries, and no safe space to reclaim",async()=>{
  const {memoryHealth, BOT_LIMITS}=await jiti.import("./bot-types.ts");
  const notes=Array.from({length:BOT_LIMITS.memories},(_,i)=>({id:"n"+i,title:"Entry "+i,body:"Text",updatedAt:1}));
  assert.equal(memoryHealth(notes).state,"check");
  for (const n of notes) n.check={state:"verified"};
  assert.equal(memoryHealth(notes).state,"blocked");
  notes[0].check.state="stale";
  assert.equal(memoryHealth(notes).state,"review");
  notes.shift();
  assert.equal(memoryHealth(notes).available,1);
});

test("a lost approval survives process exit as an unread reminder, never an authorization", async () => {
  const { spawnSync } = await import("node:child_process");
  const { botInbox, chatActivity } = await jiti.import("./bot-activity.ts");
  const { answerBotQuestion } = await jiti.import("./bot-agents.ts");
  const {id} = store.createBot({name:"Restart approval"});
  const file=join(store.botDir(id),"pending-requests.json");
  const child=spawnSync(process.execPath,["--input-type=module","-e",`
    import {createJiti} from "jiti";
    const jiti=createJiti(import.meta.url,{tsconfigPaths:true});
    const store=await jiti.import("./lib/bot-store.ts");
    const caller={botId:process.env.TEST_CHAT_BOT,engine:"claude",chatId:()=>"source"};
    void store.trackBotRequest(caller,"merge","Review shop",()=>new Promise(()=>{}));
    process.exit(store.interruptedRequests(caller.botId).length ? 2 : 0);
  `],{encoding:"utf8",env:{...process.env,TEST_CHAT_BOT:id},timeout:20000});
  assert.equal(child.status,0,child.stderr);
  assert.doesNotMatch(readFileSync(file,"utf8"),/sensitive text|private-version|options/);
  const view=store.botView(store.requireBot(id));
  const [expired]=view.interruptedRequests;
  assert.equal(expired.kind,"merge");
  assert.equal(botInbox([view])[0].group,"unread");
  assert.equal(chatActivity(view,"source","pi").interruptedRequests.length,0);
  assert.equal(chatActivity(view,"source","claude").interruptedRequests[0].id,expired.id);
  assert.throws(()=>answerBotQuestion(id,expired.id,"merge","private-version"),/no longer open/);
  store.dismissInterruptedRequest(id,expired.id);
  assert.deepEqual(store.interruptedRequests(id),[]);
  const caller={botId:id,engine:"codex",chatId:()=>"live"};
  await assert.rejects(store.trackBotRequest(caller,"tool","preview",async()=>{
    const [live]=JSON.parse(readFileSync(file,"utf8"));
    store.dismissInterruptedRequest(id,live.id);
    assert.equal(JSON.parse(readFileSync(file,"utf8")).length,1);
    throw new Error("cancelled");
  }),/cancelled/);
  assert.deepEqual(JSON.parse(readFileSync(file,"utf8")),[]);
});

test("remote MCP OAuth pins its issuer, protects credentials and scopes reusable consent to the owner and definition",async t=>{
  const {createServer}=await import("node:http");
  const {probeMcp,addMcp,mcpServers,changeMcpTrust,disconnectMcp}=await jiti.import("./bot-mcp.ts");
  let calls=0, tokens=0, changed=false, origin="", trace=[];
  const server=createServer(async(req,res)=>{
    let text="";
    for await(const chunk of req) text+=chunk;
    trace.push([req.method,req.url]);
    const json=(data,status=200)=>{res.writeHead(status,{"content-type":"application/json"}); res.end(JSON.stringify(data));};
    if(req.url==="/.well-known/oauth-protected-resource/mcp") return json({resource:origin+"/mcp",authorization_servers:[origin]});
    if(req.url==="/.well-known/oauth-authorization-server") return json({issuer:origin,authorization_endpoint:origin+"/authorize",response_types_supported:["code"],token_endpoint:origin+"/token",grant_types_supported:["client_credentials"],token_endpoint_auth_methods_supported:["client_secret_basic"]});
    if(req.url==="/token"){
      if(!req.headers.authorization?.startsWith("Basic ") || !text.includes("client_credentials")) return json({},400);
      tokens++;
      return json({access_token:"fixture-access",token_type:"Bearer",expires_in:300});
    }
    if(req.url!=="/mcp") return json({},404);
    if(req.headers.authorization!=="Bearer fixture-access"){
      res.setHeader("www-authenticate",'Bearer resource_metadata="'+origin+'/.well-known/oauth-protected-resource/mcp"');
      return json({},401);
    }
    if(req.method!=="POST") return json({},405);
    const {method,id}=JSON.parse(text);
    if(!id && id!==0){res.writeHead(202);res.end();return;}
    if(method==="tools/call") calls++;
    const result=method==="initialize" ? {protocolVersion:"2025-06-18",serverInfo:{name:"sample",version:"1"},capabilities:{tools:{}}}
      : method==="tools/list" ? {tools:[{name:"lookup",description:changed?"Changed":"Search",inputSchema:{type:"object",properties:{}}}]}
      : {content:[{type:"text",text:"found"}]};
    json({jsonrpc:"2.0",id,result});
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  origin="http://127.0.0.1:"+server.address().port;
  const {id}=store.createBot({name:"Remote tools"});
  const serverName="catalog",key="catalog/lookup";
  const def={url:origin+"/mcp",oauth:{expectedIssuer:origin,clientId:"sample",clientSecret:"fixture-secret"}};
  await assert.rejects(probeMcp(id,serverName,{url:"http://example.com/mcp"}),/HTTPS/);
  await assert.rejects(probeMcp(id,serverName,{...def,oauth:{...def.oauth,expectedIssuer:origin+"/other"}}));
  assert.equal(tokens,0);
  const probe=await probeMcp(id,serverName,def).catch(e=>{console.error(trace);throw e;});
  await addMcp(id,serverName,def,probe.version);
  assert.doesNotMatch(JSON.stringify(mcpServers(id)),/fixture-secret|fixture-access/);
  const cfg=mcpServers(id).find(s=>s.name===serverName);
  const trust=allow=>changeMcpTrust(id,key,cfg.version,store.requireBot(id).revision,allow);
  const call=(chat,engine="pi")=>botTools({botId:id,engine,chatId:()=>chat,confirm:async()=>false})
    .find(t=>t.name==="bot_mcp").run({tool:key,args:{}});
  store.updateBot(id,null,{mcp:[key]});
  await assert.rejects(call("a"),/not approved/);
  trust(true);
  assert.equal((await call("a")).content[0].text,"found");
  await call("b","codex");
  store.markIncoming(id,"external");
  await assert.rejects(call("external"),/not approved/);
  trust(false);
  await assert.rejects(call("b"),/not approved/);
  trust(true);
  changed=true;
  await assert.rejects(call("a"),/definition changed/);
  assert.equal(calls,2);
  store.updateBot(id,null,{mcp:[]});
  store.updateBot(id,null,{mcp:[key]});
  await assert.rejects(call("a"),/not approved/);
  disconnectMcp(id,serverName,cfg.version);
});

test("upstream revocation reaches every nested permission receipt",()=>{
  const [a,b,c]=["Sender","Middle","Last"].map(name=>store.createBot({name}).id);
  store.markIncoming(b,"middle",a);
  store.markIncoming(c,"last",b,undefined,"middle");
  assert.equal(store.incomingAccess(store.requireBot(c),"last").owner,b);
  store.updateBot(a,null,{disabledTools:["bot_delegate"]});
  assert.throws(()=>store.incomingAccess(store.requireBot(c),"last"),/permissions changed/);
});

test("what the user always allows in an incoming chat does not shut that chat out",async()=>{
  const {incomingAccess}=store;
  const project=grant("always-project");
  for (const from of [undefined,store.createBot({name:"Always sender"}).id]) {
    const {id}=store.createBot({name:"Always receiver"}), {loadBotSkills}=await jiti.import("./bot-skill-catalog.ts");
    const selection=(await loadBotSkills(id)).fingerprint;
    for (const chat of ["asks","other"]) store.markIncoming(id,chat,from,selection);
    const tools=botTools({botId:id,chatId:()=>"asks",engine:"codex",cwd:store.botWorkspace(id),choose:async()=>"always",confirm:async()=>true});
    const run=(name,input)=>tools.find(t=>t.name===name).run(input);
    const {work}=await run("bot_start_work",{project:project.projectRoot,title:"Look",task:"Look",access:"read"});
    assert.ok(work.id);
    assert.equal(store.requireBot(id).grants.length,1);
    assert.ok(incomingAccess(store.requireBot(id),"asks"));
    await run("bot_setup_project",{project:"always-project",checks:["true"]});
    assert.ok(incomingAccess(store.requireBot(id),"asks"));
    // Neither what other chats were reviewed for nor a change of the user's elsewhere is renewed by it.
    assert.throws(()=>incomingAccess(store.requireBot(id),"other"),/permissions changed/);
    store.updateBot(id,null,{approvals:"auto"});
    await assert.rejects(run("bot_setup_project",{project:"always-project",checks:[]}),/permissions changed/);
    assert.deepEqual(store.requireBot(id).grants[0].checks,["true"]);
  }
});

test("automatic consolidation applies evidence, rechecks versions, and can undo just the verdict",async()=>{
  const {id}=store.createBot({name:"Check proposals"});
  const note=store.saveMemory(id,{title:"Preview",body:"Use old target"});
  const {trackBotReports}=await jiti.import("./bot-triage.ts");
  const {reviewMemory,undoRevision}=await jiti.import("./bot-memory.ts");
  const run=botTools({botId:id,engine:"pi",chatId:()=>"auto"}).find(t=>t.name==="bot_memory").run;
  const read=()=>run({action:"read",id:note.id});
  const input={action:"verify",id:note.id,version:(await read()).version,verdict:"stale",evidence:"Config now says main"};
  const release=trackBotReports([{sessionId:"auto",taskId:"work",reasons:["memory 1"]}],()=>{});
  let key;
  try {
    key=(await run(input)).undo;
    assert.ok(key);
  } finally {release();}
  assert.equal((await read()).memory.check.state,"stale");
  undoRevision(id,key);
  assert.equal((await read()).version,input.version);
  const other=(await run({...input,propose:true})).pendingReview;
  await run({...input,verdict:"verified",evidence:"Rolled back"});
  await assert.rejects(reviewMemory(id,other,true),/changed/);
  assert.equal((await read()).memory.check.state,"verified");
});

test("an interrupted nested delegation fails its parent on recovery even when the parent is idle",async()=>{
  const {settleHandoffs,recoverHandoffs}=await jiti.import("./bot-chats.ts");
  const [a,b,c]=["Origin","Planner","Reporter"].map(name=>store.createBot({name}).id);
  const save=(from,botId,sessionId,chatId,id,parentId)=>{
    store.markIncoming(botId,chatId,from,undefined,parentId?sessionId:undefined);
    store.saveHandoff({id,botId,chatId,parentId,delegatedBy:from,status:"running",createdAt:Date.now(),engine:"pi",
      trail:parentId?[b,c]:[b],text:"Check",from:{sessionId,engine:"pi",cwd:store.botWorkspace(from),title:"Check"}});
  };
  save(a,b,"origin","middle","h-12345678");
  save(b,c,"middle","last","h-23456789","h-12345678");
  recoverHandoffs();
  assert.equal(store.readHandoffs(c)[0].status,"failed");
  await settleHandoffs(()=>{});
  assert.equal(store.readHandoffs(b)[0].status,"failed");
  assert.match(store.readHandoffs(b)[0].error,/nested/);
});

test("pending memory evidence survives task rotation and is released after review",async()=>{
  const {proposeMemory,reviewMemory}=await jiti.import("./bot-memory.ts");
  const {id}=store.createBot({name:"Memory evidence"});
  const task=i=>({id:"task-"+i,botId:id,status:"done",workspace:true,sessionId:"s-"+i,chatId:"owner"});
  store.addWork(task(0));
  const pending=proposeMemory(id,"s-0","save",{workId:"task-0",title:"Useful observation",body:"Remember this"});
  for (let i=1;i<=200;i++) store.addWork(task(i));
  assert.equal(store.readWorks(id).length,200);
  assert.equal(store.readWorks(id)[0].id,"task-0");
  await reviewMemory(id,pending,true);
  assert.equal(store.listMemories(id)[0].title,"Useful observation");
  store.addWork(task(201));
  assert.ok(!store.readWorks(id).some(w=>w.id==="task-0"));
  writeFileSync(store.memoryReviewFile(id),"{");
  store.addWork(task(202));
  assert.equal(store.readWorks(id).length,201);
});

test("long delegation results retain the parent and every sibling within the output limit",async()=>{
  const {handoffResult}=await jiti.import("./bot-chats.ts");
  const children=[{id:"first",result:"A".repeat(16000)},{id:"second",result:"B".repeat(16000)}];
  const result=handoffResult("Final decision",children);
  assert.ok(result.length<=16000);
  assert.match(result,/^Final decision/);
  assert.match(result,/\[first\] A+…/);
  assert.match(result,/\[second\] B+…/);
});

test("only internal learning can be reconciled by the model, including legacy saves",async()=>{
  const {id}=store.createBot({name:"Learning"});
  const {memoryProposals,proposeMemory,reviewQueue,memoryChanges,undoRevision}=await jiti.import("./bot-memory.ts");
  const {botNote}=await jiti.import("./bot-tools.ts");
  store.addWork({id:"w-legacy",botId:id,chatId:"owner",sessionId:"worker",status:"done",workspace:true,engine:"pi"});
  const explicit=proposeMemory(id,"owner","save",{title:"Earlier manual request",engine:"pi",body:"Only after approval"});
  const key=proposeMemory(id,"worker","save",{workId:"w-legacy",title:"Guide",engine:"pi",body:"Run checks"});
  const worker=proposeMemory(id,"worker","save",{title:"Earlier",engine:"pi",workId:"w-legacy",body:"Obsolete"});
  const old=memoryProposals(id);
  for(const row of old.slice(0,3)) delete row.handling;
  writeFileSync(store.memoryReviewFile(id),JSON.stringify(old));
  const human=proposeMemory(id,"owner","save",{title:"Manual",engine:"pi",body:"User decides"});
  store.markIncoming(id,"outside");
  const run=(session,input)=>botTools({botId:id,engine:"pi",chatId:()=>session}).find(t=>t.name==="bot_memory").run(input);
  assert.match(botNote(id,"","owner"),/2 条内部学习/);
  assert.doesNotMatch(botNote(id,"","outside"),/内部学习/);
  assert.deepEqual(memoryChanges(id).filter(n=>n.pending).map(n=>n.key),[explicit,human]);
  assert.equal(store.listMemories(id).length,0);
  assert.equal((await run("owner",{action:"candidates"})).total,2);
  const resolve=(id,verdict="verified")=>({action:"resolve",id,verdict,evidence:"Compared with project instructions"});
  await assert.rejects(run("outside",resolve(key)),/Owner/);
  await assert.rejects(run("owner",resolve(human)),/internal memory candidate/i);
  await assert.rejects(run("owner",resolve(explicit)),/internal memory candidate/i);
  await assert.rejects(run("owner",{...resolve(key),evidence:""}),/evidence/);
  assert.equal((await run("owner",resolve(worker,"stale"))).skipped,worker);
  assert.equal((await run("owner",resolve(key))).undo,key);
  assert.equal(store.listMemories(id)[0].title,"Guide");
  assert.equal(store.listMemories(id)[0].check.evidence,resolve(key).evidence);
  await assert.rejects(run("owner",resolve(key)),/internal memory candidate/i);
  undoRevision(id,key);
  assert.equal(store.listMemories(id).length,0);
  assert.deepEqual(reviewQueue(id).map(p=>p.key),[explicit,human]);
});

test("incoming memory decisions are bounded per chat and explicit approvals stay human",async()=>{
  const p=grant("outside-notes");
  const {id}=store.createBot({name:"Restricted",grants:[p]});
  const {reviewQueue,sharedNotes}=await jiti.import("./bot-memory.ts");
  store.markIncoming(id,"external");
  const run=(session,input)=>botTools({botId:id,engine:"claude",chatId:()=>session}).find(t=>t.name==="bot_memory").run(input);
  const save=title=>run("external",{action:"save",title,body:"Check the logs",project:p.projectRoot});
  for(const title of ["One","Two","Three"]) assert.ok((await save(title)).pendingReview);
  assert.ok((await save("One")).pendingReview);
  await assert.rejects(save("Four"),/review limit/);
  await run("internal",{action:"save",title:"Explicit",body:"Check",propose:true});
  assert.equal(reviewQueue(id).length,4);
  assert.deepEqual(sharedNotes(id,p.projectRoot),[]);
  assert.equal((await run("internal",{action:"candidates"})).total,0);
});

test("worker conflicts go to the model without silently replacing user edits or bypassing revocation",async()=>{
  const p=grant("candidate-project");
  const {id}=store.createBot({name:"Corrections",grants:[p]});
  const {collectLearning}=await jiti.import("./bot-learning.ts");
  const {sharedNotes,reviewQueue}=await jiti.import("./bot-memory.ts");
  const work={id:"w-test",botId:id,engine:"codex",sessionId:"worker",chatId:"owner",status:"done",...p};
  store.addWork(work);
  const run=input=>botTools({botId:id,engine:"codex",chatId:()=>"owner"}).find(t=>t.name==="bot_memory").run(input);
  const report=(body,patch={})=>collectLearning({...work,result:"Done\nTIANFORGE_MEMORY "+JSON.stringify({scope:"project",title:"Build",body,evidence:"Verified by CI"}),...patch});
  for(const patch of [{once:true},{adopted:true},{takeover:"waiting"},{checks:[{ok:false}]}]) assert.equal(report("ignored",patch),"Done");
  assert.deepEqual(sharedNotes(id,p.projectRoot),[]);
  assert.equal(report("Run make"),"Done");
  report("Run make");
  assert.deepEqual(reviewQueue(id),[]);
  report("Run check");
  const [row]=reviewQueue(id);
  assert.equal(row.handling,"candidate");
  assert.match(sharedNotes(id,p.projectRoot)[0].body,/Run make/);
  const resolve={action:"resolve",id:row.key,verdict:"verified",evidence:"CI updated"};
  setNote(id,p.projectRoot,"Build","User edit");
  await assert.rejects(run(resolve),/changed/);
  assert.equal(sharedNotes(id,p.projectRoot)[0].body,"User edit");
  store.updateBot(id,null,{grants:[]});
  await assert.rejects(run(resolve),/internal memory candidate/i);
  assert.equal((await run({action:"candidates"})).total,0);
});

test("learning from a delegated task stays restricted across chat reassignment",async()=>{
  const {id}=store.createBot({name:"Delegated"});
  const {collectLearning}=await jiti.import("./bot-learning.ts");
  const {reviewQueue}=await jiti.import("./bot-memory.ts");
  store.markIncoming(id,"incoming");
  store.addWork({id:"w-source",botId:id,chatId:"incoming",sessionId:"worker",status:"done",workspace:true,engine:"pi"});
  const work=store.patchWork(id,"w-source",{chatId:"owner"});
  collectLearning({...work,result:'Done\nTIANFORGE_MEMORY {"scope":"bot","title":"Process","body":"Use tests","evidence":"Tests passed"}'});
  assert.equal(reviewQueue(id)[0].handling,"human");
  assert.equal(store.listMemories(id).length,0);
});

test("version is mandatory on agent updates and deletes, even for proposals and project memory",async()=>{
  const p=grant("race-project"), {id}=store.createBot({name:"Versions",grants:[p]});
  const run=botTools({botId:id,engine:"pi",chatId:()=>"owner"}).find(t=>t.name==="bot_memory").run;
  for(const project of [undefined,p.projectRoot]) {
    const {saved}=await run({action:"save",project,title:"Build",body:"Before"});
    const read=()=>run({action:"read",project,id:saved});
    const {version}=await read();
    if (project) setNote(id,project,"Build","Human edit");
    else store.saveMemory(id,{id:saved,title:"Build",body:"Human edit"});
    for (const action of ["save","delete"]) for (const propose of [true,false]) {
      const input={action,project,propose,id:saved,title:"Build",body:"Outdated"};
      await assert.rejects(run(input),/version missing/);
      await assert.rejects(run({...input,version}),/changed/);
    }
    assert.equal((await read()).memory.body,"Human edit");
    await run({action:"delete",project,id:saved,version:(await read()).version});
    await assert.rejects(read(),/Unknown memory/);
  }
});

test("unresolved candidates rotate persistently and hints do not advance the queue",async()=>{
  const {id}=store.createBot({name:"Rotation"});
  const {nextMemoryBatch,proposeMemory,reviewQueue,candidateHint}=await jiti.import("./bot-memory.ts");
  for(let i=0;i<5;i++){
    const workId="w-rotate"+i;
    store.addWork({id:workId,botId:id,chatId:"owner",sessionId:"s"+i,status:"done",workspace:true,engine:"pi"});
    proposeMemory(id,"s"+i,"save",{title:"Fact "+i,body:"Check first",workId},"candidate");
  }
  const now=Date.now();
  assert.equal(candidateHint(id,"owner"),candidateHint(id,"owner"));
  const titles=at=>nextMemoryBatch(id,"owner",at).batch.map(p=>p.title);
  assert.deepEqual(titles(now),["Fact 0","Fact 1","Fact 2"]);
  assert.equal(JSON.parse(readFileSync(store.memoryReviewFile(id),"utf8"))[0].nextCheckAt,now+86400000);
  assert.deepEqual(titles(now+1),["Fact 3","Fact 4"]);
  assert.deepEqual(titles(now+2),[]);
  assert.deepEqual(titles(now+86400000),["Fact 0","Fact 1","Fact 2"]);
  assert.equal(reviewQueue(id).length,5);
});
