import { formatMessage, type UiMessages } from "@/lib/ui-messages";

export function botChatLabels(l: UiMessages["chat"]) {
  return {
    ...l,
    backToChat: (name: string) => formatMessage(l.backToChat, { name }),
    confirm: (target: string) => formatMessage(l.confirm, { target }),
    deleteChat: (title: string) => formatMessage(l.deleteChat, { title }),
  };
}
