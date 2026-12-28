import ClaudeIcon from "@lobehub/icons/es/Claude/components/Color";
import OpenAIIcon from "@lobehub/icons/es/OpenAI/components/Mono";
import type { BotEngine } from "@/lib/bot-types";

export function EngineIcon({ engine, size = 15 }: { engine: BotEngine; size?: number }) {
  if (engine === "claude") return <ClaudeIcon size={size} />;
  if (engine === "codex") return <OpenAIIcon size={size} />;
  return <span className="engine-pi" aria-hidden="true" style={{ width: size, height: size, fontSize: Math.round(size * .92) }}>π</span>;
}
