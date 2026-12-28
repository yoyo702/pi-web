import { Bot as BotIcon } from "lucide-react";
import ClaudeIcon from "@lobehub/icons/es/Claude/components/Color";
import OpenAIIcon from "@lobehub/icons/es/OpenAI/components/Mono";
import type { BotEngine, BotView } from "@/lib/bot-types";
import type { WorkspaceActivityState } from "@/lib/rail-activity";
import type { ProductStatusId } from "@/lib/product-status";
import { ProductStatusDot } from "../ProductStatus";

const DOTS: Record<WorkspaceActivityState, ProductStatusId> = { approval: "approval", failed: "failed", working: "running", completed: "completed", idle: "idle" };

/** A Bot's picture: its letters or emoji on its colour, with what it is doing as a dot. */
export function BotAvatar({ bot, size = 28, state }: { bot: Pick<BotView, "avatar" | "name">; size?: number; state?: WorkspaceActivityState }) {
  return <span className="bot-avatar" aria-hidden="true" style={{ width: size, height: size, flexBasis: size, borderRadius: Math.round(size * .3), fontSize: Math.round(size * (bot.avatar.text ? .44 : .5)), ["--bot" as string]: bot.avatar.color }}>
    {bot.avatar.text || <BotIcon size={Math.round(size * .56)} />}
    {state && state !== "idle" && <ProductStatusDot status={DOTS[state]} size={Math.max(8, Math.round(size * .3))} />}
  </span>;
}

export function EngineIcon({ engine, size = 15 }: { engine: BotEngine; size?: number }) {
  if (engine === "claude") return <ClaudeIcon size={size} />;
  if (engine === "codex") return <OpenAIIcon size={size} />;
  return <span className="engine-pi" aria-hidden="true" style={{ width: size, height: size, fontSize: Math.round(size * .92) }}>π</span>;
}
