// Runs on the execution machine. No session, test prompt, branch, or worktree
// is created here. The runtime checks the pinned model again before sending.
import { access, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, resolve } from "node:path";
import { callMachine } from "./bot-peers";
import { workConflict } from "./bot-work-access";
import type { Bot, BotGrant, BotModel, BotWork } from "./bot-types";
import { resolvePiModel } from "./bot-model-relay";

async function checkCli(engine: "claude" | "codex", cwd: string) {
  const { launchCommand } = (engine === "claude"
    ? await import("@/server/agents/claude-chat-runtime.cjs")
    : await import("@/server/agents/codex-app-server.cjs")) as { launchCommand(): { command: string; path: string } };
  const { command, path } = launchCommand();
  const folders = /[/\\]/.test(command) ? [""] : path.split(delimiter);
  for (const folder of folders) {
    const file = resolve(cwd, folder, command);
    try {
      await access(file, constants.X_OK);
      if ((await stat(file)).isFile()) return;
    } catch { /* Try the next entry on the runtime's PATH. */ }
  }
  throw workConflict(`Missing executable: ${engine}`, { code: "preflightCli", params: { engine } });
}

async function inspect(bot: Bot, work: BotWork, grant: BotGrant, cwd: string): Promise<BotModel | undefined> {
  try {
    if (!(await stat(cwd)).isDirectory()) throw new Error();
    const inPlace = work.access === "write" && (!grant.worktree || !!work.worktree || work.workspace);
    await access(cwd, constants.R_OK | constants.X_OK | (inPlace ? constants.W_OK : 0));
  } catch {
    throw workConflict("The task directory is inaccessible", { code: "preflightDirectory" });
  }
  if (work.engine !== "pi") {
    await checkCli(work.engine, cwd);
    return;
  }
  if (work.modelSource === "relay") {
    const guest = bot.guest;
    if (!guest || !work.model) throw workConflict("Bot model relay unavailable", { code: "relayUnavailable" });
    const selection = await callMachine<BotModel>(guest.machine, "pi-relay", {
      action: "describe", botId: guest.botId, workId: work.id,
    }, 12_000).catch(() => null);
    if (!selection || selection.provider !== work.model.provider || selection.modelId !== work.model.modelId)
      throw workConflict("Bot model relay unavailable", { code: "relayUnavailable" });
    return work.model;
  }
  let requested = work.model;
  if (!requested) {
    const { SettingsManager } = await import("@earendil-works/pi-coding-agent");
    const settings = SettingsManager.create(cwd);
    const provider = settings.getDefaultProvider(), modelId = settings.getDefaultModel();
    if (!provider || !modelId) throw workConflict("No Pi default configured for this task", { code: "modelDefaultMissing" });
    requested = { provider, modelId };
  }
  const name = requested.provider + "/" + requested.modelId;
  try {
    const { runtime, model } = await resolvePiModel(requested);
    if (model.provider !== requested.provider || model.id !== requested.modelId || !await runtime.getAuth(model, { signal: AbortSignal.timeout(10_000) }))
      throw new Error();
  } catch {
    throw workConflict(`Model unavailable on the task machine: ${name}`, { code: "modelUnavailable", params: { model: name } });
  }
  return requested;
}

export async function preflightWorker(bot: Bot, work: BotWork, grant: BotGrant, cwd: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      inspect(bot, work, grant, cwd),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(workConflict("Task preflight timed out", { code: "preflightTimeout" })), 15_000);
      }),
    ]);
  } finally { clearTimeout(timer); }
}
