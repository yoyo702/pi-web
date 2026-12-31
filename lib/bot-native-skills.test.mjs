// Local protocol probe only. No model request, user configuration or stored credentials.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

test("installed Codex and Claude discover staged Bot packages independently", {
  skip: process.env.PI_WEB_TEST_BOT_CLI !== "1", timeout: 30000,
}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(),"bot-skills-live-")));
  t.after(()=>rmSync(root,{force:true,recursive:true,maxRetries:4,retryDelay:100}));
  const env = { PATH:process.env.PATH,HOME:root,CODEX_HOME:join(root,"codex"),CLAUDE_CONFIG_DIR:join(root,"claude"),
    PI_CODING_AGENT_DIR:join(root,"agent"),TIANFORGE_BOTS_DIR:join(root,"bots"),CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:"1",
    DISABLE_TELEMETRY:"1",ANTHROPIC_API_KEY:"fixture",ANTHROPIC_BASE_URL:"http://127.0.0.1:1" };
  Object.assign(process.env,env);
  for (const dir of [env.CODEX_HOME,env.CLAUDE_CONFIG_DIR,env.PI_CODING_AGENT_DIR]) mkdirSync(dir);
  const jiti = createJiti(import.meta.url,{alias:{"@":fileURLToPath(new URL("..",import.meta.url))}});
  const store = await jiti.import("./bot-store.ts");
  const { sessionSkills } = await jiti.import("./bot-session-skills.ts");
  const { stageSkills } = await jiti.import("./bot-skill-stage.ts");
  const name = "release-check";
  await Promise.all(["first","second"].map(async label => {
    const {id} = store.createBot({name:label,skills:[name]});
    const cwd = store.botWorkspace(id), dir = join(cwd,".pi","skills",name);
    mkdirSync(join(dir,"references"),{recursive:true});
    const marker = randomUUID();
    mkdirSync(join(dir,"scripts"));
    writeFileSync(join(dir,"scripts","check.cjs"),'process.stdout.write(require("node:fs").readFileSync(require("node:path").join(__dirname,"../references/rules.md"),"utf8"))');
    writeFileSync(join(dir,"references","rules.md"),marker);
    writeFileSync(join(dir,"SKILL.md"),"---\nname: release-check\ndescription: Check releases\n---\nUse references/rules.md\n");
    const snapshot = await sessionSkills("codex",cwd,"");
    assert.deepEqual(snapshot.enabled.map(s=>s.name),[name]);
    const stage = stageSkills(snapshot, "codex"), plugin = stageSkills(snapshot, "claude");
    const child = spawn("codex",["app-server","--stdio"],{cwd,env,stdio:["pipe","pipe","ignore"]});
    const closed = new Promise(resolve => child.once("close", resolve));
    const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
    let serial = 0;
    async function call(method,params) {
      child.stdin.write(JSON.stringify({id:++serial,method,params})+"\n");
      for (;;) {
        const line = await lines.next();
        assert.equal(line.done,false);
        const reply = JSON.parse(line.value);
        if (reply.id !== serial) continue;
        assert.equal(reply.error,undefined);
        return reply.result;
      }
    }
    try {
      await call("initialize",{clientInfo:{name:"bot-test",version:"1.0.0"},capabilities:{}});
      const list = async () => (await call("skills/list",{cwds:[cwd],forceReload:true})).data.flatMap(row=>row.skills).filter(s=>s.enabled && s.name===name);
      assert.deepEqual(await list(),[]);
      await call("skills/extraRoots/set",{extraRoots:[stage.skills]});
      assert.deepEqual((await list()).map(s=>s.path),[join(stage.skills,name,"SKILL.md")]);
      assert.equal(readFileSync(join(stage.skills,name,"references","rules.md"),"utf8"),marker);
      await call("skills/extraRoots/set",{extraRoots:[]});
      assert.deepEqual(await list(),[]);
      const result = execFileSync("claude",["--print","--input-format","stream-json","--output-format","stream-json","--verbose","--plugin-dir",plugin.root],
        {env,cwd,timeout:12000,encoding:"utf8",input:JSON.stringify({type:"control_request",request_id:"init",request:{subtype:"initialize"}})+"\n"});
      const reply = result.trim().split("\n").map(line=>JSON.parse(line)).find(m=>m.type==="control_response");
      assert.ok(reply.response.response.commands.some(c=>c.name==="tianforge-bot:"+name));
      // A direct package integrity check, separate from model/CLI execution.
      for (const tree of [stage,plugin]) {
        const script = join(tree.skills,name,"scripts","check.cjs");
        assert.equal(execFileSync(process.execPath,[script],{cwd:root,env,encoding:"utf8"}),marker);
      }
      assert.equal(await sessionSkills("codex",root,""),null);
    } finally {
      // The CLI can still be writing indexes in the temporary home during shutdown.
      child.kill();
      const force = setTimeout(() => child.kill("SIGKILL"), 2000);
      await closed;
      clearTimeout(force);
      stage.done();
      plugin.done();
    }
  }));
});
