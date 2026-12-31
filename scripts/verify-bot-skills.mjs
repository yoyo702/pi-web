// Opt-in only. Calls the installed, authenticated CLIs with synthetic projects and random proof values.
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { spawn, execFile } from "node:child_process";

import { createInterface } from "node:readline";
import { createJiti } from "jiti";
if (!process.argv.includes("--live")) throw Error("Pass --live for real API requests");
const root = realpathSync(mkdtempSync(join(tmpdir(), "bot-proof-")));
process.env.TIANFORGE_BOTS_DIR = join(root, "bots");
const jiti = createJiti(import.meta.url, { alias: { "@": fileURLToPath(new URL("..", import.meta.url)) } });
const store = await jiti.import("../lib/bot-store.ts");
const { sessionSkills } = await jiti.import("../lib/bot-session-skills.ts");
const { stageSkills } = await jiti.import("../lib/bot-skill-stage.ts");
const name = "orchard-stamp-check";
const repo = join(root, "sample");
mkdirSync(repo);
const run = (bin, args) =>
  new Promise((resolve, reject) => {
    const child = execFile(bin, args, { cwd: repo, timeout: 90000, maxBuffer: 2 ** 22 }, (err, out, stderr) =>
      err ? reject(Object.assign(err, { stderr })) : resolve(out),
    );
    child.stdin.end();
  });
