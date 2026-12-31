import { workspaceService, standalone } from "@/lib/workspace-scope";
export type RailCommand = "settings" | "activity" | "add" | "recent" | "bots" | "rename" | "terminal" | "archive" | "close" | "new-chat";
type Handler = (command: RailCommand, root?: string) => void;

export const railCommandFor = workspaceService(() => {
  let handler: Handler | null = null;

  function onRailCommand(listener: Handler) {
    handler = listener;
    return () => { if (handler === listener) handler = null; };
  }

  const railCommand: Handler = (action, root) => handler?.(action, root);

  return { onRailCommand, railCommand };
});

export const { onRailCommand, railCommand } = railCommandFor(standalone);
