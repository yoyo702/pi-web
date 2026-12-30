"use client";

import { ChevronRight, Plus } from "lucide-react";
import { useBots } from "@/hooks/useBots";
import { useUiLanguage } from "@/hooks/useUiLanguage";
import { botStatus } from "@/lib/bot-types";
import { useWorkspaceActions } from "../workspace/WorkspaceActions";
import { BotAvatar } from "./BotAvatar";

/** Bots in Settings: the way to the page of each, where its own settings are. */
export function BotSettings({ onLeave }: { onLeave(): void }) {
  const { summary } = useUiLanguage().messages.tasks;
  const bots = useBots(), { manageBots } = useWorkspaceActions();
  const open = (id: string) => { onLeave(); manageBots(id); };
  return <>
    <div className="settings-title"><h2>Bots</h2><p>Standing assistants with their own role and memory. They hand work out to your projects, check it, and come back with the result.</p></div>
    <section className="settings-section"><h3>{bots.length ? "Your Bots" : "No Bots yet"}</h3>
      {bots.map((bot) => <button key={bot.id} type="button" className="settings-action-row" onClick={() => open(bot.id)}>
        <BotAvatar bot={bot} size={22} /><span><strong>{bot.name}</strong><small>{botStatus(bot, undefined, summary).text}</small></span><ChevronRight size={14} aria-hidden="true" />
      </button>)}
      <button type="button" className="settings-action-row" onClick={() => open("new")}><Plus size={16} /><span><strong>New Bot</strong><small>Choose its role, agent and projects</small></span><ChevronRight size={14} aria-hidden="true" /></button>
    </section>
  </>;
}
