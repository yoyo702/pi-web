// A Bot's chat on Pi: its tools (bot-tools.ts) and the state note. Loaded only for sessions in a Bot's
// workspace (rpc-manager.ts); work sessions and ordinary chats never see them.
import type { ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import { listMemories, readWorks, requireBot } from "./bot-store";
import { BOT_GUIDELINES, botStateNote } from "./bot-context";
import { botMachines } from "./bot-peers";
import { botTools, type BotCaller } from "./bot-tools";
import { botServices } from "./bots";

const RESEND_EVERY = 10;

export function createBotExtension(botId: string, sessionId: () => string): InlineExtension {
  return { name: "tianforge-bot", hidden: true, factory(pi) {
    let sent: { text: string; prompts: number } | null = null;
    pi.on("before_agent_start", () => {
      let text: string;
      try { text = botStateNote(requireBot(botId), readWorks(botId), listMemories(botId), botServices(botId), botMachines()); } catch { return; }
      if (sent?.text === text && sent.prompts < RESEND_EVERY) { sent.prompts++; return; }
      sent = { text, prompts: 1 };
      return { message: { customType: "bot-state", display: false, content: text } };
    });
    // A compacted chat may have lost the note.
    pi.on("session_compact", () => { sent = null; });

    const callerOf = (ctx?: ExtensionContext): BotCaller => {
      const ui = () => { if (!ctx?.hasUI) throw new Error("现在没法请用户确认"); return ctx.ui; };
      return { botId, engine: "pi", cwd: ctx?.cwd ?? "", chatId: sessionId,
        model: () => ctx?.model ? { provider: ctx.model.provider, modelId: ctx.model.id, thinkingLevel: pi.getThinkingLevel() } : undefined,
        confirm: (question, detail, signal) => ui().confirm(question, detail, { signal }),
        choose: (question, options, signal) => ui().select(question, options, { signal }) };
    };
    for (const { name, label, description, parameters } of botTools(callerOf())) {
      if (name === "bot_state") continue; // Pi gets the note before each turn.
      pi.registerTool({ name, label, description, parameters, ...(name === "bot_start_work" ? { promptGuidelines: BOT_GUIDELINES } : {}),
        async execute(_id: string, input: unknown, signal: AbortSignal | undefined, _update: unknown, ctx: ExtensionContext) {
          const value = await botTools(callerOf(ctx)).find((tool) => tool.name === name)!.run(input, signal);
          return { content: [{ type: "text" as const, text: JSON.stringify(value) }], details: value };
        } });
    }
  } };
}