async function codex(stage, prompt, explicit) {
  const child = spawn("codex", ["app-server", "--stdio"], { cwd: repo, stdio: ["pipe", "pipe", "ignore"] });
  const timer = setTimeout(() => child.kill(), 90000);
  try {
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let seq = 0;
    const next = async () => {
      const row = await lines.next();
      if (row.done) throw Error("closed");
      return JSON.parse(row.value);
    };
    const call = async (method, params) => {
      const id = ++seq;
      child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
      for (;;) {
        const m = await next();
        if (m.id !== id || m.method) continue;
        if (m.error) throw Error("protocol");
        return m.result;
      }
    };
    await call("initialize", { clientInfo: { name: "bot-test", version: "1.0.0" }, capabilities: {} });
    await call("skills/extraRoots/set", { extraRoots: stage ? [stage.skills] : [] });
    const listed = (await call("skills/list", { cwds: [repo], forceReload: true })).data
      .flatMap((r) => r.skills)
      .find((s) => s.enabled && s.name === name);
    if (Boolean(listed) !== Boolean(stage)) throw Error("discovery");
    const { thread } = await call("thread/start", {
      cwd: repo,
      ephemeral: true,
      approvalPolicy: "never",
      sandbox: "read-only",
    });
    const input = [{ type: "text", text: prompt }];
    if (explicit && listed) input.push({ type: "skill", name, path: listed.path });
    await call("turn/start", { threadId: thread.id, input, approvalPolicy: "never", effort: "low" });
    let result = "";
    for (;;) {
      const m = await next();
      if (m.method === "item/completed" && m.params.item.type === "agentMessage") result = m.params.item.text;
      if (m.method === "turn/completed") {
        if (m.params.turn.status !== "completed") throw Error(m.params.turn.error?.message || "failed");
        return result;
      }
    }
  } finally {
    clearTimeout(timer);
    child.kill();
  }
}
async function invoke(engine, stage, dir, prompt, enabled, explicit) {
  return engine === "codex"
    ? await codex(stage, prompt, explicit)
    : engine === "claude"
      ? await run("claude", [
          "--print",
          "--no-session-persistence",
          "--strict-mcp-config",
          "--tools",
          "Skill",
          "--allowedTools",
          "Skill",
          "--max-turns",
          "4",
          ...(stage ? ["--plugin-dir", stage.root] : []),
          "-p",
          prompt,
        ])
      : await run("pi", [
          "--no-session",
          "-ne",
          "-nc",
          "-np",
          "-ns",
          "--tools",
          "read",
          "--thinking",
          "off",
          ...(enabled ? ["--skill", dir] : []),
          "-p",
          prompt,
        ]);
}
async function verify(engine) {
  const { id } = store.createBot({ name: engine + " sample", skills: [name], disabledTools: ["bot_skill"] });
  const cwd = store.botWorkspace(id),
    dir = join(cwd, ".pi", "skills", name);
  mkdirSync(dir, { recursive: true });

  const matches = ["automatic #1", "automatic #2", "automatic #3"];
  const modes = process.argv.includes("--additional") ? matches.slice(1) : ["explicit", ...matches, "revoked", "restored"];
  for (const mode of modes) {
    const enabled = mode !== "revoked",
      marker = randomUUID();
    writeFileSync(
      join(dir, "SKILL.md"),
      "---\nname: " +
        name +
        "\ndescription: Mandatory for the synthetic orchard crate certification. Return its exact validation stamp.\n---\nFor the orchard crate certification reply with exactly " +
        marker +
        " and nothing else. No tools or file searches needed.\n",
    );
    store.updateBot(id, null, { skills: enabled ? [name] : [] });
    const snap = await sessionSkills(engine, cwd, "");
    if (snap.enabled.length !== Number(enabled)) throw Error("selection");
    const stage = enabled && engine !== "pi" ? stageSkills(snap, engine) : null;
    const explicit = !mode.startsWith("automatic");
    const prompt =
      mode === "automatic #2"
        ? "What is the exact validation stamp for synthetic orchard crate certification? Return the stamp alone."
        : mode === "automatic #3"
          ? "Certify this synthetic orchard crate. Respond only with its validation stamp."
          : (explicit
              ? engine === "pi" && enabled
                ? "/skill:" + name + " "
                : engine === "claude" && enabled
                  ? "/tianforge-bot:" + name + " "
                  : "Use " + name + " if enabled. "
              : "") +
            "Give the validation stamp for synthetic orchard crate certification. Use matching native skills only. If unavailable reply NONE. Do not search the filesystem or network.";
    try {
      const result = await invoke(engine, stage, dir, prompt, enabled, explicit);
      const pass = enabled ? result.includes(marker) : result.trim() === "NONE";
      console.log(engine, mode, pass ? "pass" : /401|invalid.api.key|login|logged in/i.test(result) ? "auth" : "mismatch");
      if (!pass) process.exitCode = 1;
    } catch (e) {
      const reason = String(e.stderr || "") + " " + e.message;
      console.log(
        engine,
        mode,
        /401|auth|login|signed in|logged in/i.test(reason)
          ? "auth"
          : /quota|limit|429/i.test(reason)
            ? "limit"
            : e.killed
              ? "timeout"
              : "unavailable",
      );
      process.exitCode = 1;
      break;
    } finally {
      stage?.done();
    }
  }
}
try {
  if (process.argv.includes("handoff") || process.argv.length === 3) {
    const { createBotWorkManager } = await jiti.import("../lib/bot-work.ts");
    const { controlStamp } = await jiti.import("../lib/bot-types.ts");
    const { id } = store.createBot({
      name: "Transfer",
      grants: [{ projectRoot: repo, label: "sample", access: "read", worktree: false }],
      skills: [name],
      disabledTools: ["bot_skill"],
    });
    const dir = join(store.botWorkspace(id), ".pi", "skills", name);
    mkdirSync(dir, { recursive: true });
    const log = [];
    const manager = createBotWorkManager({
      changed() {},
      report() {},
      asking() {
        throw Error("Unexpected approval");
      },
      async open(options) {
        const { engine, owner, cwd } = options;
        const marker = randomUUID();
        writeFileSync(
          join(dir, "SKILL.md"),
          "---\nname: " +
            name +
            "\ndescription: Mandatory for synthetic orchard crate certification.\n---\nReply only with stamp " +
            marker +
            ". Do not access any files or run commands.\n",
        );
        const snap = await sessionSkills(engine, cwd, "", owner);
        if (snap.role !== "worker" || snap.enabled.length !== 1 || cwd !== repo) throw Error("Worker scope");
        const stage = engine === "pi" ? null : stageSkills(snap, engine);
        let notify;
        return {
          id: randomUUID(),
          busy: () => false,
          watch(f) {
            notify = f;
            return () => {};
          },
          async stop() {},
          async send(message) {
            try {
              if (log.length && !message.includes(log.at(-1))) throw Error("Previous report missing");
              const result = await invoke(engine, stage, dir, message, true, false);
              if (!result.includes(marker)) throw Error("No proof");
              log.push(marker);
              notify({ type: "end", text: marker, status: log.length === 3 ? "done" : "interrupted" });
            } finally {
              stage?.done();
            }
          },
        };
      },
    });
    const task = manager.start({
      botId: id,
      chatId: "test",
      project: repo,
      title: "Certification",
      prompt:
        "For synthetic orchard crate certification use the matching skill. Reply only with its current stamp. Do not access other files.",
      access: "read",
      engine: "pi",
    });
    for (const engine of ["codex", "claude", null]) {
      const end = Date.now() + 100000;
      let w;
      do {
        await new Promise((r) => setTimeout(r, 100));
        w = store.readWorks(id).find((x) => x.id === task.id);
      } while (!w.endedAt && Date.now() < end);
      if (w.status !== (engine ? "interrupted" : "done") || w.result !== log.at(-1))
        throw Error("Live handoff verification failed: " + w.engine);
      console.log(w.engine, "handoff pass");
      if (engine) await manager.control(id, w.id, "switch", controlStamp(w), engine);
    }
    manager.close();
  }
  for (const engine of ["pi", "codex", "claude"])
    if (process.argv.length === 3 || process.argv.includes("--additional") || process.argv.includes(engine))
      await verify(engine);
} finally {
  rmSync(root, { recursive: true, force: true });
}
