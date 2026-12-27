"use client";

import { ChatTab } from "@/components/composer/ChatBridge";
import type { ReactNode } from "react";
import type { CenterState } from "@/lib/workspace/panel-state";
import { terminalTabId, type ClaudeChatTab, type CodexChatTab, type TerminalTab } from "@/lib/workspace/tabs";

/** Mounted external-agent tabs; the Pi tab is rendered by the caller. */
export type ChatPair = readonly [string, string];
export function paneProps(id: string, active: string, pair: ChatPair | null, activate: (id: string) => void) {
  const side = pair?.indexOf(id) ?? -1;
  const focus = () => { if (side >= 0 && active !== id) activate(id); };
  return {
    "data-chat-pane": side < 0 ? undefined : side,
    "data-focused": active === id,
    onFocusCapture: focus,
    onPointerDownCapture: focus,
    style: { position: "absolute" as const, inset: side === 0 ? "0 50% 0 0" : side === 1 ? "0 0 0 50%" : "0",
      display: side >= 0 || active === id ? "block" : "none" },
  };
}
export function CenterWorkspace({ state, renderTab, pair, activate }: { state: CenterState; pair: ChatPair | null; activate: (id: string) => void; renderTab: (tab: TerminalTab | CodexChatTab | ClaudeChatTab) => ReactNode }) {
  const splitSecondaryId = state.split ? terminalTabId(state.split.secondaryTerminalId) : null;
  return <>
    {state.tabs.map((tab) => {
      if (tab.kind === "pi" || (!state.mountedIds.includes(tab.id) && !pair?.includes(tab.id)) || tab.id === splitSecondaryId) return null;
      return <div key={tab.id} {...paneProps(tab.id, state.activeId, pair, activate)}><ChatTab.Provider value={tab.id}>{renderTab(tab)}</ChatTab.Provider></div>;
    })}
  </>;
}
