"use client";

import { ExternalLink } from "lucide-react";
import type { ReactNode } from "react";
import { GroupSection } from "../SessionGroups";

type Item = { id: string; here?: boolean; bot?: object };
const NONE = { running: 0, replyPending: 0 };

/** Started in a terminal elsewhere or by another program and never gone on with here (server/sessions-here.cjs). */
export const isFromElsewhere = (item: Item) => item.here === false && !item.bot;

/** Those sessions, folded away at the end of a list. A message sent to one here brings it into the list. */
export function ElsewhereFolder<T extends Item>({ listKey, items, query, reveal, activity = () => NONE, render }: {
  /** Which list it is, for remembering whether it is folded. */
  listKey: string;
  items: T[];
  query: string;
  /** A session to be shown opens the folder. */
  reveal?: { id: string; key: number } | null;
  activity?(items: T[]): { running: number; replyPending: number };
  render(items: T[]): ReactNode;
}) {
  if (!items.length) return null;
  const revealKey = reveal && items.some(({ id }) => id === reveal.id) ? reveal.key : undefined;
  return <GroupSection collapseKey={`elsewhere:${listKey}`} startsCollapsed name="From elsewhere" icon={ExternalLink} count={items.length} query={query} activity={activity(items)} revealKey={revealKey}>
    {render(items)}
  </GroupSection>;
}
