"use client";

import { hubEmbedFor } from "@/lib/hub-embed";
import { useWorkspaceScope } from "@/hooks/useWorkspaceScope";
import { useEffect, useSyncExternalStore } from "react";
import { bottomBarShortcut } from "@/lib/bottom-bar";
import { NOT_EMBEDDED } from "@/lib/hub-embed";

/** Whether this page is shown by the hub, and the hub's bottom bar. The server renders the ordinary page. */
export function useHubEmbed() {
  const scope = useWorkspaceScope();
  const { subscribeHubEmbed, hubEmbedSnapshot } = hubEmbedFor(scope);

  return useSyncExternalStore(subscribeHubEmbed, hubEmbedSnapshot, () => NOT_EMBEDDED);
}

/** Passes on the bottom bar's shortcuts: in the hub the bar is the hub's, which does not see this frame's keys. */
export function useHubShortcuts(enabled: boolean) {
  const scope = useWorkspaceScope();
  const { sendToHub } = hubEmbedFor(scope);

  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const index = bottomBarShortcut(event);
      if (index === null) return false;
      event.preventDefault();
      sendToHub({ type: "shortcut", index });
      return true;
    };
    // Except on a Mac, xterm takes these keys as input and lets nobody else see them.
    const inTerminal = (event: KeyboardEvent) => {
      if (event.target instanceof Element && event.target.closest(".xterm") && onKeyDown(event)) event.stopPropagation();
    };
    window.addEventListener("keydown", inTerminal, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", inTerminal, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [enabled, sendToHub]);
}
