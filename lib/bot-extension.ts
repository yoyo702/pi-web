// A Bot's chat on Pi: its tools (bot-tools.ts) and the state note. Loaded only for sessions in a Bot's
// workspace (rpc-manager.ts); work sessions and ordinary chats never see them. Bots live in the web process,
// so in Pi's own the tools run there, and only their questions to the user come back here.
import type { ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import { BOT_GUIDELINES } from "./bot-context";
import { botNote, botTools, type BotCaller } from "./bot-tools";
import { webProcess } from "./pi-web-process";

const RESEND_EVERY = 10;
/** The chat a tool is called from, as it goes from one process to the other. */
export type PiChat = { botId: string; cwd: string; chatId: string; model?: ReturnType<NonNullable<BotCaller["model"]>> };
/** With options one of them is chosen, without it is a yes or no. */
type Question = { approval?: import("./bot-approval").BotApproval; question: string; detail?: string; options?: string[] };

export function runPiBotTool({ botId, cwd, chatId, model }: PiChat, name: string, input: unknown, ask: (question: Question) => Promise<unknown>, signal?: AbortSignal): Promise<unknown> {
  const caller: BotCaller = { botId, engine: "pi", cwd, chatId: () => chatId, model: () => model,
    confirm: async (question, detail, _signal, approval) => await ask({ question, detail, approval }) === true,
    choose: async (question, options, _signal, approval) => await ask({ question, options, approval }) as string | undefined };
  const tool = botTools(caller).find(t => t.name === name);
  if (!tool) return Promise.reject(new Error("Tool disabled"));
  return tool.run(input, signal);
}

export function createBotExtension(botId: string, sessionId: () => string): InlineExtension {
  return { name: "tianforge-bot", hidden: true, factory(pi) {
    let sent: { text: string; prompts: number } | null = null;
    pi.on("before_agent_start", async ({ prompt }) => {
      const question = prompt.slice(0, 2000);
      const web = webProcess();
      let text: string;
      try { text = web ? await web.call("botNote", [botId, question, sessionId()]) as string : botNote(botId, question, sessionId()); } catch { return; }
      if (sent?.text === text && sent.prompts < RESEND_EVERY) { sent.prompts++; return; }
      sent = { text, prompts: 1 };
      return { message: { customType: "bot-state", display: false, content: text } };
    });
    // A compacted chat may have lost the note.
    pi.on("session_compact", () => { sent = null; });

    for (const { name, label, description, parameters } of botTools({ botId } as BotCaller)) {
      if (name === "bot_state") continue; // Pi gets the note before each turn.
      pi.registerTool({ name, label, description, parameters, ...(name === "bot_start_work" ? { promptGuidelines: BOT_GUIDELINES } : {}),
        async execute(_id: string, input: unknown, signal: AbortSignal | undefined, _update: unknown, ctx: ExtensionContext) {
          const chat: PiChat = { botId, cwd: ctx?.cwd ?? "", chatId: sessionId(), ...(ctx?.model ? { model: { provider: ctx.model.provider, modelId: ctx.model.id, thinkingLevel: pi.getThinkingLevel() } } : {}) };
          const ask = async ({ question, detail = "", options, approval }: Question) => {
            if (!ctx?.hasUI) throw new Error("现在没法请用户确认");
            const opts = { signal, botApproval: approval };
            return options ? ctx.ui.select(question, options, opts) : ctx.ui.confirm(question, detail, opts);
          };
          const web = webProcess();
          const value = web ? await web.call("runPiBotTool", [chat, name, input], { signal, answer: (question) => ask(question as Question) }) : await runPiBotTool(chat, name, input, ask, signal);
          return { content: [{ type: "text" as const, text: JSON.stringify(value) }], details: value };
        } });
    }
  } };
}
