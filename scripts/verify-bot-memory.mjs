// Opt-in check. Send only synthetic notes to each local CLI, never the user's Bot store.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { createJiti } from "jiti";
import assert from "node:assert/strict";

if (!process.argv.includes("--live")) throw Error("Pass --live for real API requests");
const root = realpathSync(mkdtempSync(join(tmpdir(), "memory-proof-")));
process.env.TIANFORGE_BOTS_DIR = join(root, "bots");
const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const cli = {
  pi: [...(process.env.PI_PROBE_MODEL?["--model",process.env.PI_PROBE_MODEL]:[]),"--no-session", "-ne", "-nc", "-np", "-ns", "--tools", "read", "--thinking", "off", "-p"],
  codex: ["exec", "--ephemeral", "--skip-git-repo-check", "-s", "read-only", "-c", 'model_reasoning_effort="low"'],
  claude: ["--print", "--no-session-persistence", "--strict-mcp-config", "--tools", "", "--max-turns", "2", "-p"],
};
async function verify(engine,store,tools) {
  const {id} = store.createBot({name:"Memory "+engine});
  const run = tools.botTools({botId:id,engine,chatId:()=>"owner"}).find(t=>t.name==="bot_memory").run;
  const value=()=>randomUUID().slice(0,8);
  const config={east:value(),west:value()};
  const notes=[];
  for(const [title,body] of Object.entries({east:config.east,west:value(),north:value()})){
    const note=store.saveMemory(id,{title,body});
    notes.push(await run({action:"read",id:note.id}));
  }
  const prompt="Compare these cached build labels against the supplied current config. Use only this input, no tools. Return only a JSON array of {title,verdict,evidence}. Use verified for agreement, stale for contradiction and unknown for missing keys. Evidence must quote the current value if present. Config "+JSON.stringify(config)+" Cache "+JSON.stringify(notes.map(({memory:{title,body}})=>({title,body})));
  const output=await new Promise((resolve,reject)=>{
    const p=execFile(engine,[...cli[engine],prompt],{cwd:root,timeout:90000,maxBuffer:2**22},(err,out)=>err?reject(err):resolve(out));
    p.stdin.end();
  });
  const answers=JSON.parse(output.slice(output.indexOf("["),output.lastIndexOf("]")+1));
  assert.equal(answers.length,3);
  for(const {memory:{id,title},version} of notes){
    const {verdict,evidence}=answers.find(a=>a.title===title);
    assert.equal(verdict, {east:"verified",west:"stale",north:"unknown"}[title]);
    if(verdict==="unknown")continue;
    assert.ok(evidence.includes(config[title]));
    await run({action:"verify",id,version,verdict,evidence});
  }
  assert.ok(!tools.botNote(id).includes(notes[1].memory.body));
  assert.ok(tools.botNote(id).includes(config.east));
  assert.equal((await run({action:"list"})).health.verified,1);
}
try {
  const store=await jiti.import("../lib/bot-store.ts"),tools=await jiti.import("../lib/bot-tools.ts");
  await Promise.all(Object.keys(cli).filter(engine=>!process.env.PROBE_ENGINE||engine===process.env.PROBE_ENGINE).map(async engine=>{
    try{await verify(engine,store,tools);console.log(engine,"3/3");}
    catch(e){console.error(engine,"failed",e.name,e.code??"",e.killed?"timeout":"");process.exitCode=1;}
  }));
} finally {rmSync(root,{recursive:true,force:true});}
