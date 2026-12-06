import type { ChatDockItem } from "@/lib/chat-dock";
import { taskDockItem } from "@/components/dock/task-dock-items";

/**
 * Every chat dock entry, in one explicit list (no side-effect registration). Adding a feature:
 * write its item file under components/dock/ (one icon per module) and add one line here.
 */
export const CHAT_DOCK_ITEMS: readonly ChatDockItem[] = [
  taskDockItem,
];
