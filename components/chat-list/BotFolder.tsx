"use client";

import { Bot as BotIcon } from "lucide-react";
import type { ReactNode } from "react";
import { GroupSection } from "../SessionGroups";

type Item = { id: string; bot?: { id: string; name: string } };
const NONE = { running: 0, replyPending: 0 };

/** The sessions Bots work in, folded away below the user's own in a list of a project; with several Bots each has a folder of its own. */
export function BotFolder<T extends Item>({ listKey, items, query, reveal, activity = () => NONE, render }: {
  /** Which list it is, for remembering what is folded. */
  listKey: string;
  items: T[];
  query: string;
  /** A session to be shown opens the folder. */
  reveal?: { id: string; key: number } | null;
  activity?(items: T[]): { running: number; replyPending: number };
  render(items: T[]): ReactNode;
}) {
  if (!items.length) return null;
  const bots = new Map<string, { name: string; items: T[] }>();
  for (const item of items) {
    const { id, name } = item.bot!;
    bots.set(id, { name, items: [...bots.get(id)?.items ?? [], item] });
  }
  const revealKey = (among: T[]) => reveal && among.some(({ id }) => id === reveal.id) ? reveal.key : undefined;
  const [only] = bots.size === 1 ? bots.values() : [];
  return <GroupSection collapseKey={`bots:${listKey}`} startsCollapsed name={only ? `Bots · ${only.name}` : "Bots"} icon={BotIcon} count={items.length} query={query} activity={activity(items)} revealKey={revealKey(items)}>
    {only ? render(items) : <div className="bot-folder-list">{[...bots].map(([id, bot]) => <GroupSection key={id} collapseKey={`bots:${listKey}:${id}`} name={bot.name} icon={BotIcon} count={bot.items.length} query={query} activity={activity(bot.items)} revealKey={revealKey(bot.items)}>{render(bot.items)}</GroupSection>)}</div>}
  </GroupSection>;
}

/** Work sessions carry their Bot's name in front, which its folder says already. */
export const botSessionTitle = (title: string): string => title.replace(/^\[[^\]]{1,60}\] (?=\S)/, "");
